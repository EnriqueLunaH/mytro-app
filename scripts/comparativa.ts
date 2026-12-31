// Mide cuatro modos de conciliación sobre las mismas entradas:
//
//   reglas    sin modelo; los empates van a revisión
//   llm-solo  un solo prompt con los XML y los movimientos, sin reglas ni verificador
//   ia-csv    reglas + resolutor clásico
//   strands   reglas + agente de Strands con herramientas de evidencia
//
// Los sistemas solo reciben `caso.entrada`; la respuesta correcta se usa después, al puntuar. Este módulo no lee
// variables de entorno, no carga claves ni escribe archivos: la consola está en eval-comparativa.ts.

import { createCompatProvider, type CompatOptions } from "../src/lib/ai/compat";
import { MAX_TOKENS_CLASICO, MAX_TOKENS_SALIDA, topeCompat, topeEfectivo, topeStrands } from "../src/lib/ai/limites";
import type { TransporteStrands } from "../src/lib/ai/strands";
import type { Usage } from "../src/lib/ai/types";
import { parseBankCsv } from "../src/lib/bank-csv";
import { reconcileWithLlmOnly } from "../src/lib/baseline";
import { createDeadline, type Deadline } from "../src/lib/deadline";
import { evaluate, scorePrediction, VERSION_EVALUADOR, type EvalReportActual, type Prediction } from "../src/lib/evaluate";
import { createResolver } from "../src/lib/llm";
import { runPipeline } from "../src/lib/pipeline";
import type { AmbiguousGroup, Resolver } from "../src/lib/reconcile";
import { esFallo, falloDe } from "../src/lib/traza-resolutor";
import type { EstadoConsumo, MotivoFallo, RazonSinMotor, ReconciliationResult, TrazaResolutor } from "../src/lib/types";
import { memoriaNueva, planificarCasos, sha256, type Caso, type DescripcionCaso, type Entrada } from "./casos-comparativa";
import { cost } from "./eval-common";

/** Versión del formato de la colección. La de la puntuación es `versionEvaluador`. */
export const VERSION_COMPARATIVA = 1;
export const MODOS = ["reglas", "llm-solo", "ia-csv", "strands"] as const;
export type Modo = (typeof MODOS)[number];
export const MODOS_IA = ["llm-solo", "ia-csv", "strands"] as const;

export const PLAZO_MS = 105_000;
const IDIOMA = "es";
/** Lo que se pide, igual que en eval-dificil: en los meses grandes no debe ser lo que haga fallar al modelo solo. El adaptador lo recorta. */
const MAX_TOKENS_SOLO = 60_000;

type Fetch = NonNullable<CompatOptions["fetch"]>;

/** Modelo y destino que comparten los tres modos con IA. No admite respaldo. */
export interface Conexion {
  modelo: string;
  transporte: TransporteStrands;
}

export const MOTIVOS_OMISION = ["sin-autorizacion", "ia-desactivada", "sin-proveedor", "proveedor-incompatible", "destino-no-explicito", "destino-invalido"] as const satisfies readonly ("sin-autorizacion" | RazonSinMotor)[];
export type MotivoOmision = (typeof MOTIVOS_OMISION)[number];

/**
 * `completa`: terminó, aunque el modelo se haya abstenido (ver `resolutor.abstenciones`). `sin-consulta`: híbrido sin
 * empates que investigar. `degradada`: hay resultado, pero algún empate llegó a la cola por un fallo o por el plazo.
 * `error`: no hay resultado que puntuar. `omitida`: no se intentó.
 */
export type EstadoCorrida = "completa" | "sin-consulta" | "degradada" | "error" | "omitida";

/** Los valores desconocidos o que no aplican son `null`; cero es un dato. */
export interface Registro extends DescripcionCaso {
  huella: string;
  modo: Modo;
  versionEvaluador: typeof VERSION_EVALUADOR;
  /** El solicitado. `null` en reglas y si no se llegó a elegir. */
  modelo: string | null;
  fecha: string;
  estado: EstadoCorrida;
  /** Ausencia de problemas: `null`. Con varios fallos es el del primer empate; todos están en `fallos`. */
  motivo: MotivoOmision | MotivoFallo | "sin-empates" | null;
  /** Empates por motivo de fallo. */
  fallos: Partial<Record<MotivoFallo, number>>;
  reporte: EvalReportActual | null;
  /** Incluye las esperas. */
  duracionMs: number | null;
  /** Tiempo entre una respuesta 429 o 5xx y su reintento. */
  esperaMs: number | null;
  /** Peticiones HTTP por estado, con los reintentos. `sin-respuesta`: se cortó o no hubo conexión. */
  peticiones: {
    total: number;
    porEstado: Record<string, number>;
    /** Topes de salida distintos que se enviaron. Ausente en colecciones que no lo anotaban. */
    topesSalida?: number[];
  } | null;
  /** Con `parcial`, `tokens` es solo lo informado. */
  consumo: EstadoConsumo | null;
  tokens: { entrada: number; salida: number } | null;
  /** Con precios de lista. `null` si no hay tarifa o el consumo no es completo. */
  costoUsd: number | null;
  /** Consultas por herramienta. Vacío en los modos que no las tienen. */
  herramientas: Record<string, number> | null;
  /** Etapa de desempate tal como la dio el motor. Sus conteos de propuestas son por empate, no por movimiento. */
  resolutor: TrazaResolutor | null;
  /** Huella de los empates que recibió el resolutor antes de intervenir. Solo híbridos. */
  candidatos: string | null;
  /** Posición en que se ejecutó dentro del caso, desde 1. */
  turno: number | null;
}

export interface Comparativa {
  version: typeof VERSION_COMPARATIVA;
  versionEvaluador: typeof VERSION_EVALUADOR;
  fecha: string;
  /** `simulada`: respondió un doble. Solo `real` se puede publicar. `local`: no se consultó a ningún modelo. */
  origen: "real" | "simulada" | "local";
  planeados: { casos: number; registros: number };
  configuracion: Configuracion;
  casos: (DescripcionCaso & { huella: string; cfdi: number; movimientos: number; conciliacionesEsperadas: number; hallazgosEsperados: number })[];
  runs: Registro[];
}

// ---------------------------------------------------------------------------
// Configuración que queda registrada
// ---------------------------------------------------------------------------

/** Lo que no se puede igualar sin cambiar los adaptadores de producción. */
const DIFERENCIAS = {
  "llm-solo": { formato: "JSON", llamadas: "1", temperatura: "0 si el modelo la admite", reintentos: "uno ante 429 o 5xx", memoria: "no recibe" },
  "ia-csv": { formato: "JSON", llamadas: "1 por empate", temperatura: "0 si el modelo la admite", reintentos: "uno ante 429 o 5xx", memoria: "vacía" },
  strands: { formato: "herramientas y streaming", llamadas: "hasta 3 por empate", temperatura: "la del servicio", reintentos: "ninguno", memoria: "vacía" },
};

/** Tokens de salida por llamada. Los consumidos de verdad están en cada registro (`tokens`). */
export interface Limite {
  /** Lo que pide el modo. */
  solicitado: number;
  /** Tope del adaptador: el del servicio, si se configuró, o el suyo. */
  adaptador: number;
  /** Lo que se envía al proveedor. */
  efectivo: number;
}

/** Con las mismas constantes y funciones que aplican los adaptadores. */
export function limitesDeSalida(configurado?: number): Record<(typeof MODOS_IA)[number], Limite> {
  const limite = (solicitado: number, adaptador: number): Limite => ({ solicitado, adaptador, efectivo: topeEfectivo(solicitado, adaptador) });
  return {
    "llm-solo": limite(MAX_TOKENS_SOLO, topeCompat(configurado)),
    "ia-csv": limite(MAX_TOKENS_CLASICO, topeCompat(configurado)),
    strands: limite(MAX_TOKENS_SALIDA, topeStrands(configurado)),
  };
}

export interface Configuracion {
  proveedor: "compat" | null;
  modelo: string | null;
  /** Tipo de servicio, sin host: puede llevar el nombre de un recurso privado. */
  destino: string | null;
  perfil: string | null;
  /** Tope del servicio que se configuró para los tres modos. `null` si no se configuró. */
  maxTokensServicio: number | null;
  limites: ReturnType<typeof limitesDeSalida>;
  idioma: typeof IDIOMA;
  plazoMs: number;
  respaldo: false;
  diferencias: typeof DIFERENCIAS;
}

export const describirConexion = (conexion: Conexion | null, destino: string | null): Configuracion => ({
  proveedor: conexion ? "compat" : null,
  modelo: conexion?.modelo ?? null,
  destino: conexion ? destino : null,
  perfil: conexion?.transporte.perfil ?? null,
  maxTokensServicio: conexion?.transporte.maxOutputTokens ?? null,
  limites: limitesDeSalida(conexion?.transporte.maxOutputTokens),
  idioma: IDIOMA,
  plazoMs: PLAZO_MS,
  respaldo: false,
  diferencias: DIFERENCIAS,
});

// ---------------------------------------------------------------------------
// Observación
// ---------------------------------------------------------------------------

/** El tope que lleva una petición, con el nombre que use cada modelo. */
function topeEnviado(cuerpo: string): number | null {
  const { max_tokens, max_completion_tokens } = JSON.parse(cuerpo) as { max_tokens?: number; max_completion_tokens?: number };
  return max_completion_tokens ?? max_tokens ?? null;
}

/** Anota las peticiones de una ejecución sin cambiarlas. Un reintento repite el cuerpo de una que falló. */
function observar(enviar: Fetch, reloj: () => number) {
  const porEstado: Record<string, number> = {};
  const rechazadas = new Map<string, number>();
  const esperas: [number, number][] = [];
  const topes = new Set<number>();
  let total = 0;
  const fetch: Fetch = async (url, init) => {
    const cuerpo = String(init?.body);
    const previa = rechazadas.get(cuerpo);
    if (previa !== undefined) esperas.push([previa, reloj()]);
    rechazadas.delete(cuerpo);
    total++;
    const tope = topeEnviado(cuerpo);
    if (tope !== null) topes.add(tope);
    let estado = "sin-respuesta";
    try {
      const res = await enviar(url, init);
      estado = String(res.status);
      if (res.status === 429 || res.status >= 500) rechazadas.set(cuerpo, reloj());
      return res;
    } finally {
      porEstado[estado] = (porEstado[estado] ?? 0) + 1;
    }
  };
  /** Las esperas de empates simultáneos no se suman dos veces. */
  const esperaMs = () => {
    let suma = 0;
    let hasta = -Infinity;
    for (const [a, b] of [...esperas].sort((x, y) => x[0] - y[0])) {
      suma += Math.max(0, b - Math.max(a, hasta));
      hasta = Math.max(hasta, b);
    }
    return Math.round(suma);
  };
  return { fetch, peticiones: () => ({ total, porEstado: { ...porEstado }, topesSalida: [...topes].sort((a, b) => a - b) }), esperaMs };
}

const porId = <T extends { id: string }>(xs: T[]) => [...xs].sort((a, b) => (a.id < b.id ? -1 : 1));

/** Deja constancia de lo que recibe el resolutor, antes de que responda. */
function anotarCandidatos(resolver: Resolver): { resolver: Resolver; huella: () => string } {
  const recibidos: string[] = [];
  const anotar = ({ txns, events, pairs }: AmbiguousGroup) =>
    recibidos.push(sha256([porId(txns), porId(events), pairs.map((p) => sha256(p)).sort()]));
  return { resolver: (g, facturas) => (anotar(g), resolver(g, facturas)), huella: () => sha256([...recibidos].sort()) };
}

// ---------------------------------------------------------------------------
// Una ejecución
// ---------------------------------------------------------------------------

export interface Opciones {
  /** Uno por ejecución. */
  plazo?: () => Deadline;
  reloj?: () => number;
}

export type Salida = {
  /** Lo que dijo el sistema, sin puntuar. */
  salida: { tipo: "motor"; result: ReconciliationResult } | { tipo: "modelo"; prediccion: Prediction } | { tipo: "error"; motivo: MotivoFallo };
  /** Consumo que informó el adaptador. No se suma al de la traza: es el mismo. */
  usage?: Usage;
  candidatos: string | null;
} & Pick<Registro, "duracionMs" | "esperaMs" | "peticiones">;

/** Ejecuta un modo. No recibe el caso: así no puede llegar a la respuesta correcta ni a las etiquetas. */
export async function ejecutarModo(modo: Modo, entrada: Entrada, conexion: Conexion | null, { plazo = () => createDeadline(PLAZO_MS), reloj = () => performance.now() }: Opciones = {}): Promise<Salida> {
  const { rfc } = entrada;
  const cfdiFiles = entrada.cfdiFiles.map((f) => ({ ...f }));
  const memoria = memoriaNueva();
  // El SDK se carga antes de medir: su arranque no es tiempo del agente.
  const strands = modo === "strands" ? await import("../src/lib/ai/strands") : null;
  if (modo !== "reglas" && !conexion) throw new Error(`${modo} necesita una conexión`);

  const inicio = reloj();
  const observado = observar(conexion?.transporte.fetch ?? fetch, reloj);
  const transporte = { ...conexion?.transporte, fetch: observado.fetch } as TransporteStrands;
  const modelo = conexion?.modelo ?? "";
  const deadline = plazo();
  let usage: Usage | undefined;
  let candidatos: string | null = null;
  let salida: Salida["salida"];
  const conciliar = (opts: Parameters<typeof runPipeline>[2] = {}) =>
    runPipeline(cfdiFiles, { name: "estado-de-cuenta.csv", content: entrada.csv, kind: "csv" }, { rfc, idioma: IDIOMA, memoria, ...opts });
  try {
    if (modo === "reglas") salida = { tipo: "motor", result: await conciliar() };
    else if (modo === "llm-solo") {
      const r = await reconcileWithLlmOnly(createCompatProvider({ model: modelo, ...transporte }), { rfc, cfdiFiles, txns: parseBankCsv(entrada.csv, IDIOMA), deadline, maxTokens: MAX_TOKENS_SOLO });
      usage = r.llm;
      salida = { tipo: "modelo", prediccion: r.prediction };
    } else {
      const motor = strands ? ("strands" as const) : ("clasico" as const);
      const r = strands
        ? strands.createStrandsResolver({ modelo, transporte, deadline, idioma: IDIOMA, memoria })
        : createResolver(createCompatProvider({ model: modelo, ...transporte }), deadline, IDIOMA);
      const anotado = anotarCandidatos(r.resolver);
      const result = await conciliar({ resolver: anotado.resolver, resolverUsage: r.usage, resolverStats: r.stats, llmModel: modelo, motor: { solicitado: motor, disponible: motor } });
      usage = r.usage();
      candidatos = anotado.huella();
      salida = { tipo: "motor", result };
    }
  } catch (e) {
    // Solo el código: el mensaje de un error ajeno puede repetir la petición.
    salida = { tipo: "error", motivo: falloDe(e) };
  }
  return { salida, usage, candidatos, duracionMs: Math.round(reloj() - inicio), esperaMs: observado.esperaMs(), peticiones: observado.peticiones() };
}

// ---------------------------------------------------------------------------
// Registro
// ---------------------------------------------------------------------------

const etapaDe = (r: ReconciliationResult) => r.trace.find((t) => t.resolutor)?.resolutor ?? null;

function clasificar(modo: Modo, salida: Salida["salida"], resolutor: TrazaResolutor | null): Pick<Registro, "estado" | "motivo" | "fallos"> {
  if (salida.tipo === "error") return { estado: "error", motivo: salida.motivo, fallos: {} };
  if (modo === "reglas" || !resolutor) return { estado: "completa", motivo: null, fallos: {} };
  const fallos: Registro["fallos"] = {};
  for (const { estado } of resolutor.grupos) if (esFallo(estado)) fallos[estado] = (fallos[estado] ?? 0) + 1;
  const [primero] = Object.keys(fallos) as MotivoFallo[];
  if (primero) return { estado: "degradada", motivo: primero, fallos };
  return resolutor.empates.investigables ? { estado: "completa", motivo: null, fallos } : { estado: "sin-consulta", motivo: "sin-empates", fallos };
}

function medirConsumo(modo: Modo, { salida, usage, peticiones }: Salida, resolutor: TrazaResolutor | null): Pick<Registro, "consumo" | "tokens" | "costoUsd"> {
  if (!peticiones!.total) return { consumo: "sin-llamadas", tokens: { entrada: 0, salida: 0 }, costoUsd: 0 };
  const consumo: EstadoConsumo = salida.tipo === "motor" ? (resolutor?.consumo ?? "desconocido") : usage && !usage.sinInformar ? "completo" : "desconocido";
  if (!usage || consumo === "desconocido") return { consumo: "desconocido", tokens: null, costoUsd: null };
  const tokens = { entrada: usage.inputTokens, salida: usage.outputTokens };
  const costo = consumo === "completo" ? cost({ name: "compat", model: usage.model, generate: () => Promise.reject(new Error(modo)) }, { input: tokens.entrada, output: tokens.salida }) : undefined;
  return { consumo, tokens, costoUsd: costo ?? null };
}

const describir = ({ id, grupo, seed, escala, variante }: DescripcionCaso): DescripcionCaso => ({ id, grupo, seed, escala, variante });
export const describirCaso = (c: Caso): Comparativa["casos"][number] => ({
  ...describir(c),
  huella: c.huella,
  cfdi: c.entrada.cfdiFiles.length,
  movimientos: Object.keys(c.oraculo.ds.txnIdByKey).length,
  conciliacionesEsperadas: Object.keys(c.oraculo.ds.truth.matches).length,
  hallazgosEsperados: c.oraculo.ds.truth.findings.length,
});
const base = (caso: Caso, modo: Modo, modelo: string | null, fecha: string) => ({ ...describir(caso), huella: caso.huella, modo, versionEvaluador: VERSION_EVALUADOR, modelo, fecha }) as const;

const omitir = (caso: Caso, modo: Modo, motivo: MotivoOmision, fecha: string): Registro => ({
  ...base(caso, modo, null, fecha),
  estado: "omitida", motivo, fallos: {}, reporte: null, duracionMs: null, esperaMs: null, peticiones: null, consumo: null, tokens: null, costoUsd: null, herramientas: null, resolutor: null, candidatos: null, turno: null,
});

function registrar(caso: Caso, modo: Modo, modelo: string | null, fecha: string, turno: number, ejecucion: Salida): Registro {
  const { salida, duracionMs, esperaMs, peticiones, candidatos } = ejecucion;
  const { ds, etiquetas } = caso.oraculo;
  const resolutor = salida.tipo === "motor" ? etapaDe(salida.result) : null;
  return {
    ...base(caso, modo, modelo, fecha),
    ...clasificar(modo, salida, resolutor),
    reporte: salida.tipo === "motor" ? evaluate(salida.result, ds, etiquetas) : salida.tipo === "modelo" ? scorePrediction(salida.prediccion, ds, etiquetas) : null,
    duracionMs,
    esperaMs,
    peticiones,
    ...medirConsumo(modo, ejecucion, resolutor),
    // Si el agente falló antes de dar un resultado, no se sabe qué consultó.
    herramientas: modo === "strands" && salida.tipo === "error" ? null : (resolutor?.herramientas ?? {}),
    resolutor,
    candidatos,
    turno,
  };
}

export interface Medicion extends Opciones {
  casos?: Caso[];
  /** Sin conexión, los modos con IA se omiten por este motivo. */
  conexion: Conexion | { omitir: MotivoOmision };
  origen: Comparativa["origen"];
  destino?: string | null;
  alRegistrar?: (r: Registro) => void;
}

/**
 * Cuatro registros por caso, en el orden de MODOS. Las ejecuciones van una tras otra. El orden en que corren los modos
 * con IA rota de un caso al siguiente: si uno agota la cuota por minuto, no perjudica siempre al mismo.
 */
export async function medirComparativa({ casos = planificarCasos(), conexion, origen, destino = null, alRegistrar, ...opciones }: Medicion): Promise<Comparativa> {
  const activa = "omitir" in conexion ? null : conexion;
  const fecha = new Date().toISOString();
  const runs: Registro[] = [];
  for (const [i, caso] of casos.entries()) {
    const giro = i % MODOS_IA.length;
    const orden: Modo[] = ["reglas", ...MODOS_IA.slice(giro), ...MODOS_IA.slice(0, giro)];
    const registros = new Map<Modo, Registro>();
    for (const [t, modo] of orden.entries()) {
      const ahora = new Date().toISOString();
      const conIa = modo !== "reglas";
      const r = conIa && "omitir" in conexion ? omitir(caso, modo, conexion.omitir, ahora) : registrar(caso, modo, conIa ? activa!.modelo : null, ahora, t + 1, await ejecutarModo(modo, caso.entrada, conIa ? activa : null, opciones));
      registros.set(modo, r);
      alRegistrar?.(r);
    }
    runs.push(...MODOS.map((m) => registros.get(m)!));
  }
  return {
    version: VERSION_COMPARATIVA,
    versionEvaluador: VERSION_EVALUADOR,
    fecha,
    origen,
    planeados: { casos: casos.length, registros: casos.length * MODOS.length },
    configuracion: describirConexion(activa, destino),
    casos: casos.map(describirCaso),
    runs,
  };
}

// ---------------------------------------------------------------------------
// Invariantes
// ---------------------------------------------------------------------------

const contar = (xs: string[]) => xs.reduce<Record<string, number>>((n, x) => ({ ...n, [x]: (n[x] ?? 0) + 1 }), {});
const sumar = (ns: (number | undefined)[]) => ns.reduce<number>((a, b) => a + (b ?? 0), 0);
const conteos = (o: object | undefined) => sumar(Object.values(o ?? {}));
const iguales = (a: Record<string, number>, b: Record<string, number>) => JSON.stringify(Object.entries(a).sort()) === JSON.stringify(Object.entries(b).sort());

/** Movimientos (claves del generador) conciliados correctamente: los esperados que el evaluador no anotó como error. */
export function aciertosDe({ errores }: EvalReportActual, { oraculo }: Pick<Caso, "oraculo">): Set<string> {
  const esperados = Object.entries(oraculo.ds.truth.matches).filter(([, claves]) => claves.length).map(([k]) => k);
  // Un id inventado puede parecerse a una clave, pero el evaluador lo anota sin factura esperada.
  const fallado = (k: string) => errores.some((e) => e.startsWith(`Conciliación faltante: ${k} → `) || (e.startsWith(`Conciliación incorrecta: ${k} → `) && !e.endsWith("(esperado: sin factura)")));
  return new Set(esperados.filter((k) => !fallado(k)));
}

/** Lo que la respuesta correcta y las etiquetas del caso fijan de antemano en cualquier informe. */
function verificarReporte(r: EvalReportActual, caso: Caso, falla: (ok: boolean, mensaje: string) => void) {
  const { ds, etiquetas } = caso.oraculo;
  const movimientos = Object.keys(ds.txnIdByKey).length;
  const esperadas = Object.values(ds.truth.matches).filter((claves) => claves.length).length;
  const { conciliacion: c, hallazgos: h, contable } = r;
  falla(c.tp + c.fn === esperadas, `aciertos y faltantes suman ${c.tp + c.fn}, no las ${esperadas} conciliaciones esperadas`);
  falla(h.tp + h.fn === new Set(ds.truth.findings.map((f) => `${f.code}:${f.ref}`)).size, "los hallazgos correctos y faltantes no suman los esperados");
  for (const m of [c, h]) falla(m.precision === (m.tp + m.fp ? m.tp / (m.tp + m.fp) : 1) && m.recall === (m.tp + m.fn ? m.tp / (m.tp + m.fn) : 1), "precisión o cobertura no corresponden a sus conteos");
  falla(contable.correctas === c.tp && aciertosDe(r, caso).size === c.tp, "los aciertos no coinciden con el detalle");
  falla(contable.correctas + contable.incorrectas + contable.faltantes + contable.sinFacturaEsperada === movimientos, "las categorías contables no suman los movimientos");
  falla(contable.contradictorias <= contable.incorrectas && contable.incorrectas <= c.fp && contable.faltantes <= c.fn && c.fn <= contable.faltantes + contable.incorrectas, "las categorías contables contradicen a los conteos");
  falla(r.movimientosEnRevision === null ? r.enRevision > 0 : r.movimientosEnRevision <= movimientos && r.enRevision <= r.movimientosEnRevision && (r.enRevision > 0 || !r.movimientosEnRevision), "la cola de revisión no es posible");

  const d = r.decisiones;
  falla((d === null) === (!etiquetas || r.movimientosEnRevision === null), "las decisiones no corresponden a las etiquetas del caso");
  if (!d || !etiquetas) return;
  const esperado = Object.entries(ds.txnIdByKey).filter(([k]) => Object.hasOwn(etiquetas, k)).map(([k, id]) => [id, etiquetas[k]]);
  falla(JSON.stringify(d.movimientos.map((m) => [m.txnId, m.evidencia])) === JSON.stringify(esperado), "los movimientos etiquetados no son los del caso");
  falla(d.movimientos.every((m) => (m.destino === "asignado") === (m.contable === "correcta" || m.contable === "incorrecta")), "un destino contradice a su resultado contable");
  const ambiguos = d.movimientos.filter((m) => m.evidencia === "ambiguo");
  const claros = d.movimientos.filter((m) => m.evidencia === "con-evidencia");
  const correctos = (ms: typeof ambiguos) => ms.filter((m) => m.contable === "correcta").length;
  const destino = (...ds: string[]) => ambiguos.filter((m) => ds.includes(m.destino)).length;
  const tasas = [
    [d.abstencion, destino("en-revision", "sin-revision"), ambiguos.length],
    [d.revisionExplicita, destino("en-revision"), ambiguos.length],
    [d.omisionSinRevision, destino("sin-revision"), ambiguos.length],
    [d.asignacionSinEvidencia, destino("asignado"), ambiguos.length],
    [d.coberturaConEvidencia, correctos(claros), claros.length],
  ] as const;
  falla(tasas.every(([t, n, total]) => t.numerador === n && t.denominador === total && t.valor === (total ? n / total : null)), "una tasa no corresponde a sus movimientos");
  falla(d.aciertosSinEvidencia === correctos(ambiguos), "los aciertos sin evidencia no corresponden a sus movimientos");
}

function verificarResolutor(t: TrazaResolutor, falla: (ok: boolean, mensaje: string) => void) {
  const estados = contar(t.grupos.map((g) => g.estado));
  const soloPersona = estados["no-elegible"] ?? 0;
  falla(t.empates.soloPersona === soloPersona && t.empates.investigables === t.grupos.length - soloPersona && t.empates.investigados <= t.empates.investigables, "los empates no son los de la traza");
  falla(t.abstenciones === (estados.abstencion ?? 0) && t.fallos === t.grupos.filter((g) => esFallo(g.estado)).length, "abstenciones o fallos no son los de la traza");
  const ps = t.grupos.flatMap((g) => g.propuestas ?? []);
  const { descartadas, entregadas, aceptadas, rechazadas } = t.propuestas;
  falla(descartadas === sumar(ps.map((p) => conteos(p.descartadas))) && entregadas === sumar(ps.map((p) => p.entregadas)) && aceptadas === sumar(ps.map((p) => p.aceptadas)) && rechazadas === sumar(ps.map((p) => conteos(p.rechazadas))) && entregadas === aceptadas + rechazadas, "las propuestas no son la suma de sus empates");
  const fs = t.grupos.flatMap((g) => g.facturaRelacionada ?? []);
  const total = t.facturaRelacionada ?? { consultas: 0, conEvidencia: 0, aceptadas: 0 };
  falla((["consultas", "conEvidencia", "aceptadas"] as const).every((k) => total[k] === sumar(fs.map((f) => f[k]))), "las consultas de facturas relacionadas no son la suma de sus empates");
  falla(t.grupos.every(({ facturaRelacionada: f, herramientas, propuestas }) => !f || (f.aceptadas <= f.conEvidencia && f.conEvidencia <= f.consultas && f.consultas <= (herramientas?.contrastarPar ?? 0) && f.aceptadas <= (propuestas?.aceptadas ?? 0))), "las consultas de facturas relacionadas no caben en las del empate");
}

/**
 * Problemas de una colección frente a los casos planeados. Vacío si es íntegra. Pura: también sirve para leerla, después
 * de comprobar su forma (ver validar-comparativa.ts).
 */
export function verificarComparativa(c: Comparativa, casos: Caso[]): string[] {
  const errores: string[] = [];
  const exigir = (ok: boolean, mensaje: string) => void (ok || errores.push(mensaje));
  exigir(c.version === VERSION_COMPARATIVA && c.versionEvaluador === VERSION_EVALUADOR, "versión desconocida de la colección o del evaluador");
  exigir(new Set(casos.map((k) => k.huella)).size === casos.length, "dos casos tienen la misma entrada");
  exigir(c.planeados.casos === casos.length && c.planeados.registros === casos.length * MODOS.length, "los totales planeados no coinciden con el plan");

  const json = JSON.stringify;
  const identidad = (x: DescripcionCaso & { huella: string }) => json([describir(x), x.huella]);
  exigir(json(c.casos) === json(casos.map(describirCaso)), "los casos no son los planeados: cambió su identificador, grupo, semilla, escala, variante, huella o tamaño");
  const clave = (id: string, modo: string) => `${id} ${modo}`;
  const previstas = casos.flatMap(({ id }) => MODOS.map((modo) => clave(id, modo)));
  const recibidas = contar(c.runs.map((r) => clave(r.id, r.modo)));
  for (const [k, n] of Object.entries(recibidas)) {
    exigir(n === 1, `matriz: ${k} está repetido`);
    exigir(previstas.includes(k), `matriz: ${k} no está en el plan`);
  }
  for (const k of previstas) exigir(k in recibidas, `matriz: falta ${k}`);
  exigir(errores.length > 0 || json(c.runs.map((r) => clave(r.id, r.modo))) === json(previstas), "matriz desordenada");

  for (const m of MODOS_IA) {
    const l = c.configuracion.limites[m];
    exigir(l.efectivo === topeEfectivo(l.solicitado, l.adaptador) && (c.configuracion.maxTokensServicio === null || l.adaptador === c.configuracion.maxTokensServicio), `${m}: los límites de salida se contradicen`);
  }
  exigir(c.origen !== "local" || c.runs.every((r) => r.modo === "reglas" || r.estado === "omitida"), "una colección local trae resultados de IA");
  for (const r of c.runs) {
    const falla = (ok: boolean, mensaje: string) => exigir(ok, `${r.id} ${r.modo}: ${mensaje}`);
    const caso = casos.find((k) => k.id === r.id);
    if (!caso) continue;
    falla(identidad(r) === identidad(caso), "matriz: su grupo, semilla, escala, variante o huella no son los del caso");
    const omitida = r.estado === "omitida";
    falla((r.reporte === null) === (omitida || r.estado === "error"), "el informe no corresponde al estado");
    falla(r.versionEvaluador === VERSION_EVALUADOR && (!r.reporte || r.reporte.versionEvaluador === VERSION_EVALUADOR), "versión del evaluador");
    const motivoValido = { completa: r.motivo === null, "sin-consulta": r.motivo === "sin-empates", degradada: esFallo(r.motivo) && r.motivo in r.fallos, error: esFallo(r.motivo), omitida: (MOTIVOS_OMISION as readonly unknown[]).includes(r.motivo) };
    falla(motivoValido[r.estado], "el motivo no corresponde al estado");
    falla(r.modelo === (r.modo === "reglas" || omitida ? null : c.configuracion.modelo) && (r.modo === "reglas" || omitida || r.modelo !== null), "el modelo no es el de la configuración");
    if (r.reporte) verificarReporte(r.reporte, caso, falla);
    if (omitida) {
      falla([r.duracionMs, r.esperaMs, r.peticiones, r.consumo, r.tokens, r.costoUsd, r.herramientas, r.resolutor, r.candidatos, r.turno].every((x) => x === null), "una omisión trae mediciones");
      continue;
    }
    // Lo único que una ejecución puede desconocer son los tokens, el costo y, si falló, las herramientas.
    const { peticiones, consumo, duracionMs, esperaMs, herramientas, resolutor } = r;
    if (!peticiones || !consumo || duracionMs === null || esperaMs === null || r.turno === null || (!herramientas && r.estado !== "error")) {
      falla(false, "a una ejecución le faltan peticiones, consumo, duración, esperas, turno o herramientas");
      continue;
    }
    falla(peticiones.total === conteos(peticiones.porEstado), "las peticiones no suman su total");
    const { topesSalida } = peticiones;
    const tope = r.modo === "reglas" || !peticiones.total ? [] : [c.configuracion.limites[r.modo].efectivo];
    falla(!topesSalida || JSON.stringify(topesSalida) === JSON.stringify(tope), "el límite de salida enviado no es el declarado");
    falla(esperaMs <= duracionMs + 1, "las esperas superan la duración");
    falla((consumo === "sin-llamadas") === (peticiones.total === 0), "el consumo no corresponde a las peticiones");
    falla((r.tokens === null) === (consumo === "desconocido"), "los tokens no corresponden al consumo");
    falla(consumo !== "sin-llamadas" || (r.costoUsd === 0 && !conteos(r.tokens ?? {})), "sin llamadas no puede haber tokens ni costo");
    falla(r.costoUsd === null || consumo === "completo" || consumo === "sin-llamadas", "costo de un consumo incompleto");
    falla(r.modo === "strands" || !herramientas || !Object.keys(herramientas).length, "un modo sin herramientas las registra");
    if (r.modo === "reglas") falla(r.estado === "completa" && peticiones.total === 0, "las reglas no consultan a nadie");
    if (resolutor) verificarResolutor(resolutor, falla);
    if (r.modo === "llm-solo" || r.modo === "reglas" || r.estado === "error") {
      falla(r.modo === "reglas" || !resolutor, "trae una traza de desempate que no puede tener");
      falla(!Object.keys(r.fallos).length && r.estado !== "degradada" && r.estado !== "sin-consulta", "el estado no es posible en este modo");
      continue;
    }
    if (!resolutor) {
      falla(false, "falta la traza de desempate");
      continue;
    }

    const { grupos } = resolutor;
    const cuenta = contar(grupos.map((g) => g.estado).filter(esFallo));
    const esperado = Object.keys(cuenta).length ? "degradada" : resolutor.empates.investigables ? "completa" : "sin-consulta";
    falla(r.estado === esperado, `el estado debería ser ${esperado}`);
    falla(iguales(r.fallos, cuenta), "los fallos no son los de la traza");
    const suma = (campo: "entrada" | "salida") => sumar(grupos.map((g) => g.tokens?.[campo]));
    falla(!r.tokens || (r.tokens.entrada === suma("entrada") && r.tokens.salida === suma("salida")), "los tokens no son la suma de sus empates");
    const porEmpate: Record<string, number> = {};
    for (const g of grupos) for (const [nombre, n] of Object.entries(g.herramientas ?? {})) porEmpate[nombre] = (porEmpate[nombre] ?? 0) + n;
    falla(r.modo !== "strands" || iguales(herramientas ?? {}, porEmpate), "las herramientas no son la suma de sus empates");
    falla(r.candidatos !== null, "falta la huella de los candidatos");
    for (const m of r.reporte?.decisiones?.movimientos ?? []) falla(!m.investigacion || grupos.some((g) => g.grupo === m.investigacion!.grupo && g.estado === m.investigacion!.estado && g.txnIds.includes(m.txnId)), "una decisión cita un empate que no es el suyo");
  }

  for (const { id } of casos) {
    const [clasico, strands] = (["ia-csv", "strands"] as const).map((modo) => c.runs.find((r) => r.id === id && r.modo === modo)?.candidatos ?? null);
    exigir(!clasico || !strands || clasico === strands, `${id}: los híbridos recibieron candidatos distintos`);
    const turnos = c.runs.flatMap((r) => (r.id === id && r.turno !== null ? [r.turno] : []));
    exigir(new Set(turnos).size === turnos.length, `${id}: dos modos tienen el mismo turno`);
  }
  return errores;
}
