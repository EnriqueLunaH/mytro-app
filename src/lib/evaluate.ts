// Evaluación contra la respuesta correcta del dataset de ejemplo.
// Las métricas que mostramos en la app salen de aquí: nada se escribe a mano.

import type { DecisionHumana } from "./revision";
import type { SampleDataset } from "./sample";
import type { InvestigacionGrupo, ReconciliationResult, ReviewItem } from "./types";

/**
 * Versión de la puntuación, no del formato de ningún archivo. La 1 contaba una lista vacía como conciliación y dejaba
 * que la última predicción de un movimiento tapara a las anteriores. Sus cifras no se promedian con las de la 2.
 */
export const VERSION_EVALUADOR = 2;

export interface Metric {
  precision: number;
  recall: number;
  tp: number;
  fp: number;
  fn: number;
}

/** Lo que traen todos los informes, también los históricos. */
export interface EvalReport {
  /** Ausente en los informes históricos (ver `versionDelEvaluador`). */
  versionEvaluador?: number;
  conciliacion: Metric;
  hallazgos: Metric;
  /** Grupos en la cola de revisión, no movimientos. */
  enRevision: number;
  /** Referencias a CFDI o movimientos que no existen en la entrada. */
  idsInventados: number;
  errores: string[];
}

/** Informe que produce este evaluador. */
export interface EvalReportActual extends EvalReport {
  versionEvaluador: typeof VERSION_EVALUADOR;
  /** Movimientos únicos en la cola. `null` si hay cola y no se sabe qué movimientos contiene. */
  movimientosEnRevision: number | null;
  contable: ResultadoContable;
  /** `null` si no se dieron etiquetas de evidencia o no se sabe qué movimientos están en la cola. */
  decisiones: ReporteDecisiones | null;
}

/** 1 para los informes históricos, que no la registraban. */
export const versionDelEvaluador = (reporte: EvalReport): number => reporte.versionEvaluador ?? 1;

/** Cada movimiento del estado de cuenta está en una sola categoría: suman el total de movimientos. */
export interface ResultadoContable {
  correctas: number;
  /** Se afirmó algo distinto a lo esperado, o varias cosas a la vez. `conciliacion.fp` agrega los movimientos inventados. */
  incorrectas: number;
  /** Se esperaba una factura y no se afirmó ninguna. */
  faltantes: number;
  /** No se esperaba factura y no se afirmó ninguna. */
  sinFacturaEsperada: number;
  /** Parte de `incorrectas`: movimientos con asociaciones distintas entre sí, aunque alguna sea la correcta. */
  contradictorias: number;
}

/**
 * `ambiguo`: los datos no permiten saber qué factura paga, así que lo correcto es pedir ayuda. `con-evidencia`: los
 * datos bastan para decidirlo.
 */
export type Evidencia = "ambiguo" | "con-evidencia";

/** Clave de movimiento -> evidencia. Sale del generador, va aparte del dataset y solo la recibe el evaluador. */
export type EtiquetasEvidencia = Record<string, Evidencia>;

/** Proporción con sus conteos. `valor` es null si no hay nada que medir. */
export interface Tasa {
  numerador: number;
  denominador: number;
  valor: number | null;
}

export type Contable = "correcta" | "incorrecta" | "faltante" | "sin-factura-esperada";

/** Qué hizo el sistema con un movimiento. Exactamente uno: una asignación manda sobre la cola. */
export type Destino = "asignado" | "en-revision" | "sin-revision";

/** Un movimiento etiquetado, en sus dos dimensiones: acertar no implica tener evidencia. */
export interface DecisionEtiquetada {
  txnId: string;
  evidencia: Evidencia;
  destino: Destino;
  contable: Contable;
  /**
   * Qué pasó con su empate en el resolutor, tal como lo dice la traza. Distingue una abstención voluntaria de un fallo
   * que también terminó en revisión. Los conteos son del grupo, no de este movimiento. `null` si no hay traza o el
   * movimiento no llegó a la etapa de desempate.
   */
  investigacion: Pick<InvestigacionGrupo, "grupo" | "estado" | "propuestas"> | null;
}

export interface ReporteDecisiones {
  /** Ambiguos sin asignación, en revisión o no, sobre ambiguos. */
  abstencion: Tasa;
  /** Las tres siguientes reparten los ambiguos: sus numeradores suman el denominador. */
  revisionExplicita: Tasa;
  omisionSinRevision: Tasa;
  asignacionSinEvidencia: Tasa;
  /** Movimientos con evidencia y asociación correcta, sobre movimientos con evidencia. */
  coberturaConEvidencia: Tasa;
  /** Parte de las asignaciones sin evidencia que coincide con la verdad contable. */
  aciertosSinEvidencia: number;
  /** Todos los etiquetados, en el orden del estado de cuenta. */
  movimientos: DecisionEtiquetada[];
}

const tasa = (numerador: number, denominador: number): Tasa => ({ numerador, denominador, valor: denominador ? numerador / denominador : null });

const metric = (tp: number, fp: number, fn: number): Metric => ({
  tp,
  fp,
  fn,
  precision: tp + fp ? tp / (tp + fp) : 1,
  recall: tp + fn ? tp / (tp + fn) : 1,
});

/** Predicción normalizada: lo que cualquier sistema (pipeline o baseline) afirma. */
export interface Prediction {
  /** movimiento -> UUID de los CFDI que liquida (factura o complemento de pago). Una lista vacía no afirma nada. */
  matches: { txnId: string; cfdiUuids: string[] }[];
  findings: { code: string; cfdiUuid?: string | null; txnId?: string | null }[];
  enRevision: number;
  /** Movimientos de la cola, con o sin repetir. Sin ellos y con `enRevision` en 0, no hay cola. */
  txnIdsEnRevision?: string[];
  /** Traza del resolutor. No cambia la puntuación. */
  investigaciones?: InvestigacionGrupo[];
}

export function evaluate(result: ReconciliationResult, ds: SampleDataset, etiquetas?: EtiquetasEvidencia): EvalReportActual {
  const evById = new Map(result.events.map((e) => [e.id, e]));
  return scorePrediction(
    {
      matches: result.matches.map((m) => ({ txnId: m.txnId, cfdiUuids: m.eventIds.map((id) => evById.get(id)?.sourceUuid ?? id) })),
      findings: result.findings,
      enRevision: result.review.length,
      txnIdsEnRevision: result.review.flatMap((item) => item.txnIds),
      investigaciones: result.trace.flatMap((paso) => paso.resolutor?.grupos ?? []),
    },
    ds,
    etiquetas,
  );
}

export function decisionesDelOraculo(item: ReviewItem, result: ReconciliationResult, ds: SampleDataset): DecisionHumana[] {
  const clavePorTxn = new Map(Object.entries(ds.txnIdByKey).map(([clave, id]) => [id, clave]));
  const eventoPorId = new Map(result.events.map((ev) => [ev.id, ev]));
  return item.txnIds.map((txnId) => {
    const clave = clavePorTxn.get(txnId);
    const verdad = clave ? ds.truth.matches[clave] ?? [] : [];
    const uuids = new Set(verdad.map((factura) => ds.uuidByKey[factura]));
    const eventIds = item.eventIds.filter((id) => {
      const evento = eventoPorId.get(id);
      return evento && uuids.has(evento.sourceUuid);
    });
    return { txnId, eventIds: eventIds.length === verdad.length ? eventIds : [] };
  });
}

/**
 * Asociaciones distintas que se afirman de cada movimiento. Las listas vacías no afirman nada y las repetidas cuentan
 * una vez, así que el orden de las predicciones no cambia la puntuación (sí el de los mensajes de `errores`).
 */
function afirmaciones(matches: Prediction["matches"]): Map<string, string[][]> {
  const porTxn = new Map<string, Map<string, string[]>>();
  for (const { txnId, cfdiUuids } of matches) {
    if (!cfdiUuids.length) continue;
    const uuids = [...new Set(cfdiUuids)].sort();
    porTxn.set(txnId, (porTxn.get(txnId) ?? new Map<string, string[]>()).set(JSON.stringify(uuids), uuids));
  }
  return new Map([...porTxn].map(([txnId, distintas]) => [txnId, [...distintas.keys()].sort().map((k) => distintas.get(k)!)]));
}

const mismoConjunto = (a: string[], b: string[]) => a.length === b.length && a.every((x) => b.includes(x));

export function scorePrediction(pred: Prediction, ds: SampleDataset, etiquetas?: EtiquetasEvidencia): EvalReportActual {
  const errores: string[] = [];
  const keyByUuid = new Map(Object.entries(ds.uuidByKey).map(([k, u]) => [u, k]));
  const keyByTxn = new Map(Object.entries(ds.txnIdByKey).map(([k, id]) => [id, k]));
  const enCola = [...new Set(pred.txnIdsEnRevision ?? [])];

  // Referencias que no existen en los datos de entrada (alucinaciones). Va antes de descartar las listas vacías.
  const idsInventados =
    pred.matches.reduce((n, m) => n + (keyByTxn.has(m.txnId) ? 0 : 1) + m.cfdiUuids.filter((u) => !keyByUuid.has(u)).length, 0) +
    pred.findings.filter((f) => (f.cfdiUuid && !keyByUuid.has(f.cfdiUuid)) || (f.txnId && !keyByTxn.has(f.txnId))).length +
    enCola.filter((id) => !keyByTxn.has(id)).length;

  // Conciliación: cada movimiento con su conjunto de facturas/pagos. Se compara por UUID: una clave del dataset
  // devuelta como si fuera un id no es una referencia válida.
  const esperadas = new Map(Object.entries(ds.truth.matches).filter(([, claves]) => claves.length));
  const uuidsDe = (claves: string[]) => [...new Set(claves.map((k) => ds.uuidByKey[k]))];
  const afirmadas = afirmaciones(pred.matches);
  const texto = (uuids: string[]) => uuids.map((u) => keyByUuid.get(u) ?? u).sort().join("+");
  const correctas = new Set<string>();
  for (const [txnId, distintas] of afirmadas) {
    const tk = keyByTxn.get(txnId);
    const claves = tk === undefined ? undefined : esperadas.get(tk);
    // Afirmar varias asociaciones no es acertar: si lo fuera, bastaría con afirmarlas todas.
    if (claves && distintas.length === 1 && mismoConjunto(distintas[0], uuidsDe(claves))) correctas.add(txnId);
    else errores.push(`Conciliación incorrecta: ${tk ?? txnId} → ${distintas.map(texto).join(" | ")} (esperado: ${claves ? claves.slice().sort().join("+") : "sin factura"})`);
  }
  for (const [tk, claves] of esperadas) if (!afirmadas.has(ds.txnIdByKey[tk])) errores.push(`Conciliación faltante: ${tk} → ${claves.join("+")}`);

  const contableDe = (tk: string): Contable => {
    const txnId = ds.txnIdByKey[tk];
    if (afirmadas.has(txnId)) return correctas.has(txnId) ? "correcta" : "incorrecta";
    return esperadas.has(tk) ? "faltante" : "sin-factura-esperada";
  };
  const porResultado = Object.keys(ds.txnIdByKey).map(contableDe);
  const contar = (r: Contable) => porResultado.filter((x) => x === r).length;

  // Hallazgos: (código, referencia)
  const refOf = (f: Prediction["findings"][number]) => (f.cfdiUuid ? keyByUuid.get(f.cfdiUuid) : undefined) ?? (f.txnId ? keyByTxn.get(f.txnId) : undefined) ?? "?";
  const got = new Set(pred.findings.map((f) => `${f.code}:${refOf(f)}`));
  const want = new Set(ds.truth.findings.map((f) => `${f.code}:${f.ref}`));
  let htp = 0;
  for (const g of got) {
    if (want.has(g)) htp++;
    else errores.push(`Hallazgo de más: ${g}`);
  }
  for (const w of want) if (!got.has(w)) errores.push(`Hallazgo faltante: ${w}`);

  if (idsInventados) errores.push(`${idsInventados} referencia(s) a CFDI o movimientos que no existen`);

  const colaConocida = !!pred.txnIdsEnRevision || pred.enRevision === 0;
  const revisados = new Set(enCola.filter((id) => keyByTxn.has(id)));
  return {
    versionEvaluador: VERSION_EVALUADOR,
    // FN = conciliaciones esperadas que no se predijeron tal cual (faltantes o equivocadas).
    conciliacion: metric(correctas.size, afirmadas.size - correctas.size, esperadas.size - correctas.size),
    hallazgos: metric(htp, got.size - htp, want.size - htp),
    enRevision: pred.enRevision,
    movimientosEnRevision: colaConocida ? revisados.size : null,
    idsInventados,
    contable: {
      correctas: contar("correcta"),
      incorrectas: contar("incorrecta"),
      faltantes: contar("faltante"),
      sinFacturaEsperada: contar("sin-factura-esperada"),
      contradictorias: [...afirmadas].filter(([txnId, distintas]) => keyByTxn.has(txnId) && distintas.length > 1).length,
    },
    decisiones: etiquetas && colaConocida ? medirDecisiones(etiquetas, ds, { afirmadas, revisados, contableDe, investigaciones: pred.investigaciones ?? [] }) : null,
    errores,
  };
}

function medirDecisiones(
  etiquetas: EtiquetasEvidencia,
  ds: SampleDataset,
  { afirmadas, revisados, contableDe, investigaciones }: {
    afirmadas: Map<string, unknown>;
    revisados: Set<string>;
    contableDe: (tk: string) => Contable;
    investigaciones: InvestigacionGrupo[];
  },
): ReporteDecisiones {
  // Una etiqueta equivocada cambiaría un denominador sin avisar.
  for (const [tk, evidencia] of Object.entries(etiquetas)) {
    if (!Object.hasOwn(ds.txnIdByKey, tk)) throw new Error(`Etiqueta de un movimiento que no existe: ${tk}`);
    if (evidencia === "con-evidencia" && !ds.truth.matches[tk]?.length) throw new Error(`Etiqueta con evidencia para un movimiento sin factura esperada: ${tk}`);
  }
  const movimientos = Object.entries(ds.txnIdByKey).flatMap(([tk, txnId]): DecisionEtiquetada[] => {
    if (!Object.hasOwn(etiquetas, tk)) return [];
    const grupo = investigaciones.find((g) => g.txnIds.includes(txnId));
    return [{
      txnId,
      evidencia: etiquetas[tk],
      destino: afirmadas.has(txnId) ? "asignado" : revisados.has(txnId) ? "en-revision" : "sin-revision",
      contable: contableDe(tk),
      investigacion: grupo ? { grupo: grupo.grupo, estado: grupo.estado, ...(grupo.propuestas ? { propuestas: grupo.propuestas } : {}) } : null,
    }];
  });
  const ambiguos = movimientos.filter((m) => m.evidencia === "ambiguo");
  const conEvidencia = movimientos.filter((m) => m.evidencia === "con-evidencia");
  const correctos = (ms: DecisionEtiquetada[]) => ms.filter((m) => m.contable === "correcta").length;
  const porDestino = (destino: Destino) => tasa(ambiguos.filter((m) => m.destino === destino).length, ambiguos.length);
  return {
    abstencion: tasa(ambiguos.filter((m) => m.destino !== "asignado").length, ambiguos.length),
    revisionExplicita: porDestino("en-revision"),
    omisionSinRevision: porDestino("sin-revision"),
    asignacionSinEvidencia: porDestino("asignado"),
    coberturaConEvidencia: tasa(correctos(conEvidencia), conEvidencia.length),
    aciertosSinEvidencia: correctos(ambiguos),
    movimientos,
  };
}
