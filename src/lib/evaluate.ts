// Evaluación contra la respuesta correcta del dataset de ejemplo.
// Las métricas que mostramos en la app salen de aquí: nada se escribe a mano.

import type { SampleDataset } from "./sample";
import type { ReconciliationResult } from "./types";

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
  errores: string[];
}

const metric = (tp: number, fp: number, fn: number): Metric => ({
  tp,
  fp,
  fn,
  precision: tp + fp ? tp / (tp + fp) : 1,
  recall: tp + fn ? tp / (tp + fn) : 1,
});

export function evaluate(result: ReconciliationResult, ds: SampleDataset): EvalReport {
  const errores: string[] = [];
  const evById = new Map(result.events.map((e) => [e.id, e]));
  const keyByUuid = new Map(Object.entries(ds.uuidByKey).map(([k, u]) => [u, k]));
  const keyByTxn = new Map(Object.entries(ds.txnIdByKey).map(([k, id]) => [id, k]));

  // Conciliación: cada movimiento con su conjunto de facturas/pagos.
  const predicted = new Map<string, string>();
  for (const m of result.matches) {
    const tk = keyByTxn.get(m.txnId) ?? m.txnId;
    const keys = m.eventIds.map((id) => keyByUuid.get(evById.get(id)!.sourceUuid) ?? id).sort();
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
  const refOf = (f: ReconciliationResult["findings"][number]) => (f.cfdiUuid ? keyByUuid.get(f.cfdiUuid) : undefined) ?? (f.txnId ? keyByTxn.get(f.txnId) : undefined) ?? "?";
  const got = new Set(result.findings.map((f) => `${f.code}:${refOf(f)}`));
  const want = new Set(ds.truth.findings.map((f) => `${f.code}:${f.ref}`));
  let htp = 0;
  for (const g of got) {
    if (want.has(g)) htp++;
    else errores.push(`Hallazgo de más: ${g}`);
  }
  for (const w of want) if (!got.has(w)) errores.push(`Hallazgo faltante: ${w}`);

  return {
    conciliacion: metric(tp, fp, fn),
    hallazgos: metric(htp, got.size - htp, want.size - htp),
    enRevision: result.review.length,
    errores,
  };
}
