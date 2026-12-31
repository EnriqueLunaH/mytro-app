// Adaptador de Claude (API de Anthropic): salidas estructuradas con esquema, PDF nativo,
// control de esfuerzo y respaldo del lado del servidor si el modelo rechaza la petición.

import Anthropic from "@anthropic-ai/sdk";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import { pick, type Idioma } from "../idioma";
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

/** Traduce los errores del SDK a mensajes claros, en el idioma pedido. */
export function claudeError(e: unknown, idioma: Idioma = "es"): unknown {
  if (e instanceof Anthropic.APIUserAbortError || e instanceof Anthropic.APIConnectionTimeoutError)
    return new LlmError(pick(idioma, "se agotó el tiempo de la IA para esta petición", "the AI ran out of time for this request"), "plazo");
  if (e instanceof Anthropic.RateLimitError)
    return new LlmError(pick(idioma, "la API de Claude está limitando peticiones (429); intenta en unos minutos", "the Claude API is rate-limiting requests (429); try again in a few minutes"));
  if (e instanceof Anthropic.AuthenticationError) return new LlmError(pick(idioma, "la clave de la API de Claude no es válida", "the Claude API key is not valid"));
  if (e instanceof Anthropic.APIError)
    return new LlmError(
      pick(idioma, `la API de Claude respondió con un error (${e.status ?? "sin conexión"})`, `the Claude API responded with an error (${e.status ?? "no connection"})`),
    );
  return e;
}

export function createClaudeProvider(model: string, maxRetries = 2): LlmProvider {
  // El SDK reintenta 429, 5xx y errores de red con backoff; el plazo corta también esos reintentos.
  const client = new Anthropic({ maxRetries });
  return {
    name: "claude",
    model,
    async generate<T>(req: StructuredRequest<T>): Promise<StructuredResponse<T>> {
      const idioma = req.idioma ?? "es";
      const timeout = ensureTime(req.deadline, idioma);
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
        throw claudeError(e, idioma);
      }
      if (res.stop_reason === "refusal") throw new LlmError(pick(idioma, "el modelo rechazó la petición", "the model refused the request"));
      if (res.stop_reason === "max_tokens") throw new LlmError(pick(idioma, "la respuesta se cortó por longitud", "the response was cut off for length"), "esquema");
      // parse() ya validó contra el esquema; se vuelve a validar para no depender del helper.
      const parsed = req.schema.safeParse(res.parsed_output);
      if (!parsed.success) throw new LlmError(pick(idioma, "la salida del modelo no cumplió el esquema", "the model output did not match the schema"), "esquema");
      return { data: parsed.data, usage: { model: res.model ?? model, inputTokens: res.usage.input_tokens, outputTokens: res.usage.output_tokens } };
    },
  };
}
