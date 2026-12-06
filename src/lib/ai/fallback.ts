// Respaldo entre proveedores: si el modelo principal (Gemini) no responde —saturado (503),
// sin cuota (429), lento o con una salida inválida—, la misma petición va al de respaldo
// (Qwen vía Groq u Ollama). Al principal se le da un tiempo acotado para que, si se cuelga,
// todavía quede plazo para el respaldo. La respuesta del respaldo queda marcada en `usage`
// para que la traza diga qué modelo contestó.

import type { Deadline } from "../deadline";
import { pick } from "../idioma";
import { LlmError, MIN_CALL_MS, type LlmProvider, type StructuredRequest, type StructuredResponse } from "./types";

export interface FallbackOptions {
  /** Tiempo máximo del principal por llamada. */
  primaryMs?: number;
  /** Tiempo que se reserva para el respaldo cuando el plazo de la petición es corto. */
  reserveMs?: number;
}

/** Sub-plazo: termina en `ms` o cuando termine el plazo padre, lo que ocurra antes. */
function capped(parent: Deadline, ms: number): Deadline {
  const end = Date.now() + ms;
  return {
    remaining: () => Math.max(0, Math.min(end - Date.now(), parent.remaining())),
    signal: AbortSignal.any([parent.signal, AbortSignal.timeout(ms)]),
  };
}

const hasPdf = (req: StructuredRequest<unknown>) => req.turns.some((t) => t.parts.some((p) => p.type === "pdf"));
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function withFallback(primary: LlmProvider, fallback: LlmProvider, opts: FallbackOptions = {}): LlmProvider {
  const primaryMs = opts.primaryMs ?? 25_000;
  const reserveMs = opts.reserveMs ?? 15_000;
  return {
    name: primary.name,
    model: primary.model,
    textOnly: primary.textOnly,
    fallback,
    async generate<T>(req: StructuredRequest<T>): Promise<StructuredResponse<T>> {
      // Un PDF solo lo lee el principal: si el respaldo no lee PDF, no hay a dónde mandarlo.
      if (fallback.textOnly && hasPdf(req as StructuredRequest<unknown>)) return primary.generate(req);

      // Si el plazo no alcanza para los dos, todo el tiempo es para el principal.
      const room = req.deadline.remaining() - reserveMs;
      const budget = room < MIN_CALL_MS ? req.deadline.remaining() : Math.min(primaryMs, room);
      try {
        return await primary.generate({ ...req, deadline: capped(req.deadline, budget) });
      } catch (e) {
        if (req.deadline.signal.aborted) throw e;
        const idioma = req.idioma ?? "es";
        console.warn(`[ia] ${primary.model} falló (${message(e)}); se usa el respaldo ${fallback.model}`);
        try {
          const res = await fallback.generate(req);
          return { ...res, usage: { ...res.usage, fallback: true } };
        } catch (e2) {
          if (!(e2 instanceof LlmError)) throw e2;
          throw new LlmError(
            pick(idioma, `${message(e)}; el respaldo (${fallback.model}) también falló: ${e2.message}`, `${message(e)}; the fallback (${fallback.model}) also failed: ${e2.message}`),
          );
        }
      }
    },
  };
}
