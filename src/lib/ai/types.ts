// Contrato entre los agentes y el modelo de lenguaje. Los agentes (extractor, resolutor,
// baseline) piden "dame un JSON que cumpla este esquema Zod" y no saben qué proveedor lo
// responde: Gemini, Claude o una API compatible con OpenAI (Groq, Ollama) se eligen por
// configuración. Toda salida se valida con el esquema antes de llegar a los agentes, sea cual
// sea el proveedor.

import { z } from "zod";
import type { Deadline } from "../deadline";
import { pick, type Idioma } from "../idioma";
import type { MotivoFallo } from "../types";

export type Part = { type: "text"; text: string } | { type: "pdf"; base64: string };

export interface Turn {
  role: "user" | "assistant";
  parts: Part[];
}

export interface StructuredRequest<T> {
  system: string;
  turns: Turn[];
  schema: z.ZodType<T>;
  /** Cuánto debe razonar el modelo; cada proveedor lo traduce a su propio control. */
  effort: "low" | "medium" | "high";
  maxTokens: number;
  deadline: Deadline;
  /** Idioma de los mensajes de error que devuelve esta llamada. */
  idioma?: Idioma;
}

export interface Usage {
  model: string;
  inputTokens: number;
  outputTokens: number;
  /** true si respondió el modelo de respaldo porque el principal falló. */
  fallback?: boolean;
  /** El proveedor no informó el consumo: los ceros no son un dato. */
  sinInformar?: true;
}

export interface StructuredResponse<T> {
  data: T;
  usage: Usage;
}

export interface LlmProvider {
  /** "compat": API compatible con OpenAI (Groq u Ollama). */
  name: "claude" | "gemini" | "compat";
  model: string;
  /** No lee PDF: solo texto. */
  textOnly?: boolean;
  /** Modelo que responde si este falla (ver ai/fallback.ts). */
  fallback?: LlmProvider;
  generate<T>(req: StructuredRequest<T>): Promise<StructuredResponse<T>>;
}

/**
 * Error de IA con un mensaje para el usuario; el pipeline decide cómo degradar. El mensaje no puede traer la respuesta
 * del proveedor ni la URL del servicio.
 */
export class LlmError extends Error {
  constructor(
    message: string,
    readonly motivo: MotivoFallo = "proveedor",
  ) {
    super(message);
  }
}

/** Convierte cualquier excepción en un error apto para la interfaz: el mensaje de una ajena puede repetir la petición. */
export function errorSeguro(e: unknown, idioma: Idioma = "es"): LlmError {
  if (e instanceof LlmError) return e;
  if (e instanceof Error && (e.name === "AbortError" || e.name === "TimeoutError"))
    return new LlmError(pick(idioma, "se agotó el tiempo de la IA para esta petición", "the AI ran out of time for this request"), "plazo");
  return new LlmError(pick(idioma, "falló el proveedor de IA", "the AI provider failed"));
}

/** Por debajo de esto no vale la pena empezar una llamada: no alcanzaría a terminar. */
export const MIN_CALL_MS = 5_000;

/** Tiempo disponible para la siguiente llamada, o error si ya no alcanza. */
export function ensureTime(deadline: Deadline, idioma: Idioma = "es"): number {
  const ms = deadline.remaining();
  if (ms < MIN_CALL_MS) throw new LlmError(pick(idioma, "no queda tiempo para consultar a la IA en esta petición", "there is not enough time left to query the AI in this request"), "plazo");
  return ms;
}

export const addUsage = (acc: Usage | undefined, u: Usage): Usage => ({
  model: u.model,
  inputTokens: (acc?.inputTokens ?? 0) + u.inputTokens,
  outputTokens: (acc?.outputTokens ?? 0) + u.outputTokens,
  ...(acc?.fallback || u.fallback ? { fallback: true } : {}),
});

/** JSON Schema del esquema Zod, sin la clave `$schema`, que las APIs no necesitan. */
export function toJsonSchema(schema: z.ZodType): Record<string, unknown> {
  const json = z.toJSONSchema(schema) as Record<string, unknown>;
  delete json.$schema;
  return json;
}
