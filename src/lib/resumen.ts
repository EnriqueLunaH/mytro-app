import type { BankTxn, Cfdi, Finding, Match, PaymentEvent, ReconciliationResult, ReviewItem } from "./types";

export function calcularResumen({
  cfdis,
  txns,
  events,
  matches,
  review,
  findings,
  llmDisponible,
}: {
  cfdis: Cfdi[];
  txns: BankTxn[];
  events: PaymentEvent[];
  matches: Match[];
  review: ReviewItem[];
  findings: Finding[];
  llmDisponible: boolean;
}): ReconciliationResult["resumen"] {
  const evById = new Map(events.map((e) => [e.id, e]));
  const montoConciliado = matches.reduce((s, m) => s + m.eventIds.reduce((a, id) => a + (evById.get(id)?.monto ?? 0), 0), 0);
  const montoSinSoporte = findings.filter((f) => f.code === "GASTO_SIN_CFDI" || f.code === "INGRESO_SIN_CFDI").reduce((s, f) => s + (f.monto ?? 0), 0);

  return {
    cfdis: cfdis.length,
    movimientos: txns.length,
    conciliados: matches.length,
    porRevisar: review.length,
    hallazgos: findings.length,
    montoConciliado: Math.round(montoConciliado * 100) / 100,
    montoSinSoporte: Math.round(montoSinSoporte * 100) / 100,
    llmDisponible,
  };
}
