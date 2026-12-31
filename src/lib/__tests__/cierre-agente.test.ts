// Cómo termina el agente cuando se le acaba el presupuesto. El SDK, el pipeline y el motor son los reales; el modelo es
// un `fetch` en memoria. El proveedor simulado imita el contrato de OpenAI: si la petición fuerza una herramienta con
// nombre, contesta con ella y termina con `finish_reason: "stop"`. Nada de esto mide a un modelo real.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createStrandsDiferido } from "../ai/resolutor";
import type { PerfilAzure } from "../ai/azure";
import type { Idioma } from "../idioma";
import { runPipeline } from "../pipeline";
import { evaluate } from "../evaluate";
import { buildSampleDataset, type SampleDataset } from "../sample";
import { abono, casoComplementos } from "./caso-complementos";

const SALIDA = "strands_structured_output";
type Contenido = string | { text: string }[];
interface Cuerpo {
  max_completion_tokens?: number;
  messages: { role: string; content: Contenido }[];
  tools: { function: { name: string } }[];
  tool_choice?: unknown;
}
interface Contraste {
  txnId: string;
  eventId: string;
  respaldado?: boolean;
  facturaRelacionada?: { estado: string };
}
type Llamada = { name: string; args: unknown };
interface Turno {
  tools?: Llamada[];
  texto?: string;
  /** Por omisión, el que daría OpenAI. */
  fin?: string;
}
interface Vista {
  turno: number;
  pares: { txnId: string; eventId: string }[];
  movimientos: string[];
  vistos: Contraste[];
  /** La petición obliga a usar la salida estructurada. */
  forzado: boolean;
}
type Guion = (v: Vista) => Turno;

const texto = (c: Contenido) => (typeof c === "string" ? c : c.map((x) => x.text).join(""));
const FORZADA = { type: "function", function: { name: SALIDA } };

function simulado(guion: Guion) {
  const peticiones: Cuerpo[] = [];
  const enviar = async (_url: unknown, init: RequestInit = {}): Promise<Response> => {
    const cuerpo = JSON.parse(init.body as string) as Cuerpo;
    peticiones.push(cuerpo);
    const n = peticiones.length;
    const usuario = texto(cuerpo.messages.find((m) => m.role === "user")!.content);
    const { movimientos } = JSON.parse(usuario.slice(usuario.indexOf("{"))) as { movimientos: { txnId: string; candidatas: string[] }[] };
    const forzado = JSON.stringify(cuerpo.tool_choice) === JSON.stringify(FORZADA);
    const turno = guion({
      turno: n,
      pares: movimientos.flatMap((m) => m.candidatas.map((eventId) => ({ txnId: m.txnId, eventId }))),
      movimientos: movimientos.map((m) => m.txnId),
      vistos: cuerpo.messages.filter((m) => m.role === "tool").map((m) => JSON.parse(texto(m.content)) as Contraste),
      forzado,
    });
    const parte = (choices: unknown[], extra = {}) => `data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", choices, ...extra })}\n\n`;
    const tools = turno.tools ?? [];
    return new Response(
      [
        parte([{ index: 0, delta: { role: "assistant", content: turno.texto ?? "" }, finish_reason: null }]),
        ...tools.map(({ name, args }, index) =>
          parte([{ index: 0, delta: { tool_calls: [{ index, id: `c${n}-${index}`, type: "function", function: { name, arguments: typeof args === "string" ? args : JSON.stringify(args) } }] }, finish_reason: null }]),
        ),
        parte([{ index: 0, delta: {}, finish_reason: turno.fin ?? (tools.length && !forzado ? "tool_calls" : "stop") }]),
        parte([], { usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } }),
        "data: [DONE]\n\n",
      ].join(""),
      { headers: { "content-type": "text/event-stream" } },
    );
  };
  return { peticiones, enviar: enviar as typeof fetch };
}

const contrastarTodo = ({ pares }: Vista, ampliada = true): Llamada[] => pares.map((p) => ({ name: "contrastarPar", args: { ...p, ...(ampliada ? { incluirFacturaRelacionada: true } : {}) } }));
const alias = ({ movimientos }: Vista): Llamada[] => movimientos.map((txnId) => ({ name: "consultarAliasConfirmado", args: { txnId } }));
const responder = (pares: { txnId: string; eventId: string }[]): Llamada => ({
  name: SALIDA,
  args: { decisiones: pares.map(({ txnId, eventId }) => ({ txnId, eventId, confidence: 0.95, razon: "Coincide la evidencia" })) },
});
const respaldados = (v: Vista) => v.vistos.filter((x) => x.respaldado || x.facturaRelacionada?.estado === "evidencia-distintiva");

const AZURE = "https://recurso-simulado.services.ai.azure.com/openai/v1";
async function correr(ds: SampleDataset, guion: Guion, { idioma = "es", baseURL = AZURE, perfil }: { idioma?: Idioma; baseURL?: string; perfil?: PerfilAzure } = {}) {
  const { peticiones, enviar } = simulado(guion);
  const r = createStrandsDiferido({ modelo: "modelo-simulado", transporte: { baseURL, apiKey: "sintetica", fetch: enviar, perfil }, idioma });
  const result = await runPipeline(ds.cfdiFiles, { ...ds.bankCsv, kind: "csv" }, { rfc: ds.rfc, resolver: r.resolver, resolverUsage: r.usage, resolverStats: r.stats, idioma });
  const e = evaluate(result, ds);
  const resolutor = result.trace.find((t) => t.resolutor)!.resolutor!;
  return { result, peticiones, grupo: resolutor.grupos[0], resolutor, cuenta: { aciertos: e.conciliacion.tp, falsas: e.conciliacion.fp, enRevision: e.movimientosEnRevision } };
}

const positivo = () => casoComplementos();
const ambiguo = () => casoComplementos({ txns: [abono("SOPORTE", "PAGO"), abono("LICENCIAS", "PAGO")] });
const NADA = { aciertos: 0, falsas: 0, enRevision: 2 };
const nombres = (c: Cuerpo) => c.tools.map((t) => t.function.name);

beforeEach(() => {
  vi.stubGlobal("fetch", () => Promise.reject(new Error("intento de usar la red")));
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe("Cierre del agente", () => {
  it("1. positivo: responde en dos turnos y sin forzarlo", async () => {
    const { cuenta, grupo, peticiones } = await correr(positivo(), (v) => ({ tools: v.vistos.length ? [responder(respaldados(v))] : contrastarTodo(v) }));
    expect(cuenta).toEqual({ aciertos: 2, falsas: 0, enRevision: 0 });
    expect(grupo).toMatchObject({ estado: "completada", llamadas: 2, propuestas: { emitidas: 2, aceptadas: 2 } });
    for (const p of peticiones) {
      expect(p).not.toHaveProperty("tool_choice");
      expect(p.tools).toHaveLength(4);
    }
  });

  it("2. cuatro contrastes sin evidencia: abstención válida en el segundo turno", async () => {
    const { cuenta, grupo, resolutor } = await correr(ambiguo(), (v) => ({ tools: v.vistos.length ? [responder(respaldados(v))] : contrastarTodo(v) }));
    expect(cuenta).toEqual(NADA);
    expect(grupo).toMatchObject({ estado: "abstencion", llamadas: 2, herramientas: { contrastarPar: 4, consultarAliasConfirmado: 0 } });
    expect(resolutor).toMatchObject({ abstenciones: 1, fallos: 0 });
  });

  describe("3. cuatro contrastes y dos consultas de alias", () => {
    /** Con libertad escribe texto; solo usa la salida estructurada si la petición la exige. */
    const divagador: Guion = (v) => (v.forzado ? { tools: [responder(respaldados(v))] } : v.turno === 1 ? { tools: contrastarTodo(v) } : v.turno === 2 ? { tools: alias(v) } : { texto: "No hay evidencia suficiente." });

    it.each(["es", "en"] as const)("%s: el tercer turno exige la salida estructurada y el modelo se abstiene", async (idioma) => {
      const { cuenta, grupo, resolutor, peticiones } = await correr(ambiguo(), divagador, { idioma });
      expect(grupo).toMatchObject({ estado: "abstencion", llamadas: 3, herramientas: { contrastarPar: 4, consultarAliasConfirmado: 2 }, propuestas: { emitidas: 0 }, tokens: { entrada: 300, salida: 30 } });
      expect(resolutor).toMatchObject({ abstenciones: 1, fallos: 0 });
      expect(cuenta).toEqual(NADA);
      expect(peticiones.map((p) => p.tool_choice)).toEqual([undefined, undefined, FORZADA]);
      expect(peticiones.map((p) => p.tools.length)).toEqual([4, 4, 1]);
      expect(nombres(peticiones[2])).toEqual([SALIDA]);
      expect(peticiones.map((p) => p.max_completion_tokens)).toEqual([1024, 1024, 1024]);
    });

    it("el mismo recorrido conserva los dos aciertos si hay evidencia", async () => {
      expect((await correr(positivo(), divagador)).cuenta).toEqual({ aciertos: 2, falsas: 0, enRevision: 0 });
    });

    it("con las seis consultas en el primer turno, el segundo ya es el de la respuesta", async () => {
      const { grupo, peticiones } = await correr(ambiguo(), (v) => (v.forzado ? { tools: [responder([])] } : { tools: [...contrastarTodo(v), ...alias(v)] }));
      expect(grupo).toMatchObject({ estado: "abstencion", llamadas: 2 });
      expect(peticiones.map((p) => p.tool_choice)).toEqual([undefined, FORZADA]);
    });

    it("también vale si el proveedor termina con tool_calls", async () => {
      const { grupo } = await correr(ambiguo(), (v) => ({ ...divagador(v), ...(v.forzado ? { fin: "tool_calls" } : {}) }));
      expect(grupo.estado).toBe("abstencion");
    });
  });

  it.each([
    ["prosa", "No hay evidencia suficiente para decidir."],
    ["un JSON válido", '{"decisiones":[]}'],
    ["un JSON con propuestas", '{"decisiones":[{"txnId":"M1","eventId":"F1","confidence":1,"razon":"x"}]}'],
    ["nada", ""],
  ])("4. %s como texto en el último turno sigue siendo un fallo, no una abstención", async (_, libre) => {
    for (const ds of [ambiguo(), positivo()]) {
      const { cuenta, grupo, resolutor } = await correr(ds, (v) => (v.turno === 1 ? { tools: contrastarTodo(v) } : v.turno === 2 ? { tools: alias(v) } : { texto: libre }));
      expect(grupo).toMatchObject({ estado: "limite-llamadas", llamadas: 3 });
      expect(resolutor).toMatchObject({ abstenciones: 0, fallos: 1 });
      expect(cuenta).toEqual(NADA);
    }
  });

  describe("5. consultas fuera del presupuesto", () => {
    it.each(["tool_calls", "stop"])("la séptima consulta corta aunque ya no se ofrezca la herramienta (%s)", async (fin) => {
      const { cuenta, grupo, peticiones } = await correr(positivo(), (v) => (v.turno === 1 ? { tools: [...contrastarTodo(v), ...alias(v)] } : { tools: [contrastarTodo(v)[0], responder(respaldados(v))], fin }));
      expect(grupo).toMatchObject({ estado: "limite-herramientas", llamadas: 2, herramientas: { contrastarPar: 4, consultarAliasConfirmado: 2 } });
      expect(peticiones).toHaveLength(2);
      expect(cuenta).toEqual(NADA);
    });

    it("consultar en el tercer turno en vez de responder agota las llamadas", async () => {
      const { cuenta, grupo } = await correr(positivo(), (v) => ({ tools: [contrastarTodo(v)[v.turno - 1]], fin: "tool_calls" }));
      expect(grupo).toMatchObject({ estado: "limite-llamadas", llamadas: 3, herramientas: { contrastarPar: 3 } });
      expect(cuenta).toEqual(NADA);
    });
  });

  it.each<[string, Turno]>([
    ["sin decisiones", { tools: [{ name: SALIDA, args: {} }] }],
    ["con una propiedad de más", { tools: [{ name: SALIDA, args: { decisiones: [], abstencion: true } }] }],
    ["con argumentos que no son JSON", { tools: [{ name: SALIDA, args: '{"decisiones": [' }] }],
    ["cortada por longitud", { tools: [{ name: SALIDA, args: '{"decisiones": [' }], fin: "length" }],
  ])("6. respuesta forzada %s: error de esquema", async (_, mala) => {
    const { cuenta, grupo, resolutor } = await correr(ambiguo(), (v) => (v.turno === 1 ? { tools: contrastarTodo(v) } : v.turno === 2 ? { tools: alias(v) } : mala));
    expect(grupo).toMatchObject({ estado: "esquema", llamadas: 3 });
    expect(resolutor).toMatchObject({ abstenciones: 0, fallos: 1 });
    expect(cuenta).toEqual(NADA);
  });

  it("7. T09 se resuelve igual, en dos turnos o forzando el tercero", async () => {
    const ds = buildSampleDataset();
    const directo: Guion = (v) => ({ tools: v.vistos.length ? [responder(respaldados(v))] : contrastarTodo(v, false).slice(0, 6) });
    const conRodeo: Guion = (v) => (v.forzado ? { tools: [responder(respaldados(v))] } : v.vistos.length ? { texto: "Creo que ya está." } : { tools: contrastarTodo(v, false).slice(0, 6) });
    const [a, b] = [await correr(ds, directo), await correr(ds, conRodeo)];
    const conIa = (r: typeof a) => r.result.matches.filter((m) => m.method === "llm").map((m) => [m.txnId, m.eventIds]);
    expect(conIa(a).map(([t]) => t)).toContain(ds.txnIdByKey.T09);
    expect(conIa(b)).toEqual(conIa(a));
    expect(a.cuenta.falsas).toBe(0);
    expect(a.peticiones[0]).not.toHaveProperty("tool_choice");
  });

  it("DeepSeek en Azure solo ve la salida estructurada, pero no se le exige con tool_choice", async () => {
    const { grupo, peticiones } = await correr(ambiguo(), (v) => (v.turno === 1 ? { tools: contrastarTodo(v) } : v.turno === 2 ? { tools: alias(v) } : { tools: [responder([])] }), { perfil: "deepseek" });
    expect(grupo.estado).toBe("abstencion");
    for (const p of peticiones) expect(p).not.toHaveProperty("tool_choice");
    expect(nombres(peticiones[2])).toEqual([SALIDA]);
  });

  it("las instrucciones piden cerrar con decisiones vacías cuando ya no queda nada que consultar", async () => {
    for (const [idioma, frases] of [
      ["es", ["todos los pares", '"decisiones" vacía', "último turno"]],
      ["en", ["every candidate pair", 'empty "decisiones"', "last turn"]],
    ] as const) {
      const { peticiones } = await correr(ambiguo(), () => ({ tools: [responder([])] }), { idioma });
      const sistema = texto(peticiones[0].messages[0].content);
      for (const f of frases) expect(sistema).toContain(f);
    }
  });
});
