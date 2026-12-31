// Azure de mentira para `npm run prueba:azure`: un `fetch` que fabrica las respuestas en memoria y no tiene ninguna vía
// a la red. Rechaza los parámetros que rechaza cada modelo, para que la simulación detecte una regresión.

import type { PerfilAzure } from "../src/lib/ai/azure";

export const ESCENARIOS = ["correcta", "sin-contraste", "vacia", "incorrecta", "bucle", "sin-consumo", "corte", "400", "400-parametro", "400-esquema", "401", "403", "404", "429", "503"] as const;
export type Escenario = (typeof ESCENARIOS)[number];

type Contenido = string | { text: string }[];
export interface CuerpoChat {
  model: string;
  stream?: boolean;
  messages: { role: string; content: Contenido }[];
  tools?: { function: { name: string } }[];
  [parametro: string]: unknown;
}
export interface PeticionCapturada {
  url: string;
  init: RequestInit;
  cuerpo: CuerpoChat;
}

const texto = (c: Contenido) => (typeof c === "string" ? c : c.map((x) => x.text).join(""));
const error = (status: number, code: string | null = null, param: string | null = null) =>
  Response.json({ error: { message: "DETALLE-PRIVADO-DEL-SERVICIO", type: "invalid_request_error", code, param } }, { status, headers: { "apim-request-id": "00000000-0000-4000-8000-000000000000" } });

/** Código y parámetro con los que falla cada escenario que no es solo un estado. */
const DETALLES: Partial<Record<Escenario, [code: string, param?: string]>> = {
  "400-parametro": ["unsupported_parameter", "response_format"],
  "400-esquema": ["invalid_function_parameters", "tools[0].function.parameters"],
  "404": ["DeploymentNotFound"],
};

/** Lo que Azure documenta para cada modelo en Chat Completions. */
function parametroRechazado(perfil: PerfilAzure, cuerpo: CuerpoChat): string | undefined {
  if (perfil === "deepseek") return undefined;
  if ("max_tokens" in cuerpo) return "max_tokens";
  if ("temperature" in cuerpo) return "temperature";
  if (perfil === "luna" && cuerpo.tools && cuerpo.reasoning_effort !== "none") return "reasoning_effort";
}

/** Una petición de Strands: contrasta el movimiento de LICENCIAS y propone lo que las herramientas respaldan. */
function turnoStrands(escenario: Escenario, cuerpo: CuerpoChat): { name: string; args: unknown }[] {
  const usuario = texto(cuerpo.messages.find((m) => m.role === "user")!.content);
  const { movimientos } = JSON.parse(usuario.slice(usuario.indexOf("{"))) as { movimientos: { txnId: string; descripcion: string; candidatas: string[] }[] };
  const m = movimientos.find((x) => x.descripcion.includes("LICENCIAS"))!;
  const vistos = cuerpo.messages.filter((x) => x.role === "tool").map((x) => JSON.parse(texto(x.content)) as { txnId: string; eventId: string; respaldado: boolean });
  const responder = (pares: { txnId: string; eventId: string }[]) => [
    { name: "strands_structured_output", args: { decisiones: pares.map(({ txnId, eventId }) => ({ txnId, eventId, confidence: 0.95, razon: "TEXTO-PRIVADO-DEL-MODELO" })) } },
  ];
  if (escenario === "vacia") return responder([]);
  if (escenario === "sin-contraste") return responder([{ txnId: m.txnId, eventId: m.candidatas[0] }]);
  if (escenario === "bucle" || !vistos.length) return m.candidatas.slice(0, escenario === "bucle" ? 1 : undefined).map((eventId) => ({ name: "contrastarPar", args: { txnId: m.txnId, eventId } }));
  return responder(vistos.filter((v) => v.respaldado === (escenario !== "incorrecta")));
}

function respuestaClasica(escenario: Escenario, cuerpo: CuerpoChat): string {
  const { movimientos, facturas } = JSON.parse(texto(cuerpo.messages.find((m) => m.role === "user")!.content)) as {
    movimientos: { txnId: string; descripcion: string }[];
    facturas: { eventId: string; concepto: string }[];
  };
  const m = movimientos.find((x) => x.descripcion.includes("LICENCIAS"))!;
  const coincide = (concepto: string) => concepto.toUpperCase().includes("LICENCIAS") === (escenario !== "incorrecta");
  const elegida = facturas.find((f) => coincide(f.concepto))!;
  return JSON.stringify({ decisiones: escenario === "vacia" ? [] : [{ txnId: m.txnId, eventId: elegida.eventId, confianza: 0.95, razon: "TEXTO-PRIVADO-DEL-MODELO" }] });
}

/** Consumo ficticio por llamada. */
const USO = { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 };

export function azureSimulado(perfil: PerfilAzure, escenario: Escenario = "correcta") {
  const peticiones: PeticionCapturada[] = [];
  const enviar = async (url: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const cuerpo = JSON.parse(init.body as string) as CuerpoChat;
    peticiones.push({ url: String(url), init, cuerpo });
    const rechazado = parametroRechazado(perfil, cuerpo);
    if (rechazado) return error(400, "unsupported_parameter", rechazado);
    if (/^\d/.test(escenario)) return error(parseInt(escenario, 10), ...(DETALLES[escenario] ?? []));

    const usage = escenario === "sin-consumo" ? undefined : USO;
    if (!cuerpo.stream) return Response.json({ model: cuerpo.model, choices: [{ message: { content: respuestaClasica(escenario, cuerpo) }, finish_reason: "stop" }], usage });

    const n = peticiones.length;
    const parte = (choices: unknown[], extra = {}) => `data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", choices, ...extra })}\n\n`;
    const eventos = [
      // Azure abre con el resultado del filtro de contenido, sin opciones.
      parte([], { prompt_filter_results: [] }),
      parte([{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }]),
      ...turnoStrands(escenario, cuerpo).map(({ name, args }, index) =>
        parte([{ index: 0, delta: { tool_calls: [{ index, id: `c${n}-${index}`, type: "function", function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: null }]),
      ),
    ];
    if (escenario !== "corte") eventos.push(parte([{ index: 0, delta: {}, finish_reason: "tool_calls" }]), ...(usage ? [parte([], { usage })] : []), "data: [DONE]\n\n");
    return new Response(eventos.join(""), { headers: { "content-type": "text/event-stream" } });
  };
  return { peticiones, enviar };
}
