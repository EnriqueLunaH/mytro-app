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
/** El mismo techo que eval-dificil: en los meses grandes no debe ser lo que haga fallar al modelo solo. */
const MAX_TOKENS_SOLO = 60_000;

type Fetch = NonNullable<CompatOptions["fetch"]>;

/** Modelo y destino que comparten los tres modos con IA. No admite respaldo. */
export interface Conexion {
  modelo: string;
  transporte: TransporteStrands;
}

export type MotivoOmision = "sin-autorizacion" | Extract<RazonSinMotor, "ia-desactivada" | "sin-proveedor" | "proveedor-incompatible" | "destino-no-explicito" | "destino-invalido">;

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
  peticiones: { total: number; porEstado: Record<string, number> } | null;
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
  "llm-solo": { formato: "JSON", llamadas: "1", maxTokensSalida: MAX_TOKENS_SOLO, temperatura: "0 si el modelo la admite", reintentos: "uno ante 429 o 5xx", memoria: "no recibe" },
  "ia-csv": { formato: "JSON", llamadas: "1 por empate", maxTokensSalida: 8000, temperatura: "0 si el modelo la admite", reintentos: "uno ante 429 o 5xx", memoria: "vacía" },
  strands: { formato: "herramientas y streaming", llamadas: "hasta 3 por empate", maxTokensSalida: 1024, temperatura: "la del servicio", reintentos: "ninguno", memoria: "vacía" },
};

export interface Configuracion {
  proveedor: "compat" | null;
  modelo: string | null;
  /** Tipo de servicio, sin host: puede llevar el nombre de un recurso privado. */
  destino: string | null;
  perfil: string | null;
  /** Techo del servicio para los tres modos: recorta `maxTokensSalida`. `null` si no hay. */
  maxTokensServicio: number | null;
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
  idioma: IDIOMA,
  plazoMs: PLAZO_MS,
  respaldo: false,
  diferencias: DIFERENCIAS,
});

// ---------------------------------------------------------------------------
// Observación
// ---------------------------------------------------------------------------

/** Anota las peticiones de una ejecución sin cambiarlas. Un reintento repite el cuerpo de una que falló. */
function observar(enviar: Fetch, reloj: () => number) {
  const porEstado: Record<string, number> = {};
  const rechazadas = new Map<string, number>();
  const esperas: [number, number][] = [];
  let total = 0;
  const fetch: Fetch = async (url, init) => {
    const cuerpo = String(init?.body);
    const previa = rechazadas.get(cuerpo);
    if (previa !== undefined) esperas.push([previa, reloj()]);
    rechazadas.delete(cuerpo);
    total++;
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
  return { fetch, peticiones: () => ({ total, porEstado: { ...porEstado } }), esperaMs };
}

const porId = <T extends { id: string }>(xs: T[]) => [...xs].sort((a, b) => (a.id < b.id ? -1 : 1));

/** Deja constancia de lo que recibe el resolutor, antes de que responda. */
function anotarCandidatos(resolver: Resolver): { resolver: Resolver; huella: () => string } {
  const recibidos: string[] = [];
  const anotar = ({ txns, events, pairs }: AmbiguousGroup) =>
    recibidos.push(sha256([porId(txns), porId(events), pairs.map((p) => sha256(p)).sort()]));
  return { resolver: (g) => (anotar(g), resolver(g)), huella: () => sha256([...recibidos].sort()) };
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
    casos: casos.map((c) => ({
      ...describir(c),
      huella: c.huella,
      cfdi: c.entrada.cfdiFiles.length,
      movimientos: Object.keys(c.oraculo.ds.txnIdByKey).length,
      conciliacionesEsperadas: Object.keys(c.oraculo.ds.truth.matches).length,
      hallazgosEsperados: c.oraculo.ds.truth.findings.length,
    })),
    runs,
  };
}

// ---------------------------------------------------------------------------
// Invariantes
// ---------------------------------------------------------------------------

/** Problemas de una colección frente a los casos planeados. Vacío si es íntegra. Pura: también sirve para leerla. */
export function verificarComparativa(c: Comparativa, casos: Pick<Caso, "id" | "huella">[]): string[] {
  const errores: string[] = [];
  const exigir = (ok: boolean, mensaje: string) => void (ok || errores.push(mensaje));
  exigir(c.version === VERSION_COMPARATIVA && c.versionEvaluador === VERSION_EVALUADOR, "versión desconocida de la colección o del evaluador");
  exigir(new Set(casos.map((k) => k.huella)).size === casos.length, "dos casos tienen la misma entrada");
  exigir(c.planeados.casos === casos.length && c.planeados.registros === casos.length * MODOS.length, "los totales planeados no coinciden con el plan");
  const matriz = (xs: { id: string; huella: string; modo?: string }[]) => JSON.stringify(xs.map((x) => [x.id, x.huella, x.modo]));
  exigir(matriz(c.casos) === matriz(casos.map(({ id, huella }) => ({ id, huella }))), "los casos no son los planeados");
  exigir(matriz(c.runs) === matriz(casos.flatMap(({ id, huella }) => MODOS.map((modo) => ({ id, huella, modo })))), "la matriz de casos y modos está incompleta, repetida o desordenada");

  for (const r of c.runs) {
    const falla = (ok: boolean, mensaje: string) => exigir(ok, `${r.id} ${r.modo}: ${mensaje}`);
    const omitida = r.estado === "omitida";
    falla((r.reporte === null) === (omitida || r.estado === "error"), "el informe no corresponde al estado");
    falla(r.versionEvaluador === VERSION_EVALUADOR && (!r.reporte || r.reporte.versionEvaluador === VERSION_EVALUADOR), "versión del evaluador");
    falla((r.motivo === null) === (r.estado === "completa"), "el motivo no corresponde al estado");
    falla(r.modelo === (r.modo === "reglas" || omitida ? null : c.configuracion.modelo), "el modelo no es el de la configuración");
    if (omitida) {
      falla([r.duracionMs, r.esperaMs, r.peticiones, r.consumo, r.tokens, r.costoUsd, r.herramientas, r.resolutor].every((x) => x === null), "una omisión trae mediciones");
      continue;
    }
    falla(r.peticiones!.total === Object.values(r.peticiones!.porEstado).reduce((a, b) => a + b, 0), "las peticiones no suman su total");
    falla((r.consumo === "sin-llamadas") === (r.peticiones!.total === 0), "el consumo no corresponde a las peticiones");
    falla((r.tokens === null) === (r.consumo === "desconocido"), "los tokens no corresponden al consumo");
    falla(r.costoUsd === null || r.consumo === "completo" || r.consumo === "sin-llamadas", "costo de un consumo incompleto");
    if (r.modo === "reglas") falla(r.estado === "completa" && r.peticiones!.total === 0, "las reglas no consultan a nadie");
    if (r.modo === "llm-solo" || r.modo === "reglas" || r.estado === "error") continue;

    const grupos = r.resolutor?.grupos ?? [];
    const cuenta: Record<string, number> = {};
    for (const { estado } of grupos) if (esFallo(estado)) cuenta[estado] = (cuenta[estado] ?? 0) + 1;
    const esperado = Object.keys(cuenta).length ? "degradada" : r.resolutor?.empates.investigables ? "completa" : "sin-consulta";
    falla(r.estado === esperado, `el estado debería ser ${esperado}`);
    falla(JSON.stringify(Object.entries(r.fallos).sort()) === JSON.stringify(Object.entries(cuenta).sort()), "los fallos no son los de la traza");
    const suma = (campo: "entrada" | "salida") => grupos.reduce((n, g) => n + (g.tokens?.[campo] ?? 0), 0);
    falla(!r.tokens || (r.tokens.entrada === suma("entrada") && r.tokens.salida === suma("salida")), "los tokens no son la suma de sus empates");
  }

  for (const { id } of casos) {
    const [clasico, strands] = (["ia-csv", "strands"] as const).map((modo) => c.runs.find((r) => r.id === id && r.modo === modo)?.candidatos ?? null);
    exigir(!clasico || !strands || clasico === strands, `${id}: los híbridos recibieron candidatos distintos`);
  }
  return errores;
}
