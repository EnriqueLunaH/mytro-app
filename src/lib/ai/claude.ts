// Adaptador de Claude (API de Anthropic): salidas estructuradas con esquema, PDF nativo,
// control de esfuerzo y respaldo del lado del servidor si el modelo rechaza la petición.

import Anthropic from "@anthropic-ai/sdk";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import { ensureTime, LlmError, type LlmProvider, type StructuredRequest, type StructuredResponse, type Turn } from "./types";

// Si el modelo principal rechaza una petición por sus clasificadores de seguridad,
// la API la reintenta en el modelo de respaldo recomendado (server-side fallback).
const FALLBACK: { betas: Anthropic.Beta.AnthropicBeta[]; fallbacks: "default" } = { betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" };

function toMessages(turns: Turn[]): Anthropic.Beta.BetaMessageParam[] {
  return turns.map((t) => ({
    role: t.role,
    content: t.parts.map(
      (p): Anthropic.Beta.BetaContentBlockParam =>
        p.type === "text" ? { type: "text", text: p.text } : { type: "document", source: { type: "base64", media_type: "application/pdf", data: p.base64 } },
    ),
  }));
}

/** Traduce los errores del SDK a mensajes claros. */
export function claudeError(e: unknown): unknown {
  if (e instanceof Anthropic.APIUserAbortError || e instanceof Anthropic.APIConnectionTimeoutError) return new LlmError("se agotó el tiempo de la IA para esta petición");
  if (e instanceof Anthropic.RateLimitError) return new LlmError("la API de Claude está limitando peticiones (429); intenta en unos minutos");
  if (e instanceof Anthropic.AuthenticationError) return new LlmError("la clave de la API de Claude no es válida");
  if (e instanceof Anthropic.APIError) return new LlmError(`la API de Claude respondió con un error (${e.status ?? "sin conexión"})`);
  return e;
}

export function createClaudeProvider(model: string): LlmProvider {
  // El SDK reintenta 429, 5xx y errores de red con backoff; el plazo corta también esos reintentos.
  const client = new Anthropic({ maxRetries: 2 });
  return {
    name: "claude",
    model,
    async generate<T>(req: StructuredRequest<T>): Promise<StructuredResponse<T>> {
      const timeout = ensureTime(req.deadline);
      let res;
      try {
        res = await client.beta.messages.parse(
          {
            model,
            max_tokens: req.maxTokens,
            system: req.system,
            output_config: { effort: req.effort, format: betaZodOutputFormat(req.schema) },
            messages: toMessages(req.turns),
            ...FALLBACK,
          },
          { timeout, signal: req.deadline.signal },
        );
      } catch (e) {
        throw claudeError(e);
      }
      if (res.stop_reason === "refusal") throw new LlmError("el modelo rechazó la petición");
      if (res.stop_reason === "max_tokens") throw new LlmError("la respuesta se cortó por longitud");
      // parse() ya validó contra el esquema; se vuelve a validar para no depender del helper.
      const parsed = req.schema.safeParse(res.parsed_output);
      if (!parsed.success) throw new LlmError("la salida del modelo no cumplió el esquema");
      return { data: parsed.data, usage: { model: res.model ?? model, inputTokens: res.usage.input_tokens, outputTokens: res.usage.output_tokens } };
    },
  };
}
