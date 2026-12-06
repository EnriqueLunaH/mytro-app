// Evaluación contra la respuesta correcta del dataset de ejemplo.
// Las métricas que mostramos en la app salen de aquí: nada se escribe a mano.

import type { DecisionHumana } from "./revision";
import type { SampleDataset } from "./sample";
import type { ReconciliationResult, ReviewItem } from "./types";

export interface Metric {
  precision: number;
  recall: number;
  tp: number;
  fp: number;
  fn: number;
}

export interface EvalReport {
  conciliacion: Metric;
  hallazgos: Metric;
  enRevision: number;
  /** Referencias a CFDI o movimientos que no existen en la entrada. */
  idsInventados: number;
  errores: string[];
}

const metric = (tp: number, fp: number, fn: number): Metric => ({
  tp,
  fp,
  fn,
  precision: tp + fp ? tp / (tp + fp) : 1,
  recall: tp + fn ? tp / (tp + fn) : 1,
});

/** Predicción normalizada: lo que cualquier sistema (pipeline o baseline) afirma. */
export interface Prediction {
  /** movimiento -> UUID de los CFDI que liquida (factura o complemento de pago) */
  matches: { txnId: string; cfdiUuids: string[] }[];
  findings: { code: string; cfdiUuid?: string | null; txnId?: string | null }[];
  enRevision: number;
}

export function evaluate(result: ReconciliationResult, ds: SampleDataset): EvalReport {
  const evById = new Map(result.events.map((e) => [e.id, e]));
  return scorePrediction(
    {
      matches: result.matches.map((m) => ({ txnId: m.txnId, cfdiUuids: m.eventIds.map((id) => evById.get(id)!.sourceUuid) })),
      findings: result.findings,
      enRevision: result.review.length,
    },
    ds,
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

export function scorePrediction(pred: Prediction, ds: SampleDataset): EvalReport {
  const errores: string[] = [];
  const keyByUuid = new Map(Object.entries(ds.uuidByKey).map(([k, u]) => [u, k]));
  const keyByTxn = new Map(Object.entries(ds.txnIdByKey).map(([k, id]) => [id, k]));

  // Conciliación: cada movimiento con su conjunto de facturas/pagos.
  const predicted = new Map<string, string>();
  for (const m of pred.matches) {
    const tk = keyByTxn.get(m.txnId) ?? m.txnId;
    const keys = m.cfdiUuids.map((u) => keyByUuid.get(u) ?? u).sort();
    predicted.set(tk, keys.join("+"));
  }
  let tp = 0;
  let fp = 0;
  for (const [tk, keys] of predicted) {
    const expected = ds.truth.matches[tk]?.slice().sort().join("+");
    if (expected === keys) tp++;
    else {
      fp++;
      errores.push(`Conciliación incorrecta: ${tk} → ${keys} (esperado: ${expected ?? "sin factura"})`);
    }
  }
  // FN = conciliaciones correctas que no se predijeron tal cual (faltantes o equivocadas).
  const fn = Object.keys(ds.truth.matches).filter((tk) => predicted.get(tk) !== ds.truth.matches[tk].slice().sort().join("+")).length;
  for (const tk of Object.keys(ds.truth.matches)) if (!predicted.has(tk)) errores.push(`Conciliación faltante: ${tk} → ${ds.truth.matches[tk].join("+")}`);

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

  // Referencias que no existen en los datos de entrada (alucinaciones).
  const idsInventados =
    pred.matches.reduce((n, m) => n + (keyByTxn.has(m.txnId) ? 0 : 1) + m.cfdiUuids.filter((u) => !keyByUuid.has(u)).length, 0) +
    pred.findings.filter((f) => (f.cfdiUuid && !keyByUuid.has(f.cfdiUuid)) || (f.txnId && !keyByTxn.has(f.txnId))).length;
  if (idsInventados) errores.push(`${idsInventados} referencia(s) a CFDI o movimientos que no existen`);

  return {
    conciliacion: metric(tp, fp, fn),
    hallazgos: metric(htp, got.size - htp, want.size - htp),
    enRevision: pred.enRevision,
    idsInventados,
    errores,
  };
}
