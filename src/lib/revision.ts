import { audit } from "./audit";
import { aprenderAlias, type AliasAprendido, type MemoriaAlias } from "./memoria";
import { calcularResumen } from "./resumen";
import type { Match, ReconciliationResult, TraceEvent } from "./types";

export interface DecisionHumana {
  txnId: string;
  /** Facturas (ids de evento) que paga el movimiento. Vacío = "ninguna de estas facturas". */
  eventIds: string[];
}

export type ErrorRevision =
  | "GRUPO_NO_EXISTE"
  | "FALTAN_MOVIMIENTOS"
  | "FUERA_DEL_GRUPO"
  | "FACTURA_REPETIDA"
  | "DEMASIADAS_FACTURAS"
  | "DIRECCION"
  | "MONTO_NO_CUADRA";

function seleccionesConFacturas(result: ReconciliationResult, decisiones: DecisionHumana[]) {
  return decisiones.filter((decision) => decision.eventIds.length).map(({ txnId, eventIds }) => ({
    txn: result.txns.find((txn) => txn.id === txnId)!,
    eventIds,
    eventos: eventIds.map((id) => result.events.find((evento) => evento.id === id)!),
  }));
}

export function validarRevision(
  result: ReconciliationResult,
  itemId: string,
  decisiones: DecisionHumana[],
): ErrorRevision | null {
  const item = result.review.find((grupo) => grupo.id === itemId);
  if (!item) return "GRUPO_NO_EXISTE";

  const movimientos = new Set(item.txnIds);
  const txnIds = new Set(decisiones.map((decision) => decision.txnId));
  if (txnIds.size !== decisiones.length || txnIds.size !== movimientos.size || [...txnIds].some((id) => !movimientos.has(id))) {
    return "FALTAN_MOVIMIENTOS";
  }

  const eventIds = decisiones.flatMap((decision) => decision.eventIds);
  const candidatos = new Set(item.eventIds);
  if (eventIds.some((id) => !candidatos.has(id))) return "FUERA_DEL_GRUPO";
  if (new Set(eventIds).size !== eventIds.length) return "FACTURA_REPETIDA";
  if (decisiones.some((decision) => decision.eventIds.length > 4)) return "DEMASIADAS_FACTURAS";

  const seleccionadas = seleccionesConFacturas(result, decisiones);
  for (const { txn, eventos } of seleccionadas) {
    const direccion = txn.tipo === "abono" ? "ingreso" : "egreso";
    if (eventos.some((evento) => evento.direccion !== direccion)) return "DIRECCION";
  }
  for (const { txn, eventos } of seleccionadas) {
    const total = eventos.reduce((suma, evento) => suma + evento.monto, 0);
    const tolerancia = eventos.length === 1 ? Math.max(1, eventos[0].monto * 0.015) : 0.01;
    if (Math.abs(txn.monto - total) > tolerancia) return "MONTO_NO_CUADRA";
  }
  return null;
}

export function aplicarRevision(
  result: ReconciliationResult,
  itemId: string,
  decisiones: DecisionHumana[],
  memoria: MemoriaAlias,
  fecha: string,
): { result: ReconciliationResult; memoria: MemoriaAlias; aprendidos: AliasAprendido[] } {
  const error = validarRevision(result, itemId, decisiones);
  if (error) throw new Error(`Revisión inválida: ${error}`);

  const { cfdis, txns, events } = result;
  const seleccionadas = seleccionesConFacturas(result, decisiones);
  const confirmadas = seleccionadas.map(({ txn, eventIds, eventos }): Match => {
    const total = eventos.reduce((suma, evento) => suma + evento.monto, 0);
    return {
      txnId: txn.id,
      eventIds: [...eventIds],
      method: "humano",
      confidence: 1,
      diferencia: Math.round((txn.monto - total) * 100) / 100,
      razones: ["confirmado por una persona"],
    };
  });
  const matches = [...result.matches, ...confirmadas];
  const review = result.review.filter((grupo) => grupo.id !== itemId);
  const findings = audit({ rfc: result.rfcContribuyente, cfdis, txns, events, matches, review });

  const aprendidos: AliasAprendido[] = [];
  let mem = memoria;
  for (const { txn, eventos } of seleccionadas) {
    const evento = eventos[0];
    if (!eventos.every((factura) => factura.contraparteRfc === evento.contraparteRfc)) continue;
    const aprendizaje = aprenderAlias(mem, { txn, evento, periodo: result.periodo, fecha });
    mem = aprendizaje.memoria;
    if (aprendizaje.aprendido) aprendidos.push(aprendizaje.aprendido);
  }

  const conFacturas = confirmadas.length;
  const sinFactura = decisiones.length - conFacturas;
  const trace: TraceEvent[] = [...result.trace, {
    agent: "Revisión humana",
    step: "Confirmar candidatos",
    detail: `${conFacturas} movimiento(s) conciliado(s) por una persona, ${sinFactura} sin factura; ${aprendidos.length} alias aprendido(s)`,
    status: "ok",
    ms: 0,
  }];
  const resumen = calcularResumen({ cfdis, txns, events, matches, review, findings, llmDisponible: result.resumen.llmDisponible });
  return { result: { ...result, matches, review, findings, trace, resumen }, memoria: mem, aprendidos };
}
