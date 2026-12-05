// Adaptador de Gemini (API de Google AI Studio): JSON con esquema, PDF como inlineData y
// los mismos controles de tiempo y errores que el adaptador de Claude. La salida se valida
// con Zod aquí: el esquema que recibe el modelo es una guía, la validación es la garantía.

import { ApiError, GoogleGenAI, type Content } from "@google/genai";
import { z } from "zod";
import { ensureTime, LlmError, type LlmProvider, type StructuredRequest, type StructuredResponse, type Turn } from "./types";

/** JSON Schema para `responseJsonSchema`: sin la clave `$schema`, que la API no necesita. */
export function toGeminiSchema(schema: z.ZodType): Record<string, unknown> {
  const json = z.toJSONSchema(schema) as Record<string, unknown>;
  delete json.$schema;
  return json;
}

function toContents(turns: Turn[]): Content[] {
  return turns.map((t) => ({
    role: t.role === "assistant" ? "model" : "user",
    parts: t.parts.map((p) => (p.type === "text" ? { text: p.text } : { inlineData: { mimeType: "application/pdf", data: p.base64 } })),
  }));
}

/** Traduce los errores del SDK a mensajes claros (la capa gratis responde 429 al agotar la cuota). */
export function geminiError(e: unknown, model: string): unknown {
  if (e instanceof Error && (e.name === "AbortError" || e.name === "TimeoutError")) return new LlmError("se agotó el tiempo de la IA para esta petición");
  if (e instanceof ApiError) {
    if (e.status === 429) return new LlmError("se agotó la cuota de la API de Gemini (429); intenta más tarde");
    if (e.status === 401 || e.status === 403) return new LlmError("la clave de la API de Gemini no es válida o no tiene acceso a este modelo");
    if (e.status === 404) return new LlmError(`el modelo ${model} no existe para esta clave; revisa MYTRO_GEMINI_MODEL`);
    // El detalle de un 400 (p. ej. un esquema que el modelo no acepta) es útil para diagnosticar.
    return new LlmError(`la API de Gemini respondió con un error (${e.status})${e.status === 400 ? `: ${e.message.slice(0, 200)}` : ""}`);
  }
  return e;
}

const BLOCKED = new Set(["SAFETY", "PROHIBITED_CONTENT", "BLOCKLIST", "SPII", "RECITATION"]);

export function createGeminiProvider(model: string, apiKey: string): LlmProvider {
  const ai = new GoogleGenAI({ apiKey });
  return {
    name: "gemini",
    model,
    async generate<T>(req: StructuredRequest<T>): Promise<StructuredResponse<T>> {
      const timeout = ensureTime(req.deadline);
      let res;
      try {
        res = await ai.models.generateContent({
          model,
          contents: toContents(req.turns),
          config: {
            systemInstruction: req.system,
            responseMimeType: "application/json",
            responseJsonSchema: toGeminiSchema(req.schema),
            maxOutputTokens: req.maxTokens,
            abortSignal: req.deadline.signal,
            // Reintentos con backoff para 429/5xx dentro del plazo de la petición.
            httpOptions: { timeout, retryOptions: { attempts: 3 } },
          },
        });
      } catch (e) {
        throw geminiError(e, model);
      }

      if (res.promptFeedback?.blockReason) throw new LlmError("el modelo bloqueó la petición");
      const finish = res.candidates?.[0]?.finishReason;
      if (finish && BLOCKED.has(finish)) throw new LlmError("el modelo rechazó la petición");
      if (finish === "MAX_TOKENS") throw new LlmError("la respuesta se cortó por longitud");

      let json: unknown;
      try {
        json = JSON.parse(res.text ?? "");
      } catch {
        throw new LlmError("la salida del modelo no es JSON válido");
      }
      const parsed = req.schema.safeParse(json);
      if (!parsed.success) throw new LlmError("la salida del modelo no cumplió el esquema");

      const u = res.usageMetadata;
      return {
        data: parsed.data,
        usage: { model: res.modelVersion ?? model, inputTokens: u?.promptTokenCount ?? 0, outputTokens: (u?.candidatesTokenCount ?? 0) + (u?.thoughtsTokenCount ?? 0) },
      };
    },
  };
}
