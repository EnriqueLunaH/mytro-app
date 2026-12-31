// API compatible con OpenAI de mentira para comprobar la comparativa: un `fetch` que responde en memoria y no tiene
// ninguna vía a la red. Detrás corren los adaptadores y el agente reales. Sus cifras no miden a ningún modelo.

import type { CompatOptions } from "../src/lib/ai/compat";
import { MODOS_IA } from "./comparativa";

type ModoIa = (typeof MODOS_IA)[number];
type Contenido = string | { text: string }[];
interface Cuerpo {
  model: string;
  stream?: boolean;
  messages: { role: string; content: Contenido }[];
}
export interface PeticionSimulada {
  url: string;
  modo: ModoIa;
  cuerpo: Cuerpo;
}

/** `respalda`: propone lo que respaldan los datos. `cuelga`: no responde hasta que se corta. Un número es un estado HTTP. */
export type Conducta = "respalda" | "abstiene" | "cuelga" | "sin-consumo" | number;

/** Consumo ficticio de cada petición: 100 tokens. */
export const USO_SIMULADO = { prompt_tokens: 90, completion_tokens: 10, total_tokens: 100 };
/** Consultas que caben en el presupuesto del agente (MAX_CONSULTAS). */
const CONSULTAS = 6;

const texto = (c: Contenido) => (typeof c === "string" ? c : c.map((x) => x.text).join(""));
const modoDe = ({ stream, messages }: Cuerpo): ModoIa => (stream ? "strands" : texto(messages.find((m) => m.role === "user")!.content).startsWith("{") ? "ia-csv" : "llm-solo");

function turnoAgente(cuerpo: Cuerpo, conducta: Conducta): { name: string; args: unknown }[] {
  const responder = (pares: { txnId: string; eventId: string }[]) => [
    { name: "strands_structured_output", args: { decisiones: pares.map(({ txnId, eventId }) => ({ txnId, eventId, confidence: 0.95, razon: "simulada" })) } },
  ];
  if (conducta === "abstiene") return responder([]);
  const vistos = cuerpo.messages.filter((m) => m.role === "tool").map((m) => JSON.parse(texto(m.content)) as { txnId: string; eventId: string; respaldado: boolean });
  if (vistos.length) return responder(vistos.filter((v) => v.respaldado));
  const usuario = texto(cuerpo.messages.find((m) => m.role === "user")!.content);
  const { movimientos } = JSON.parse(usuario.slice(usuario.indexOf("{"))) as { movimientos: { txnId: string; candidatas: string[] }[] };
  return movimientos.flatMap(({ txnId, candidatas }) => candidatas.map((eventId) => ({ name: "contrastarPar", args: { txnId, eventId } }))).slice(0, CONSULTAS);
}

function respuestaJson(modo: ModoIa, cuerpo: Cuerpo, conducta: Conducta): unknown {
  if (modo === "llm-solo") return { conciliaciones: [], hallazgos: [] };
  const { candidatos } = JSON.parse(texto(cuerpo.messages.find((m) => m.role === "user")!.content)) as { candidatos: { txnId: string; eventId: string }[] };
  // Las propone todas: el verificador del motor descarta las que los datos no respaldan.
  return { decisiones: conducta === "abstiene" ? [] : candidatos.map(({ txnId, eventId }) => ({ txnId, eventId, confianza: 0.95, razon: "simulada" })) };
}

export function proveedorSimulado(conductaDe: (modo: ModoIa, n: number) => Conducta = () => "respalda") {
  const peticiones: PeticionSimulada[] = [];
  const enviar: NonNullable<CompatOptions["fetch"]> = async (url, init = {}) => {
    const cuerpo = JSON.parse(init.body as string) as Cuerpo;
    const modo = modoDe(cuerpo);
    peticiones.push({ url: String(url), modo, cuerpo });
    const n = peticiones.length;
    const conducta = conductaDe(modo, n);
    if (typeof conducta === "number") return Response.json({ error: { message: "DETALLE-PRIVADO" } }, { status: conducta, headers: { "retry-after": "0.01" } });
    if (conducta === "cuelga")
      return new Promise((_, rechazar) => {
        const cortar = () => rechazar(init.signal!.reason);
        if (init.signal!.aborted) cortar();
        else init.signal!.addEventListener("abort", cortar, { once: true });
      });
    const usage = conducta === "sin-consumo" ? undefined : USO_SIMULADO;
    if (!cuerpo.stream) return Response.json({ model: cuerpo.model, choices: [{ message: { content: JSON.stringify(respuestaJson(modo, cuerpo, conducta)) }, finish_reason: "stop" }], usage });
    const parte = (choices: unknown[], extra = {}) => `data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", choices, ...extra })}\n\n`;
    return new Response(
      [
        parte([{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }]),
        ...turnoAgente(cuerpo, conducta).map(({ name, args }, index) =>
          parte([{ index: 0, delta: { tool_calls: [{ index, id: `c${n}-${index}`, type: "function", function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: null }]),
        ),
        parte([{ index: 0, delta: {}, finish_reason: "tool_calls" }]),
        ...(usage ? [parte([], { usage })] : []),
        "data: [DONE]\n\n",
      ].join(""),
      { headers: { "content-type": "text/event-stream" } },
    );
  };
  return { peticiones, enviar };
}
