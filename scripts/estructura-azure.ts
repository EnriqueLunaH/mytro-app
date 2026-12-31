// Estructura técnica de una petición, para revisarla sin ver su contenido (`npm run prueba:azure -- --diagnostico`).
// Se muestra lo que está en una lista: un parámetro o una palabra de esquema nuevos aparecen por su nombre, sin su valor.

import type { CuerpoChat } from "./azure-simulado";

const OMITIDO = "[omitido]";
const CONFIGURACION = new Set(["stream", "stream_options", "max_completion_tokens", "max_tokens", "temperature", "reasoning_effort", "response_format", "tool_choice", "parallel_tool_calls"]);

/** JSON Schema con sus tipos, límites y nombres de campo; las descripciones y los valores de ejemplo se omiten. */
function esquema(valor: unknown): unknown {
  if (Array.isArray(valor)) return valor.map(esquema);
  if (typeof valor !== "object" || valor === null) return valor;
  return Object.fromEntries(
    Object.entries(valor).map(([k, v]) => {
      if (k === "properties" && typeof v === "object" && v) return [k, Object.fromEntries(Object.entries(v).map(([campo, s]) => [campo, esquema(s)]))];
      if (k === "items" || k === "anyOf" || k === "additionalProperties") return [k, esquema(v)];
      if (k === "type" || k === "required" || (k === "$schema" && /^https?:\/\/json-schema\.org\/[\w/.#-]+$/.test(String(v))) || typeof v === "number") return [k, v];
      return [k, OMITIDO];
    }),
  );
}

function mensaje(m: CuerpoChat["messages"][number] & { tool_calls?: { type?: string; function?: { name?: string } }[] }): string {
  const contenido = typeof m.content === "string" ? "cadena de texto" : Array.isArray(m.content) ? `partes [${m.content.map((c) => ("type" in c ? String(c.type) : "?")).join(", ")}]` : "sin contenido";
  return `${m.role}: ${contenido}${m.tool_calls ? `; pide ${m.tool_calls.map((t) => t.function?.name).join(", ")}` : ""}${"tool_call_id" in m ? "; con tool_call_id" : ""}`;
}

export function describirEstructura({ url, init, cuerpo }: { url: string; init: RequestInit; cuerpo: CuerpoChat }): string {
  const parametros = Object.keys(cuerpo);
  const herramientas = (cuerpo.tools ?? []) as { type?: string; function: { name: string; strict?: unknown; parameters?: unknown } }[];
  return [
    "Tipo de API: Chat Completions compatible con OpenAI (v1 de Azure)",
    `Método y ruta: ${init.method?.toUpperCase()} ${new URL(url).pathname}`,
    `Redirecciones: ${init.redirect === "error" ? "rechazadas" : "seguidas"}`,
    `Parámetros: ${parametros.join(", ")}`,
    "Configuración:",
    ...parametros.filter((p) => !["model", "messages", "tools"].includes(p)).map((p) => `  ${p}: ${CONFIGURACION.has(p) ? JSON.stringify(cuerpo[p]) : OMITIDO}`),
    `Presupuesto de salida: ${cuerpo.max_completion_tokens ?? cuerpo.max_tokens} tokens`,
    `Streaming: ${cuerpo.stream ? "sí" : "no"}`,
    `Mensajes (${cuerpo.messages.length}):`,
    ...cuerpo.messages.map((m, i) => `  [${i}] ${mensaje(m)}`),
    `Herramientas (${herramientas.length}):`,
    ...herramientas.flatMap((h, i) => [`  [${i}] ${h.function.name} (${h.type}; campos: ${Object.keys(h.function).join(", ")})`, `      ${JSON.stringify(esquema(h.function.parameters))}`]),
  ].join("\n");
}
