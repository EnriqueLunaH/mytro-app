// Contrato entre los agentes y el modelo de lenguaje. Los agentes (extractor, resolutor,
// baseline) piden "dame un JSON que cumpla este esquema Zod" y no saben qué proveedor lo
// responde: Claude o Gemini se eligen por configuración. Toda salida se valida con el
// esquema antes de llegar a los agentes, sea cual sea el proveedor.

import type { z } from "zod";
import type { Deadline } from "../deadline";
import { pick, type Idioma } from "../idioma";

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
}

export interface StructuredResponse<T> {
  data: T;
  usage: Usage;
}

export interface LlmProvider {
  name: "claude" | "gemini";
  model: string;
  generate<T>(req: StructuredRequest<T>): Promise<StructuredResponse<T>>;
}

/** Error de IA con un mensaje para el usuario; el pipeline decide cómo degradar. */
export class LlmError extends Error {}

/** Por debajo de esto no vale la pena empezar una llamada: no alcanzaría a terminar. */
export const MIN_CALL_MS = 5_000;

/** Tiempo disponible para la siguiente llamada, o error si ya no alcanza. */
export function ensureTime(deadline: Deadline, idioma: Idioma = "es"): number {
  const ms = deadline.remaining();
  if (ms < MIN_CALL_MS) throw new LlmError(pick(idioma, "no queda tiempo para consultar a la IA en esta petición", "there is not enough time left to query the AI in this request"));
  return ms;
}

export const addUsage = (acc: Usage | undefined, u: Usage): Usage => ({
  model: u.model,
  inputTokens: (acc?.inputTokens ?? 0) + u.inputTokens,
  outputTokens: (acc?.outputTokens ?? 0) + u.outputTokens,
});
