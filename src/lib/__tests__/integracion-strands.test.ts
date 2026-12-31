// Integración del agente de Strands con el pipeline y la ruta. El SDK y el cliente de OpenAI son los reales; el modelo
// es un servidor HTTP local, así que no hay proveedores ni credenciales de verdad.

import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET, POST } from "@/app/api/reconcile/route";
import { translateMotivo, translateStep, translateTraceDetail } from "@/i18n/analysis";
import { translate, type Lang, type Translate } from "@/i18n/messages";
import { describirGrupos, resumirResolutor } from "@/i18n/resolutor";
import { getProvider, LlmError, type LlmProvider } from "../ai";
import { destinoValido, esGroq, serviceLabel } from "../ai/compat";
import { transporteStrands } from "../ai/resolutor";
import type { OpcionesStrands } from "../ai/strands";
import { contextoCarga, contextoMuestra } from "../contexto-memoria";
import { createDeadline, type Deadline } from "../deadline";
import { createResolver } from "../llm";
import type { MemoriaAlias } from "../memoria";
import { runPipeline, type PipelineOptions } from "../pipeline";
import { reconcile } from "../reconcile";
import { assembleDataset, buildSampleDataset, USER_RFC } from "../sample";
import type { InvestigacionGrupo, ReconciliationResult, TraceEvent } from "../types";

/** Cuántas veces se cargó el SDK y con qué opciones se creó cada agente. Todo lo demás es real. */
const sdk = vi.hoisted(() => ({ cargas: 0, opciones: [] as unknown[] }));
vi.mock("@strands-agents/sdk", async (original) => {
  sdk.cargas++;
  const real = await original<typeof import("@strands-agents/sdk")>();
  return { ...real, configureLogging: vi.fn(real.configureLogging) };
});
vi.mock("../ai/strands", async (original) => {
  const real = await original<typeof import("../ai/strands")>();
  return { ...real, createStrandsResolver: vi.fn((o: OpcionesStrands) => (sdk.opciones.push(o), real.createStrandsResolver(o))) };
});
vi.mock("../deadline", async (original) => {
  const real = await original<typeof import("../deadline")>();
  return { ...real, createDeadline: vi.fn(real.createDeadline) };
});

// ---------------------------------------------------------------------------
// Modelo simulado
// ---------------------------------------------------------------------------

interface Mensaje {
  role: string;
  content: string | { text: string }[];
}
interface Peticion {
  headers: IncomingHttpHeaders;
  body: { model: string; stream?: boolean; messages: Mensaje[] };
  /** Todo lo que recibió el modelo, para saber de qué grupo se trata. */
  texto: string;
}
interface Turno {
  tools?: { name: string; args: unknown }[];
  /** Respuesta del modo clásico, que no usa herramientas ni streaming. */
  json?: unknown;
  /** `null`: el proveedor no informa el consumo. */
  uso?: [number, number] | null;
  estado?: number;
  cuerpo?: string;
}
type Guion = (p: Peticion, n: number) => Turno | Promise<Turno>;

const cierres: (() => Promise<void>)[] = [];

async function servidor(guion: Guion) {
  const peticiones: Peticion[] = [];
  const server = createServer((req, res) => {
    let texto = "";
    req.on("data", (d) => (texto += d));
    req.on("end", async () => {
      const p: Peticion = { headers: req.headers, body: JSON.parse(texto), texto };
      peticiones.push(p);
      const n = peticiones.length;
      const t = await guion(p, n);
      if (t.estado) return void res.writeHead(t.estado, { "content-type": "application/json" }).end(t.cuerpo ?? "{}");
      const usage = t.uso === null ? undefined : { prompt_tokens: t.uso?.[0] ?? 100, completion_tokens: t.uso?.[1] ?? 10, total_tokens: 0 };
      if (!p.body.stream) return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ model: p.body.model, choices: [{ message: { content: JSON.stringify(t.json) }, finish_reason: "stop" }], usage }));
      res.writeHead(200, { "content-type": "text/event-stream" });
      const parte = (delta: unknown, finish_reason: string | null = null, extra = {}) =>
        res.write(`data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason }], ...extra })}\n\n`);
      parte({ role: "assistant", content: "" });
      t.tools?.forEach(({ name, args }, index) => parte({ tool_calls: [{ index, id: `c${n}-${index}`, type: "function", function: { name, arguments: JSON.stringify(args) } }] }));
      parte({}, t.tools ? "tool_calls" : "stop", { usage });
      res.end("data: [DONE]\n\n");
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  cierres.push(() => new Promise((r) => (server.closeAllConnections(), server.close(() => r()))));
  return { peticiones, baseURL: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1` };
}

beforeEach(() => {
  sdk.opciones.length = 0;
  vi.mocked(createDeadline).mockClear();
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(async () => {
  vi.mocked(console.warn).mockRestore();
  vi.unstubAllEnvs();
  await Promise.all(cierres.splice(0).map((cerrar) => cerrar()));
});

const responder = (...decisiones: unknown[]) => ({ name: "strands_structured_output", args: { decisiones } });
const propuesta = (txnId: string, eventId: string, confidence = 0.95) => ({ txnId, eventId, confidence, razon: "Coincide el concepto" });

// ---------------------------------------------------------------------------
// Datos: cada empate son dos facturas del mismo importe y dos abonos que se distinguen por el concepto.
// ---------------------------------------------------------------------------

const FECHA = "2026-11-10";
const CLIENTE = { rfc: "GSO200115MN3", nombre: "GRUPO SOLAR SA DE CV" };
const SERVICIOS = [["LICENCIAS", "SOPORTE"], ["HOSPEDAJE", "DOMINIO"], ["AUDITORIA", "NOMINA"], ["DISENO", "FOTOGRAFIA"], ["CAPACITACION", "TRADUCCION"], ["MUDANZA", "LIMPIEZA"]];

/** Los importes de un empate no son suma de los de otros. `reservados`: movimientos con una sola factura y sin pistas de quién paga, que solo decide una persona. Van intercalados. */
function mes(empates: number, { reservados = 0, clave = "", descripcion = (c: string) => `SPEI RECIBIDO ${c}` } = {}) {
  const lote = [];
  for (let i = 0; i < Math.max(empates, reservados); i++) {
    if (i < reservados) lote.push({ key: `R${i + 1}`, concepto: "Renta", total: 77 + i * 10, texto: "SPEI RECIBIDO 0099" });
    if (i < empates) SERVICIOS[i].forEach((c, j) => lote.push({ key: `E${i + 1}${"AB"[j]}`, concepto: `${c} ${clave}`.trim(), total: 1000 * 3 ** i, texto: descripcion(c) }));
  }
  return assembleDataset({
    invoices: lote.map(({ key, concepto, total }, i) => ({ key, folio: `Z9${String(i).padStart(2, "0")}`, fecha: FECHA, direccion: "ingreso" as const, contraparte: CLIENTE, concepto, total, metodoPago: "PUE" as const, formaPago: "03" })),
    pagos: [],
    txns: lote.map(({ key, texto, total }) => ({ key, fecha: FECHA, descripcion: texto, tipo: "abono" as const, monto: total })),
    truth: { matches: {}, findings: [] },
    saldoInicial: 0,
    bankName: "prueba",
  });
}
type Mes = ReturnType<typeof mes>;

const consultar = (name: string, args: object) => ({ name, args });
const movimientosDe = (p: Peticion): { txnId: string; candidatas: string[] }[] => {
  const { content } = p.body.messages.find((m) => m.role === "user")!;
  const texto = typeof content === "string" ? content : content.map((c) => c.text).join("");
  return JSON.parse(texto.slice(texto.indexOf("{"))).movimientos;
};
const resultados = (p: Peticion) => p.body.messages.filter((m) => m.role === "tool").map(({ content }) => JSON.parse(typeof content === "string" ? content : content.map((c) => c.text).join("")));
/** Contrasta todos los pares y propone los respaldados. */
const acierta: Guion = (p) => {
  const vistos = resultados(p);
  if (!vistos.length) return { tools: movimientosDe(p).flatMap((m) => m.candidatas.map((f) => consultar("contrastarPar", { txnId: m.txnId, eventId: f }))) };
  return { tools: [responder(...vistos.filter((r) => r.respaldado).map((r) => propuesta(r.txnId, r.eventId)))] };
};
/** Lo mismo para el resolutor clásico: empareja por la palabra que comparten la descripción y el concepto. */
const aciertaClasico: Guion = (p) => {
  const { movimientos, facturas } = pedidoClasico(p);
  return { json: { decisiones: movimientos.map((m) => ({ txnId: m.txnId, eventId: facturas.find((f) => m.descripcion.includes(f.concepto))!.eventId, confianza: 0.95, razon: "Coincide el concepto" })) } };
};
const pedidoClasico = (p: Peticion): { movimientos: { txnId: string; descripcion: string }[]; facturas: { eventId: string; concepto: string }[] } => {
  const { content } = p.body.messages.find((m) => m.role === "user")!;
  return JSON.parse(content as string);
};

// ---------------------------------------------------------------------------
// Entradas: el pipeline con la factoría del agente y la ruta HTTP con variables de entorno sintéticas
// ---------------------------------------------------------------------------

const agente = async (o: Partial<OpcionesStrands> & { baseURL: string }) => {
  const { baseURL, ...resto } = o;
  const { createStrandsResolver } = await import("../ai/strands");
  return createStrandsResolver({ modelo: "modelo-simulado", transporte: { baseURL, apiKey: "sintetica" }, ...resto } as OpcionesStrands);
};
const deResolutor = (r: { resolver: PipelineOptions["resolver"]; usage: PipelineOptions["resolverUsage"]; stats: PipelineOptions["resolverStats"] }): PipelineOptions => ({ resolver: r.resolver, resolverUsage: r.usage, resolverStats: r.stats });
const correr = (ds: Mes, o: PipelineOptions) => runPipeline(ds.cfdiFiles, { ...ds.bankCsv, kind: "csv" }, { rfc: USER_RFC, ...o });
const etapa = (r: { trace: TraceEvent[] }) => r.trace.find((t) => t.agent === "Resolutor IA")!;
const nota = (r: { trace: TraceEvent[] }) => r.trace.find((t) => t.agent === "Orquestador" && /resolutor|Resolver/.test(t.step));

const VARIABLES = ["GEMINI_API_KEY", "GOOGLE_API_KEY", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "MYTRO_PROVIDER", "MYTRO_DISABLE_LLM", "MYTRO_GEMINI_MODEL", "MYTRO_MODEL", "GROQ_API_KEY", "MYTRO_FALLBACK", "MYTRO_FALLBACK_BASE_URL", "MYTRO_FALLBACK_MODEL", "MYTRO_FALLBACK_API_KEY", "MYTRO_RESOLVER"];
const env = (vars: Record<string, string> = {}) => VARIABLES.forEach((k) => vi.stubEnv(k, vars[k] ?? ""));
const conStrands = (baseURL: string, extra: Record<string, string> = {}) => env({ MYTRO_RESOLVER: "strands", MYTRO_FALLBACK_BASE_URL: baseURL, MYTRO_FALLBACK_MODEL: "modelo-simulado", MYTRO_FALLBACK_API_KEY: "sintetica", ...extra });

let ips = 0;
const nuevaIp = () => `10.13.${Math.floor(++ips / 250)}.${ips % 250}`;
const pedirDemo = (cuerpo: object, ip = nuevaIp()) =>
  POST(new Request("http://localhost/api/reconcile", { method: "POST", headers: { "content-type": "application/json", "x-forwarded-for": ip }, body: JSON.stringify(cuerpo) }));
function pedirCarga(ds: { cfdiFiles: Mes["cfdiFiles"]; bankCsv: Mes["bankCsv"] }, campos: Record<string, string> = {}, ip = nuevaIp()) {
  const form = new FormData();
  for (const f of ds.cfdiFiles) form.append("cfdi", new File([f.content], f.name));
  form.append("banco", new File([ds.bankCsv.content], "banco.csv"));
  for (const [k, v] of Object.entries({ rfc: USER_RFC, ...campos })) form.append(k, v);
  return POST(new Request("http://localhost/api/reconcile", { method: "POST", headers: { "x-forwarded-for": ip }, body: form }));
}
async function reporte(respuesta: Promise<Response>): Promise<ReconciliationResult> {
  const res = await respuesta;
  const datos = await res.json();
  expect(res.status, datos.error).toBe(200);
  return datos.result;
}

/** Identidades de R11 en cada empate y en el total. */
function comprobarCuentas(r: ReconciliationResult) {
  const { propuestas: total, grupos } = etapa(r).resolutor!;
  const suma = (o: object) => Object.values(o).reduce((a: number, b: number) => a + b, 0);
  const consultados = grupos.filter((g) => g.propuestas);
  for (const { propuestas: p } of consultados) {
    expect(p!.emitidas).toBe(suma(p!.descartadas!) + p!.entregadas);
    expect(p!.entregadas).toBe(p!.aceptadas + suma(p!.rechazadas));
  }
  expect(total.emitidas).toBe(total.descartadas + total.entregadas);
  expect(total.entregadas).toBe(total.aceptadas + total.rechazadas);
}

// ---------------------------------------------------------------------------
// Van primero: el SDK todavía no se cargó en este archivo.
// ---------------------------------------------------------------------------

describe("A1 y A4: cuándo no se inicia el SDK", () => {
  const COMPAT = { MYTRO_FALLBACK_BASE_URL: "http://127.0.0.1:9/v1", MYTRO_FALLBACK_MODEL: "modelo-simulado" };
  afterEach(() => {
    expect(sdk.cargas).toBe(0);
    expect(sdk.opciones).toEqual([]);
  });

  it.each<[string, Record<string, string>, object, object]>([
    ["IA desactivada", { ...COMPAT, MYTRO_DISABLE_LLM: "1" }, {}, { disponible: null, razon: "ia-desactivada" }],
    ["demo sin IA", COMPAT, { ia: false }, { disponible: null, razon: "ia-omitida" }],
    ["sin proveedor", {}, {}, { disponible: null, razon: "sin-proveedor" }],
    ["proveedor incompatible", { ...COMPAT, GEMINI_API_KEY: "sintetica" }, {}, { disponible: null, razon: "proveedor-incompatible" }],
    ["clave de Groq sin destino explícito", { GROQ_API_KEY: "sintetica" }, {}, { disponible: null, razon: "destino-no-explicito" }],
    ["destino con credenciales", { ...COMPAT, MYTRO_FALLBACK_BASE_URL: "https://u:p@example.com/v1" }, {}, { disponible: null, razon: "destino-invalido" }],
  ])("strands con %s: los empates quedan en revisión y se dice por qué", async (_, vars, cuerpo, motor) => {
    env({ MYTRO_RESOLVER: "strands", ...vars });
    const red = vi.spyOn(globalThis, "fetch");
    const r = await reporte(pedirDemo(cuerpo));
    expect(red).not.toHaveBeenCalled();
    red.mockRestore();
    expect(etapa(r)).toMatchObject({ status: "omitido", ms: 0, resolutor: { motor: { solicitado: "strands", efectivo: null, ...motor }, empates: { investigables: 1, investigados: 0 }, consumo: "sin-llamadas", grupos: [{ estado: "sin-ia" }] } });
    expect(etapa(r).llm).toBeUndefined();
    expect(r.review).toHaveLength(1);
    expect(r.matches.length).toBeGreaterThan(5);
    const configuracion = /incompatible|destino/.test(etapa(r).resolutor!.motor!.razon!);
    expect(!!nota(r)).toBe(configuracion);
    if (configuracion) expect(nota(r)).toMatchObject({ status: "aviso" });
  });

  it.each([undefined, "clasico", "CLASICO "])("con MYTRO_RESOLVER=%s ejecuta el clásico", async (valor) => {
    const s = await servidor(() => ({ json: { decisiones: [] } }));
    env({ MYTRO_FALLBACK_BASE_URL: s.baseURL, MYTRO_FALLBACK_MODEL: "modelo-simulado", ...(valor ? { MYTRO_RESOLVER: valor } : {}) });
    const r = await reporte(pedirDemo({}));
    expect(s.peticiones).toHaveLength(1);
    expect(s.peticiones[0].body.stream).toBeUndefined();
    expect(etapa(r)).toMatchObject({ status: "ok", resolutor: { motor: { solicitado: "clasico", disponible: "clasico", efectivo: "clasico" }, abstenciones: 1 } });
    expect(nota(r)).toBeUndefined();
  });

  it("un valor desconocido conserva el clásico y avisa sin repetir el valor", async () => {
    const s = await servidor(() => ({ json: { decisiones: [] } }));
    env({ MYTRO_FALLBACK_BASE_URL: s.baseURL, MYTRO_RESOLVER: "VALOR-RARO" });
    const r = await reporte(pedirDemo({}));
    expect(etapa(r).resolutor!.motor).toEqual({ solicitado: "clasico", disponible: "clasico", efectivo: "clasico" });
    expect(nota(r)).toMatchObject({ status: "aviso", detail: "MYTRO_RESOLVER tiene un valor desconocido; se usa el resolutor clásico." });
    expect(JSON.stringify(r.trace)).not.toContain("VALOR-RARO");
  });

  it("sin empates, solo con grupos para una persona, o si la lectura falla, no se consulta a nadie", async () => {
    const s = await servidor(acierta);
    conStrands(s.baseURL);
    const vacio = await reporte(pedirCarga({ ...mes(0, { reservados: 0 }), cfdiFiles: mes(1).cfdiFiles, bankCsv: { name: "b.csv", content: "Fecha,Concepto,Cargo,Abono\n01/11/2026,COMISION,10,\n" } }));
    expect(etapa(vacio)).toMatchObject({ status: "omitido", detail: "No hubo empates por investigar", resolutor: { motor: { solicitado: "strands", disponible: "strands", efectivo: null, razon: "sin-empates" }, grupos: [] } });
    const humanos = await reporte(pedirCarga(mes(0, { reservados: 2 })));
    expect(etapa(humanos)).toMatchObject({ status: "omitido", detail: "No hubo empates por investigar; 2 solo los puede decidir una persona", resolutor: { empates: { investigables: 0, soloPersona: 2 }, grupos: [{ estado: "no-elegible" }, { estado: "no-elegible" }] } });
    const roto = await pedirCarga({ ...mes(1), bankCsv: { name: "b.csv", content: "nada" } });
    expect(roto.status).toBe(422);
    expect(s.peticiones).toHaveLength(0);
  });

  it("con la cuota agotada, el CSV corre solo con reglas", async () => {
    const s = await servidor(() => ({ json: { decisiones: [] } }));
    env({ MYTRO_FALLBACK_BASE_URL: s.baseURL });
    const ip = nuevaIp();
    for (let i = 0; i < 8; i++) await pedirDemo({}, ip);
    conStrands(s.baseURL);
    const antes = s.peticiones.length;
    const r = await reporte(pedirDemo({}, ip));
    expect(s.peticiones).toHaveLength(antes);
    expect(etapa(r)).toMatchObject({ status: "omitido", resolutor: { motor: { solicitado: "strands", efectivo: null, razon: "cuota" } } });
    expect((await pedirDemo({ banco: "text" }, ip)).status).toBe(429);
  });
});

describe("Defectos reproducidos", () => {
  it("caso 1: un 503 y una abstención no se confunden", async () => {
    const s = await servidor((p) => (p.texto.includes("LICENCIAS") ? { estado: 503 } : { tools: [responder()], uso: [123, 19] }));
    const r = await correr(mes(2), deResolutor(await agente({ baseURL: s.baseURL })));
    expect(etapa(r)).toMatchObject({ status: "aviso", llm: { inputTokens: 123, outputTokens: 19 }, consumoParcial: true });
    expect(etapa(r).ms).toBeGreaterThan(0);
    expect(etapa(r).detail).toMatch(/0 rechazada\(s\); 1 abstención\(es\): la IA respondió sin proponer; 1 empate\(s\) sin terminar por un fallo$/);
    expect(r.review.map((x) => x.motivo)).toEqual([expect.stringMatching(/el resolutor IA falló \(.*503/), "Empate entre candidatos; la IA respondió sin proponer ninguna factura"]);
    expect(etapa(r).resolutor!.grupos).toMatchObject([
      { grupo: "E1", estado: "proveedor", llamadas: 1, consumo: "desconocido" },
      { grupo: "E2", estado: "abstencion", llamadas: 1, consumo: "completo", tokens: { entrada: 123, salida: 19 } },
    ]);
    comprobarCuentas(r);
  });

  it("caso 2: una propuesta sin contraste no es confianza insuficiente", async () => {
    const s = await servidor(() => ({ tools: [responder(propuesta("M1", "F1", 0.99))] }));
    const r = await correr(mes(1), deResolutor(await agente({ baseURL: s.baseURL })));
    expect(r.review.map((x) => x.motivo)).toEqual(["Empate entre candidatos; se descartó una propuesta de la IA que no se contrastó antes con los datos"]);
    expect(etapa(r)).toMatchObject({ status: "ok", detail: expect.stringContaining("; 1 propuesta(s) descartada(s) antes de llegar al verificador") });
    expect(etapa(r).resolutor).toMatchObject({ abstenciones: 0, fallos: 0, propuestas: { emitidas: 1, descartadas: 1, entregadas: 0, aceptadas: 0, rechazadas: 0 } });
    comprobarCuentas(r);
  });
});

describe("A4: configuración compatible", () => {
  it("strands con un destino explícito resuelve con el modelo, la clave y el destino indicados", async () => {
    const s = await servidor(acierta);
    conStrands(s.baseURL, { GROQ_API_KEY: "clave-de-groq" });
    const r = await reporte(pedirDemo({}));
    expect(r.matches.filter((m) => m.method === "llm")).toHaveLength(2);
    expect(r.review).toEqual([]);
    expect(etapa(r)).toMatchObject({ status: "ok", llm: { model: "modelo-simulado", inputTokens: 200, outputTokens: 20 }, resolutor: { motor: { solicitado: "strands", disponible: "strands", efectivo: "strands" }, modelo: "modelo-simulado", llamadas: 2, herramientas: { contrastarPar: 4 }, consumo: "completo", propuestas: { emitidas: 2, aceptadas: 2 } } });
    expect(etapa(r).consumoParcial).toBeUndefined();
    for (const p of s.peticiones) expect(p.headers.authorization).toBe("Bearer sintetica");
    // La clave de Groq no va a otro servidor.
    conStrands(s.baseURL, { GROQ_API_KEY: "clave-de-groq", MYTRO_FALLBACK_API_KEY: "" });
    await reporte(pedirDemo({}));
    expect(s.peticiones.at(-1)!.headers).not.toHaveProperty("authorization");
  });

  it("los campos del cliente no eligen motor, proveedor, destino, modelo ni presupuesto", async () => {
    const s = await servidor(() => ({ json: { decisiones: [] } }));
    const senuelo = await servidor(() => ({ estado: 500 }));
    env({ MYTRO_FALLBACK_BASE_URL: s.baseURL, MYTRO_FALLBACK_MODEL: "del-servidor" });
    const extra = { resolver: "strands", MYTRO_RESOLVER: "strands", motor: "strands", provider: "gemini", modelo: "x", model: "x", baseURL: senuelo.baseURL, transporte: JSON.stringify({ baseURL: senuelo.baseURL }), herramientas: "[]", maxLlamadas: "99", deadline: "1" };
    for (const r of [await reporte(pedirDemo(extra)), await reporte(pedirCarga(mes(1), extra))]) expect(etapa(r).resolutor!.motor).toMatchObject({ solicitado: "clasico", efectivo: "clasico" });
    expect(s.peticiones.map((p) => p.body.model)).toEqual(["del-servidor", "del-servidor"]);
    expect(senuelo.peticiones).toHaveLength(0);
    expect(sdk.opciones).toEqual([]);
  });

  it("reconoce el servicio por su host exacto, no por una parte de la URL", () => {
    expect(esGroq("https://api.groq.com/openai/v1")).toBe(true);
    for (const u of ["https://api.groq.com.example.com/v1", "https://example.com/api.groq.com", "https://example.com/?x=groq.com", "http://api.groq.com/openai/v1", "no-es-url"]) expect(esGroq(u)).toBe(false);
    expect(serviceLabel("https://example.com/a:11434/v1")).toBe("example.com");
    expect(serviceLabel("no-es-url?clave=SECRETA")).not.toContain("SECRETA");
    for (const u of ["https://recurso.openai.azure.com/openai/v1/", "http://localhost:11434/v1", "http://127.0.0.1:8080"]) expect(destinoValido(u)).toBe(true);
    for (const u of ["", "ftp://example.com", "https://u:p@example.com/v1", "https://example.com/v1?key=x", "https://example.com/v1#x"]) expect(destinoValido(u)).toBe(false);

    env({ MYTRO_FALLBACK_BASE_URL: "https://api.groq.com.example.com/v1", GROQ_API_KEY: "clave-de-groq" });
    expect(transporteStrands(getProvider()!)).toMatchObject({ ok: true, transporte: { apiKey: undefined } });
    env({ MYTRO_FALLBACK_BASE_URL: "https://api.groq.com/openai/v1", GROQ_API_KEY: "clave-de-groq" });
    expect(transporteStrands(getProvider()!)).toMatchObject({ ok: true, transporte: { apiKey: "clave-de-groq" } });
  });

  it("con proveedor principal y respaldo compatible, no pasa en silencio al respaldo", async () => {
    const s = await servidor(acierta);
    conStrands(s.baseURL, { GEMINI_API_KEY: "sintetica" });
    expect(getProvider()!.fallback?.name).toBe("compat");
    const r = await reporte(pedirDemo({}));
    expect(etapa(r).resolutor!.motor).toMatchObject({ efectivo: null, razon: "proveedor-incompatible" });
    expect(s.peticiones).toHaveLength(0);
  });

  it("GET informa de la configuración sin destinos ni claves", async () => {
    conStrands("https://recurso-privado.example.com/v1", { MYTRO_FALLBACK_API_KEY: "CLAVE-SECRETA" });
    expect(await (await GET()).json()).toEqual({ llm: true, model: "modelo-simulado", provider: "compat", fallback: null, resolver: { solicitado: "strands", disponible: "strands" } });
    env({ MYTRO_RESOLVER: "strands", GROQ_API_KEY: "CLAVE-SECRETA" });
    const cuerpo = await (await GET()).json();
    expect(cuerpo.resolver).toEqual({ solicitado: "strands", disponible: null, razon: "destino-no-explicito" });
    expect(JSON.stringify(cuerpo)).not.toMatch(/SECRETA|https?:/);
  });

  it("un PDF con un proveedor que no lo lee conserva el error del extractor", async () => {
    conStrands("http://127.0.0.1:9/v1");
    const form = new FormData();
    form.append("cfdi", new File([mes(1).cfdiFiles[0].content], "a.xml"));
    form.append("banco", new File(["%PDF-1.4"], "b.pdf"));
    const res = await POST(new Request("http://localhost/api/reconcile", { method: "POST", body: form, headers: { "x-forwarded-for": nuevaIp() } }));
    expect(res.status).toBe(422);
    expect((await res.json()).error).toMatch(/no lee PDF/);
    expect(sdk.opciones).toEqual([]);
  });

  it("si el agente no se puede iniciar, los empates van a revisión y no se usa el clásico", async () => {
    const { createStrandsResolver } = await import("../ai/strands");
    vi.mocked(createStrandsResolver).mockImplementationOnce(() => {
      throw new Error("DETALLE-INTERNO");
    });
    const s = await servidor(acierta);
    conStrands(s.baseURL);
    const r = await reporte(pedirCarga(mes(2)));
    expect(s.peticiones).toHaveLength(0);
    expect(etapa(r)).toMatchObject({ status: "aviso", resolutor: { motor: { solicitado: "strands", disponible: "strands", efectivo: null, razon: "inicializacion" }, fallos: 2, consumo: "sin-llamadas", empates: { investigados: 0 } } });
    expect(r.review.map((x) => x.motivo)).toEqual(Array(2).fill("Empate entre candidatos; el resolutor IA falló (no se pudo iniciar el agente de Strands)"));
    expect(JSON.stringify(r)).not.toContain("DETALLE-INTERNO");
  });
});

describe("A5: memoria validada", () => {
  const alias = (tokens: string[], rfc: string) => ({ tokens, rfc, nombre: "CLIENTE", ejemplo: "SPEI", periodo: "2026-10", fecha: "2026-10-31" });
  /** Pregunta por la memoria del primer movimiento de cada empate y se abstiene. */
  const pregunta: Guion = (p) => (resultados(p).length ? { tools: [responder()] } : { tools: [consultar("consultarAliasConfirmado", { txnId: "M1" })] });
  const respuestas = (s: { peticiones: Peticion[] }) => s.peticiones.flatMap(resultados).map((r) => r.estado);

  /** TECNOLOGIAS AZTECA, que paga el empate del ejemplo de noviembre. */
  const deNov: MemoriaAlias = { version: 1, alias: [alias(["AZTECA", "TECNO"], "TAZ120430QR7")] };
  const deCarga: MemoriaAlias = { version: 1, alias: [alias(["LAURA"], CLIENTE.rfc)] };
  const conAlias = () => mes(1, { descripcion: (c) => `SPEI RECIBIDO LAURA ${c}` });

  it.each<[string, object, boolean]>([
    ["del contexto correcto", { contextoMemoria: contextoMuestra("nov"), memoria: deNov }, true],
    ["de otra demostración", { contextoMemoria: contextoMuestra("recurrente-1"), memoria: deNov }, false],
    ["inválida", { contextoMemoria: contextoMuestra("nov"), memoria: { ...deNov, version: 2 } }, false],
    ["ausente", {}, false],
  ])("demostración con memoria %s", async (_, campos, influye) => {
    const s = await servidor(pregunta);
    conStrands(s.baseURL);
    await reporte(pedirDemo({ ejemplo: "nov", ...campos }));
    expect(respuestas(s)).toEqual([influye ? "con-resultados" : "sin-resultados"]);
    expect((sdk.opciones[0] as OpcionesStrands).memoria).toEqual(influye ? deNov : undefined);
  });

  it.each<[string, Record<string, unknown>, boolean]>([
    ["del contexto correcto", { contextoMemoria: contextoCarga(USER_RFC), memoria: deCarga }, true],
    ["de otro RFC", { contextoMemoria: contextoCarga("AAA010101AA1"), memoria: deCarga }, false],
    ["inválida", { contextoMemoria: contextoCarga(USER_RFC), memoria: { version: 1, alias: [{ tokens: "LAURA" }] } }, false],
    ["ausente", {}, false],
  ])("carga con memoria %s", async (_, campos, influye) => {
    const s = await servidor(pregunta);
    conStrands(s.baseURL);
    const r = await reporte(pedirCarga(conAlias(), Object.fromEntries(Object.entries(campos).map(([k, v]) => [k, JSON.stringify(v)]))));
    expect(respuestas(s)).toEqual([influye ? "con-resultados" : "sin-resultados"]);
    expect((sdk.opciones[0] as OpcionesStrands).memoria).toEqual(influye ? deCarga : undefined);
    // El motor recibió la misma: informa de los alias que tiene.
    expect(r.trace.some((t) => t.step === "Usar memoria de alias")).toBe(influye);
  });
});

describe("A2 y A6: fallos parciales", () => {
  const escenarios: Record<"strands" | "clasico", { acierta: Guion; abstencion: Turno }> = {
    strands: { acierta, abstencion: { tools: [responder()] } },
    clasico: { acierta: aciertaClasico, abstencion: { json: { decisiones: [] } } },
  };

  for (const motor of ["strands", "clasico"] as const) {
    const configurar = (baseURL: string) => conStrands(baseURL, { MYTRO_RESOLVER: motor });

    it(`${motor}: el 503 de un empate no afecta al que se resolvió`, async () => {
      const s = await servidor((p, n) => (p.texto.includes("LICENCIAS") ? { estado: 503 } : escenarios[motor].acierta(p, n)));
      configurar(s.baseURL);
      const ds = mes(2);
      const r = await reporte(pedirCarga(ds));
      expect(r.matches.map((m) => [m.txnId, m.method]).sort()).toEqual([[ds.txnIdByKey.E2A, "llm"], [ds.txnIdByKey.E2B, "llm"]]);
      expect(r.review).toHaveLength(1);
      expect([...r.review[0].txnIds].sort()).toEqual([ds.txnIdByKey.E1A, ds.txnIdByKey.E1B]);
      expect(r.review[0].motivo).toMatch(/falló \(.*503\)\)$/);
      expect(etapa(r)).toMatchObject({ status: "aviso", consumoParcial: true, resolutor: { motor: { efectivo: motor }, fallos: 1, abstenciones: 0, consumo: "parcial", propuestas: { emitidas: 2, aceptadas: 2, rechazadas: 0 }, grupos: [{ estado: "proveedor" }, { estado: "completada" }] } });
      expect(r.trace.at(-1)).toMatchObject({ agent: "Auditor" });
      comprobarCuentas(r);
      // El agente hace streaming y el clásico no: nadie recurrió al otro.
      expect(s.peticiones.every((p) => !!p.body.stream === (motor === "strands"))).toBe(true);
    });

    it(`${motor}: un 503 junto a una abstención`, async () => {
      const s = await servidor((p) => (p.texto.includes("LICENCIAS") ? { estado: 503 } : { ...escenarios[motor].abstencion, uso: [123, 19] }));
      configurar(s.baseURL);
      const r = await reporte(pedirCarga(mes(2)));
      expect(etapa(r)).toMatchObject({ status: "aviso", llm: { inputTokens: 123, outputTokens: 19 }, resolutor: { fallos: 1, abstenciones: 1, propuestas: { emitidas: 0, rechazadas: 0 }, grupos: [{ estado: "proveedor" }, { estado: "abstencion" }] } });
      expect(etapa(r).ms).toBeGreaterThan(0);
      expect(r.review.map((x) => x.motivo)).toEqual([expect.stringMatching(/503/), "Empate entre candidatos; la IA respondió sin proponer ninguna factura"]);
      comprobarCuentas(r);
    });

    it(`${motor}: una abstención sin fallos es una ejecución correcta`, async () => {
      const s = await servidor(() => escenarios[motor].abstencion);
      configurar(s.baseURL);
      expect(etapa(await reporte(pedirCarga(mes(1))))).toMatchObject({ status: "ok", detail: expect.stringMatching(/1 abstención/), resolutor: { consumo: "completo" } });
    });
  }

  it("clásico: distingue lo que filtra por confianza inválida y conserva su respaldo", async () => {
    const s = await servidor((p) => ({ json: { decisiones: pedidoClasico(p).movimientos.map((m, i) => ({ txnId: m.txnId, eventId: pedidoClasico(p).facturas[i].eventId, confianza: 1.5, razon: "x" })) } }));
    conStrands(s.baseURL, { MYTRO_RESOLVER: "" });
    const r = await reporte(pedirCarga(mes(1)));
    expect(etapa(r).resolutor).toMatchObject({ abstenciones: 0, propuestas: { emitidas: 2, descartadas: 2, entregadas: 0 }, grupos: [{ propuestas: { descartadas: { confianzaInvalida: 2 } } }] });
    expect(r.review[0].motivo).toBe("Empate entre candidatos; la IA no alcanzó la confianza mínima");
    comprobarCuentas(r);

    const respaldo: LlmProvider = { name: "gemini", model: "principal", generate: async (q) => ({ data: q.schema.parse({ decisiones: [] }), usage: { model: "respaldo", inputTokens: 5, outputTokens: 1, fallback: true } }) };
    expect(etapa(await correr(mes(1), deResolutor(createResolver(respaldo))))).toMatchObject({ status: "aviso", consumoParcial: true, resolutor: { modelo: "respaldo", fallos: 0, grupos: [{ respaldo: true, consumo: "parcial" }] } });
  });
});

describe("A7: contabilidad y consumo", () => {
  const contrastar = (txnId: string, eventId: string) => consultar("contrastarPar", { txnId, eventId });
  const TODOS = ["M1", "M2"].flatMap((m) => ["F1", "F2"].map((f) => contrastar(m, f)));
  /** Primero contrasta todo; luego responde. */
  const tras = (final: Turno, uso?: Turno["uso"]): Guion => (p) => (resultados(p).length ? final : { tools: TODOS, uso });

  it.each<[string, Guion, Partial<InvestigacionGrupo>, object]>([
    ["respuesta válida", acierta, { estado: "completada", consumo: "completo", tokens: { entrada: 200, salida: 20 } }, { emitidas: 2, aceptadas: 2 }],
    ["par inexistente", () => ({ tools: [responder(propuesta("M1", "F9"))] }), { estado: "completada" }, { emitidas: 1, descartadas: 1, entregadas: 0 }],
    ["confianza insuficiente", tras({ tools: [responder(propuesta("M1", "F1", 0.2))] }), { estado: "completada" }, { emitidas: 1, entregadas: 1, rechazadas: 1 }],
    ["sin evidencia", tras({ tools: [responder(...["F1", "F2"].flatMap((f) => [propuesta("M1", f, 0.9), propuesta("M2", f, 0.9)]))] }), { estado: "completada" }, { emitidas: 4, entregadas: 4, aceptadas: 2, rechazadas: 2 }],
    ["abstención", () => ({ tools: [responder()] }), { estado: "abstencion" }, { emitidas: 0, entregadas: 0 }],
    ["error anterior al consumo", () => ({ estado: 503 }), { estado: "proveedor", consumo: "desconocido", llamadas: 1 }, { emitidas: 0 }],
    ["error posterior al consumo", tras({ estado: 503 }, [70, 7]), { estado: "proveedor", consumo: "parcial", tokens: { entrada: 70, salida: 7 }, llamadas: 2 }, { emitidas: 0 }],
    ["consumo desconocido", () => ({ tools: [responder()], uso: null }), { estado: "abstencion", consumo: "desconocido" }, { emitidas: 0 }],
    ["cero tokens informados", () => ({ tools: [responder()], uso: [0, 0] }), { estado: "abstencion", consumo: "completo", tokens: { entrada: 0, salida: 0 } }, {}],
    ["límite de llamadas", () => ({ tools: [contrastar("M1", "F1")] }), { estado: "limite-llamadas", llamadas: 3 }, { emitidas: 0 }],
    ["límite de herramientas", () => ({ tools: [...TODOS, ...TODOS] }), { estado: "limite-herramientas", herramientas: { buscarFacturas: 0, contrastarPar: 6, consultarAliasConfirmado: 0 } }, { emitidas: 0 }],
    ["esquema", () => ({ tools: [responder({ txnId: "M1" })] }), { estado: "esquema" }, { emitidas: 0 }],
  ])("%s", async (_, guion, grupo, propuestas) => {
    const s = await servidor(guion);
    const r = await correr(mes(1), deResolutor(await agente({ baseURL: s.baseURL })));
    const { resolutor, llm, status } = etapa(r);
    expect(resolutor).toMatchObject({ propuestas, grupos: [grupo] });
    comprobarCuentas(r);
    const { tokens, consumo, estado } = resolutor!.grupos[0];
    expect(llm && [llm.inputTokens, llm.outputTokens]).toEqual(tokens && [tokens.entrada, tokens.salida]);
    expect(resolutor!.consumo).toBe(consumo);
    expect(status).toBe(["completada", "abstencion"].includes(estado) ? "ok" : "aviso");
  });

  it("cada rechazo del verificador conserva su motivo", async () => {
    const ds = mes(1);
    const motivos = async (elegir: (ids: string[], evs: string[]) => [string, string, number][]) => {
      const r = await correr(ds, { resolver: async (g) => elegir(g.txns.map((t) => t.id), g.events.map((e) => e.id)).map(([txnId, eventId, confidence]) => ({ txnId, eventId, confidence, razon: "" })) });
      return etapa(r).resolutor!.grupos[0].propuestas!.rechazadas;
    };
    expect(await motivos(([t], [a]) => [[t, a, 0.5]])).toEqual({ confianza: 1 });
    expect(await motivos(([t]) => [[t, "ajeno", 0.9]])).toEqual({ "par-ajeno": 1 });
    expect(await motivos(([t, u], [a, b]) => [[t, a, 0.9], [t, b, 0.9], [u, a, 0.9], [u, b, 0.9], [t, a, 0.8], [t, b, 0.8]])).toMatchObject({ "no-disponible": 1, "sin-evidencia": 3 });

    const ajeno = mes(1, { descripcion: (c) => `SPEI RECIBIDO ${c === "LICENCIAS" ? "FACT Z977" : c}` });
    const contra = await correr(ajeno, { resolver: async (g) => g.pairs.map(({ txnId, eventId }) => ({ txnId, eventId, confidence: 0.9, razon: "" })) });
    expect(etapa(contra).resolutor!.grupos[0].propuestas!.rechazadas.contradiccion).toBeGreaterThan(0);
  });

  it("extractor y resolutor conservan consumos separados", async () => {
    const s = await servidor(() => ({ tools: [responder()], uso: [40, 4] }));
    const nov = buildSampleDataset();
    const base = await runPipeline(nov.cfdiFiles, { ...nov.bankCsv, kind: "csv" });
    const r = await runPipeline(nov.cfdiFiles, { name: "x.txt", content: "", kind: "text" }, { extractor: async () => ({ txns: base.txns, intentos: 1, llm: { model: "extractor", inputTokens: 900, outputTokens: 90 } }), ...deResolutor(await agente({ baseURL: s.baseURL })) });
    expect(r.trace.flatMap((t) => (t.llm ? [[t.agent, t.llm.inputTokens]] : []))).toEqual([["Extractor bancario", 900], ["Resolutor IA", 40]]);
  });
});

describe("A8: concurrencia y tiempo", () => {
  /** Retiene las peticiones y las suelta por tandas, la última primero. */
  function compuerta(tandas: number[], alCompletar: (tanda: number) => void) {
    const espera: (() => void)[] = [];
    let tanda = 0;
    return () =>
      new Promise<void>((resolve) => {
        espera.push(resolve);
        if (espera.length < tandas[tanda]) return;
        alCompletar(tanda++);
        for (const soltar of espera.splice(0).reverse()) soltar();
      });
  }

  it("seis empates y dos reservados: máximo cuatro a la vez, orden estable y tiempo transcurrido", async () => {
    let ahora = 0;
    let activas = 0;
    let maximo = 0;
    const pasar = compuerta([4, 2], (tanda) => (ahora += tanda ? 500 : 1000));
    const s = await servidor(async (p) => {
      maximo = Math.max(maximo, ++activas);
      const i = SERVICIOS.findIndex(([c]) => p.texto.includes(c));
      await pasar();
      activas--;
      return { tools: [responder()], uso: [100 + i, i] };
    });
    const reloj = () => ahora;
    const ds = mes(6, { reservados: 2 });
    const r = await correr(ds, { ...deResolutor(await agente({ baseURL: s.baseURL, reloj })), reloj });
    expect(maximo).toBe(4);
    const { resolutor, ms, llm } = etapa(r);
    const esperado = ["R1", "E1", "R2", "E2", "E3", "E4", "E5", "E6"];
    expect(resolutor!.grupos.map((g) => g.grupo)).toEqual(esperado.map((_, i) => `E${i + 1}`));
    expect(resolutor!.grupos.map((g) => [...g.txnIds].sort())).toEqual(esperado.map((k) => (k[0] === "R" ? [ds.txnIdByKey[k]] : [ds.txnIdByKey[`${k}A`], ds.txnIdByKey[`${k}B`]])));
    // El consumo identifica a cada empate: las estadísticas no se cruzaron.
    expect(resolutor!.grupos.map((g) => g.tokens?.salida)).toEqual([undefined, 0, undefined, 1, 2, 3, 4, 5]);
    expect(resolutor!.grupos.map((g) => g.duracionMs)).toEqual([undefined, 1000, undefined, 1000, 1000, 1000, 500, 500]);
    expect(ms).toBe(1500);
    expect(r.trace.reduce((t, e) => t + e.ms, 0)).toBe(1500);
    expect(r.trace.find((t) => t.step.startsWith("Emparejar"))!.ms).toBe(0);
    expect(llm).toMatchObject({ inputTokens: 615, outputTokens: 15 });
    expect(resolutor!.empates).toEqual({ investigables: 6, investigados: 6, soloPersona: 2 });
  });

  it("mide igual al resolutor clásico", async () => {
    let ahora = 0;
    const provider: LlmProvider = { name: "gemini", model: "m", generate: async (q) => (await Promise.resolve(), (ahora = 700), { data: q.schema.parse({ decisiones: [] }), usage: { model: "m", inputTokens: 1, outputTokens: 1 } }) };
    const r = await correr(mes(3), { ...deResolutor(createResolver(provider)), reloj: () => ahora });
    expect(etapa(r).ms).toBe(700);
    expect(r.trace.reduce((t, e) => t + e.ms, 0)).toBe(700);
  });

  it.each(["strands", "clasico"] as const)("%s: cuando el plazo ya no alcanza no hay más llamadas", async (motor) => {
    let queda = 60_000;
    const pasar = compuerta([4], () => (queda = 1_000));
    const s = await servidor(async () => (await pasar(), motor === "strands" ? { tools: [responder()] } : { json: { decisiones: [] } }));
    const deadline: Deadline = { remaining: () => queda, signal: new AbortController().signal };
    env({ MYTRO_FALLBACK_BASE_URL: s.baseURL });
    const r = await correr(mes(6), deResolutor(motor === "strands" ? await agente({ baseURL: s.baseURL, deadline }) : createResolver(getProvider()!, deadline)));
    expect(s.peticiones).toHaveLength(4);
    expect(etapa(r)).toMatchObject({ status: "aviso", resolutor: { empates: { investigables: 6, investigados: 4 }, abstenciones: 4, fallos: 2, consumo: "completo" } });
    expect(etapa(r).resolutor!.grupos.slice(4)).toMatchObject(Array(2).fill({ estado: "plazo", llamadas: 0, consumo: "sin-llamadas" }));
  });

  it("al cancelar se cortan las cuatro en curso y no empiezan otras", async () => {
    const corte = new AbortController();
    const s = await servidor(async (_, n) => {
      if (n === 4) setTimeout(() => corte.abort(), 10);
      return new Promise(() => {});
    });
    const r = await correr(mes(6), deResolutor(await agente({ baseURL: s.baseURL, deadline: { remaining: () => 60_000, signal: corte.signal } })));
    expect(s.peticiones).toHaveLength(4);
    expect(etapa(r).resolutor!.grupos.map((g) => g.estado)).toEqual(Array(6).fill("cancelacion"));
    expect(r.review).toHaveLength(6);
  });

  it("la petición crea un solo plazo de 105 s y una sola factoría, que lo comparte", async () => {
    const s = await servidor(acierta);
    conStrands(s.baseURL);
    await reporte(pedirCarga(mes(5)));
    expect(vi.mocked(createDeadline).mock.calls).toEqual([[105_000]]);
    expect(sdk.opciones).toHaveLength(1);
    expect((sdk.opciones[0] as OpcionesStrands).deadline).toBe(vi.mocked(createDeadline).mock.results[0].value);
  });
});

describe("A9: aislamiento entre reportes", () => {
  it("dos peticiones simultáneas no comparten factoría, memoria, idioma ni contadores", async () => {
    let soltar!: () => void;
    const ambas = new Promise<void>((r) => (soltar = r));
    const vistas = new Set<string>();
    const s = await servidor(async (p) => {
      const ingles = p.texto.includes("You investigate");
      vistas.add(ingles ? "en" : "es");
      if (vistas.size === 2) soltar();
      await ambas;
      return resultados(p).length ? { tools: [responder()], uso: ingles ? [1000, 100] : [1, 2] } : { tools: [consultar("consultarAliasConfirmado", { txnId: "M1" })], uso: ingles ? [1000, 100] : [1, 2] };
    });
    conStrands(s.baseURL);
    const memoria = (token: string): MemoriaAlias => ({ version: 1, alias: [{ tokens: [token], rfc: CLIENTE.rfc, nombre: "C", ejemplo: "SPEI", periodo: "2026-10", fecha: "2026-10-31" }] });
    const campos = (token: string, idioma: Lang) => ({ idioma, memoria: JSON.stringify(memoria(token)), contextoMemoria: JSON.stringify(contextoCarga(USER_RFC)) });
    const [es, en] = await Promise.all([
      reporte(pedirCarga(mes(1, { descripcion: (c) => `SPEI RECIBIDO LAURA ${c}` }), campos("LAURA", "es"))),
      reporte(pedirCarga(mes(2, { descripcion: (c) => `SPEI RECIBIDO MARIO ${c}` }), campos("MARIO", "en"))),
    ]);
    expect(sdk.opciones).toHaveLength(2);
    const opciones = sdk.opciones as OpcionesStrands[];
    expect(new Set(opciones.map((o) => JSON.stringify([o.idioma, o.memoria])))).toEqual(new Set([JSON.stringify(["es", memoria("LAURA")]), JSON.stringify(["en", memoria("MARIO")])]));
    expect(opciones[0].deadline).not.toBe(opciones[1].deadline);
    expect(etapa(es)).toMatchObject({ llm: { inputTokens: 2, outputTokens: 4 }, resolutor: { llamadas: 2, herramientas: { consultarAliasConfirmado: 1 } } });
    expect(etapa(en)).toMatchObject({ llm: { inputTokens: 4000, outputTokens: 400 }, resolutor: { llamadas: 4, herramientas: { consultarAliasConfirmado: 2 } } });
    // Cada agente vio solo los datos de su reporte y su memoria.
    for (const p of s.peticiones) expect(p.texto.includes("LAURA") && p.texto.includes("MARIO")).toBe(false);
    expect(s.peticiones.flatMap(resultados).every((r) => r.estado === "con-resultados")).toBe(true);
  });
});

describe("A10: privacidad", () => {
  const SECRETOS = ["DESCRIPCIONPRIVADA", "CONCEPTOPRIVADO", CLIENTE.rfc, "CLAVE-PRIVADA", "ruta-privada", "RESPUESTA-PRIVADA", "ALIASPRIVADO", "NOMBREPRIVADO", "Bearer", "http://"];
  /** Lo que esta integración agrega a la respuesta: etapa de desempate, avisos y motivos de la cola. */
  const nuevo = (r: ReconciliationResult) => JSON.stringify([etapa(r), r.trace.filter((t) => t.agent === "Orquestador"), r.review.map((x) => x.motivo)]);
  const sinSecretos = (texto: string, uuids: string[]) => {
    for (const secreto of [...SECRETOS, ...uuids, ...uuids.map((u) => u.slice(0, 8))]) expect(texto.toLowerCase()).not.toContain(secreto.toLowerCase());
  };
  const cuerpo = JSON.stringify({ error: { message: "RESPUESTA-PRIVADA DESCRIPCIONPRIVADA CLAVE-PRIVADA" } });
  const memoria: MemoriaAlias = { version: 1, alias: [{ tokens: ["ALIASPRIVADO"], rfc: CLIENTE.rfc, nombre: "NOMBREPRIVADO", ejemplo: "SPEI", periodo: "2026-10", fecha: "2026-10-31" }] };
  const datos = () => mes(2, { clave: "CONCEPTOPRIVADO", descripcion: (c) => `SPEI RECIBIDO ALIASPRIVADO DESCRIPCIONPRIVADA ${c}` });
  const campos = { memoria: JSON.stringify(memoria), contextoMemoria: JSON.stringify(contextoCarga(USER_RFC)) };

  it.each([
    ["strands", 400], ["strands", 401], ["strands", 503], ["clasico", 400], ["clasico", 401], ["clasico", 413],
  ])("%s: un %i y una propuesta descartada no filtran datos", async (motor, estado) => {
    const s = await servidor((p) => {
      if (p.texto.includes("LICENCIAS")) return { estado, cuerpo };
      return p.body.stream ? { tools: [consultar("contrastarPar", { txnId: "DESCRIPCIONPRIVADA", eventId: "F1" }), responder(propuesta("M1", "F1"), propuesta(CLIENTE.rfc, "F1"))] } : { json: { decisiones: [{ txnId: CLIENTE.rfc, eventId: "CONCEPTOPRIVADO", confianza: 0.9, razon: "DESCRIPCIONPRIVADA" }] } };
    });
    for (const idioma of ["es", "en"]) {
      conStrands(`${s.baseURL}/ruta-privada`, { MYTRO_RESOLVER: motor, MYTRO_FALLBACK_API_KEY: "CLAVE-PRIVADA" });
      const r = await reporte(pedirCarga(datos(), { ...campos, idioma }));
      expect(etapa(r).resolutor).toMatchObject({ fallos: 1, motor: { efectivo: motor } });
      sinSecretos(nuevo(r), r.cfdis.map((c) => c.uuid));
      sinSecretos(JSON.stringify(await (await GET()).json()), []);
    }
    sinSecretos(JSON.stringify(vi.mocked(console.warn).mock.calls), []);
  });

  it("clásico: ni la conexión fallida, ni una respuesta que no es JSON, ni una excepción ajena se copian", async () => {
    const respuestas: [string, () => Promise<Response>][] = [
      ["conexión", async () => Promise.reject(new TypeError("fetch failed http://ruta-privada CLAVE-PRIVADA"))],
      ["no es JSON", async () => new Response("<html>RESPUESTA-PRIVADA")],
    ];
    for (const [, respuesta] of respuestas) {
      conStrands("http://localhost:7/ruta-privada", { MYTRO_RESOLVER: "" });
      vi.stubGlobal("fetch", respuesta);
      const r = await reporte(pedirCarga(datos()));
      vi.unstubAllGlobals();
      expect(etapa(r).resolutor!.fallos).toBe(2);
      sinSecretos(nuevo(r), r.cfdis.map((c) => c.uuid));
    }
    const ajena: LlmProvider = { name: "gemini", model: "m", generate: async () => Promise.reject(new Error("RESPUESTA-PRIVADA")) };
    const error = await createResolver(ajena).resolver({ txns: [], events: [], pairs: [] }).catch((e) => e);
    expect(error).toBeInstanceOf(LlmError);
    expect(error).toMatchObject({ message: "falló el proveedor de IA", motivo: "proveedor" });
  });
});

describe("A3 y A11: textos de la interfaz", () => {
  const t = (lang: Lang): Translate => (key, vars) => translate(lang, key, vars);
  const lineas = (r: ReconciliationResult, lang: Lang) => resumirResolutor(etapa(r).resolutor!, etapa(r).llm, t(lang));
  const grupos = (r: ReconciliationResult, lang: Lang) => describirGrupos(etapa(r).resolutor!, t(lang));

  it("resolución correcta, propuesta descartada, abstención y fallo parcial", async () => {
    const s = await servidor((p, n) => {
      if (p.texto.includes("LICENCIAS")) return { estado: 503 };
      if (p.texto.includes("HOSPEDAJE")) return { tools: [responder()] };
      if (p.texto.includes("AUDITORIA")) return { tools: [responder(propuesta("M1", "F1", 0.99))] };
      return acierta(p, n);
    });
    conStrands(s.baseURL);
    const r = await reporte(pedirCarga(mes(4)));
    expect(lineas(r, "es")).toEqual([
      "Motor: Agente de Strands · modelo-simulado · Empates investigados: 4 de 4",
      "Propuestas: 2 aceptadas, 0 rechazadas, 1 descartadas · Abstenciones: 1 · Fallos: 1",
      "Llamadas al modelo: 5 · Consultas a herramientas: contrastarPar 4 · Tokens conocidos: 440 (consumo parcial)",
    ]);
    expect(lineas(r, "en")).toEqual([
      "Engine: Strands agent · modelo-simulado · Ties investigated: 4 of 4",
      "Proposals: 2 accepted, 0 rejected, 1 discarded · Abstentions: 1 · Failures: 1",
      "Model calls: 5 · Tool calls: contrastarPar 4 · Known tokens: 440 (partial usage)",
    ]);
    expect(grupos(r, "es").map((g) => g.estado)).toEqual(["Falló el proveedor de IA", "Abstención voluntaria: respondió sin proponer", "Investigación completada", "Investigación completada"]);
    expect(grupos(r, "en").map((g) => g.estado)).toEqual(["AI provider failure", "Voluntary abstention: it answered without proposing", "Investigation completed", "Investigation completed"]);
    expect(grupos(r, "es")[2].detalles).toContain("descartadas por no contrastarse con los datos: 1");
    expect(translateTraceDetail(etapa(r).detail, "en")).toBe(
      "2 decision(s) accepted with confidence ≥ 75% and evidence in the data, 0 rejected; 1 proposal(s) discarded before reaching the verifier; 1 abstention(s): the AI answered without proposing; 1 tie(s) not finished because of a failure",
    );
    for (const { motivo } of r.review) expect(translateMotivo(motivo, "en")).toMatch(/^Tie between candidates; (the AI resolver failed|the AI answered|an AI proposal)/);
  });

  it("configuración incompatible: la causa aparece en los dos idiomas", async () => {
    env({ MYTRO_RESOLVER: "strands", GEMINI_API_KEY: "sintetica" });
    const r = await reporte(pedirDemo({ idioma: "es" }));
    expect(lineas(r, "es")[0]).toBe("No se ejecutó ningún motor (solicitado: Agente de Strands): el proveedor activo no es compatible · Empates investigados: 0 de 1");
    expect(lineas(r, "en")[0]).toBe("No engine ran (requested: Strands agent): the active provider is not compatible · Ties investigated: 0 of 1");
    expect(translateTraceDetail(etapa(r).detail, "en")).toBe("The Strands agent did not run because the active AI provider is not compatible: ties were sent to human review");
    expect(nota(r)!.detail).toMatch(/el proveedor de IA activo no es compatible con él/);
    // La nota llega en el idioma pedido y, si después cambia, coincide con su traducción.
    const en = nota(await reporte(pedirDemo({ idioma: "en" })))!;
    expect([translateStep(nota(r)!.step, "en"), translateTraceDetail(nota(r)!.detail, "en")]).toEqual([en.step, en.detail]);
  });

  it("IA desactivada y sin empates no afirman una investigación", async () => {
    env({ MYTRO_DISABLE_LLM: "1" });
    const r = await reporte(pedirDemo({}));
    expect(lineas(r, "es")).toEqual(["No se ejecutó ningún motor (solicitado: Resolutor clásico): la IA está desactivada en el servidor · Empates investigados: 0 de 1"]);
    expect(translateTraceDetail(etapa(r).detail, "en")).toBe("AI is turned off on the server: ties were sent to human review");
    const vacio = await correr(mes(0, { reservados: 1 }), { motor: { solicitado: "strands", disponible: "strands" } });
    expect(translateTraceDetail(etapa(vacio).detail, "en")).toBe("There were no ties to investigate; 1 can only be decided by a person");
  });

  it("sin indicar el motor, no se atribuye ninguno", async () => {
    const r = await correr(mes(1), { resolver: async () => [] });
    expect(etapa(r).resolutor!.motor).toBeUndefined();
    expect(lineas(r, "es")).toEqual(["Empates investigados: 1 de 1", "Propuestas: 0 aceptadas, 0 rechazadas, 0 descartadas · Abstenciones: 1 · Fallos: 0"]);
    expect((await reconcile([], [])).investigaciones).toEqual([]);
  });
});
