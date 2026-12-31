import { anticiparAprendizaje, sinAutorizar, type PoliticaAprendizaje, type PropuestaAlias } from "./aprendizaje";
import { audit } from "./audit";
import { aprenderAlias, type AliasAprendido, type MemoriaAlias } from "./memoria";
import { actualizarRevision, claveContraparte, cuadraSuma, elegibleParaSuma, MAX_FACTURAS_SUMA, MIN_FACTURAS_SUMA } from "./reconcile";
import { segundaPasada } from "./reproceso";
import { calcularResumen } from "./resumen";
import type { BankTxn, Match, PaymentEvent, ReconciliationResult, ReviewItem, TraceEvent } from "./types";

export { candidatosDe } from "./reconcile";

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
  | "MONTO_NO_CUADRA"
  | "COMBINACION_NO_PERMITIDA"
  | "MOVIMIENTO_RESUELTO";

function seleccionesConFacturas(result: ReconciliationResult, decisiones: DecisionHumana[]) {
  return decisiones.filter((decision) => decision.eventIds.length).map(({ txnId, eventIds }) => ({
    txn: result.txns.find((txn) => txn.id === txnId)!,
    eventIds,
    eventos: eventIds.map((id) => result.events.find((evento) => evento.id === id)!),
  }));
}

/** Sumas de ejemplo de las búsquedas truncadas del movimiento. Vacío si sus opciones son la lista completa. */
export function sugerenciasDe(item: ReviewItem, txnId: string): string[][] {
  const truncadas = item.busquedasTruncadas?.filter((busqueda) => busqueda.txnId === txnId) ?? [];
  return (item.opcionesPorTxn?.[txnId] ?? []).filter((opcion) =>
    opcion.length >= MIN_FACTURAS_SUMA && truncadas.some((busqueda) => opcion.every((id) => busqueda.eventIds.includes(id))));
}

/**
 * La selección es una opción completa del movimiento o, si la búsqueda de esa contraparte quedó truncada,
 * otra suma de sus eventos elegibles. Un grupo histórico no trae opciones y no se restringe.
 */
function combinacionPermitida(item: ReviewItem, txn: BankTxn, eventos: PaymentEvent[]): boolean {
  if (!item.opcionesPorTxn && !item.busquedasTruncadas) return true;
  const ids = eventos.map((evento) => evento.id);
  const listada = item.opcionesPorTxn?.[txn.id]?.some((opcion) => opcion.length === ids.length && ids.every((id) => opcion.includes(id)));
  if (listada) return true;
  if (ids.length < MIN_FACTURAS_SUMA) return false;
  return !!item.busquedasTruncadas?.some((busqueda) =>
    busqueda.txnId === txn.id &&
    ids.every((id) => busqueda.eventIds.includes(id)) &&
    eventos.every((evento) => claveContraparte(evento) === busqueda.contraparte && elegibleParaSuma(evento, txn)));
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

  // Nada se confirma dos veces, venga la asignación anterior de una regla, la IA o una persona.
  if (result.matches.some((match) => movimientos.has(match.txnId))) return "MOVIMIENTO_RESUELTO";

  const eventIds = decisiones.flatMap((decision) => decision.eventIds);
  const candidatos = new Set(item.eventIds);
  if (eventIds.some((id) => !candidatos.has(id))) return "FUERA_DEL_GRUPO";
  if (new Set(eventIds).size !== eventIds.length) return "FACTURA_REPETIDA";
  if (decisiones.some((decision) => decision.eventIds.length > MAX_FACTURAS_SUMA)) return "DEMASIADAS_FACTURAS";
  const asignadas = new Set(result.matches.flatMap((match) => match.eventIds));
  if (eventIds.some((id) => asignadas.has(id))) return "FACTURA_REPETIDA";

  const seleccionadas = seleccionesConFacturas(result, decisiones);
  for (const { txn, eventos } of seleccionadas) {
    const direccion = txn.tipo === "abono" ? "ingreso" : "egreso";
    if (eventos.some((evento) => evento.direccion !== direccion)) return "DIRECCION";
  }
  for (const { txn, eventos } of seleccionadas) {
    const cuadra = eventos.length === 1
      ? Math.abs(Math.round((txn.monto - eventos[0].monto) * 100) / 100) <= Math.max(1, eventos[0].monto * 0.015)
      : cuadraSuma(eventos, txn.monto);
    if (!cuadra) return "MONTO_NO_CUADRA";
  }
  if (seleccionadas.some(({ txn, eventos }) => !combinacionPermitida(item, txn, eventos))) return "COMBINACION_NO_PERMITIDA";
  return null;
}

/**
 * Aplica solo lo que decidió la persona. Es la referencia para medir qué aporta `aplicarRevisionConMemoria`.
 *
 * Sin `aprendizaje` se aprenden todos los alias posibles, como siempre. Con él, los que tienen evidencia en contra
 * (ver aprendizaje.ts) solo se aprenden si están autorizados; los demás van en `noAprendidos`. La conciliación es
 * la misma en ambos casos.
 */
export function aplicarRevision(
  result: ReconciliationResult,
  itemId: string,
  decisiones: DecisionHumana[],
  memoria: MemoriaAlias,
  fecha: string,
  aprendizaje?: PoliticaAprendizaje,
): { result: ReconciliationResult; memoria: MemoriaAlias; aprendidos: AliasAprendido[]; noAprendidos: PropuestaAlias[] } {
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
  const { review, sinAlternativas } = actualizarRevision(
    result.review.filter((grupo) => grupo.id !== itemId),
    { txns, events, matches, resueltos: decisiones.map((decision) => decision.txnId) },
  );
  const findings = audit({ rfc: result.rfcContribuyente, cfdis, txns, events, matches, review });

  const noAprendidos = aprendizaje ? sinAutorizar(anticiparAprendizaje(result, itemId, decisiones, memoria, fecha, aprendizaje.contexto), aprendizaje) : [];
  // Por movimiento y no por alias: si dos movimientos enseñan el mismo, ninguno lo aprende.
  const vetados = new Set(noAprendidos.flatMap((propuesta) => propuesta.decisiones.map((decision) => decision.txnId)));
  const aprendidos: AliasAprendido[] = [];
  let mem = memoria;
  for (const { txn, eventos } of seleccionadas) {
    const evento = eventos[0];
    if (vetados.has(txn.id)) continue;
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
  if (noAprendidos.length)
    trace.push({
      agent: "Revisión humana",
      step: "Confirmar sin recordar",
      detail: `${noAprendidos.length} alias con evidencia en contra no se recordaron: la persona confirmó solo la conciliación`,
      status: "ok",
      ms: 0,
    });
  if (sinAlternativas.length)
    trace.push({
      agent: "Revisión humana",
      step: "Actualizar la cola",
      detail: `${sinAlternativas.length} movimiento(s) salieron de la revisión porque ya no tienen facturas disponibles`,
      status: "aviso",
      ms: 0,
    });
  const resumen = calcularResumen({ cfdis, txns, events, matches, review, findings, llmDisponible: result.resumen.llmDisponible });
  const txnIdsRevisados = [...new Set([...(result.txnIdsRevisados ?? []), ...decisiones.map((decision) => decision.txnId)])];
  return { result: { ...result, matches, review, txnIdsRevisados, findings, trace, resumen }, memoria: mem, aprendidos, noAprendidos };
}

export interface RevisionConMemoria {
  result: ReconciliationResult;
  memoria: MemoriaAlias;
  /** Lo que enseñó la persona. Las asignaciones automáticas no enseñan nada. */
  aprendidos: AliasAprendido[];
  /** Alias con evidencia en contra que la persona no autorizó. No están en `memoria` ni participan en la pasada. */
  noAprendidos: PropuestaAlias[];
  /** Conciliaciones que agregó la segunda pasada: lo único que `result.matches` tiene de más que `aplicarRevision`. */
  automaticasExtra: Match[];
  /** El alias recién aprendido que explica cada una, por id de movimiento. */
  atribuciones: Record<string, AliasAprendido>;
  /** `omitida`: no hubo alias nuevos. `fallida`: se conserva la revisión de la persona, sin cambios automáticos. */
  pasada: "omitida" | "completa" | "fallida";
}

/**
 * Aplica la revisión de la persona y, si enseñó un alias nuevo, busca una sola vez, sin IA, otros movimientos
 * pendientes que ese alias explique. Rechaza la promesa solo si la decisión de la persona no es válida.
 * `aprendizaje` funciona igual que en `aplicarRevision`: sin él se aprende todo.
 */
export async function aplicarRevisionConMemoria(
  result: ReconciliationResult,
  itemId: string,
  decisiones: DecisionHumana[],
  memoria: MemoriaAlias,
  fecha: string,
  aprendizaje?: PoliticaAprendizaje,
): Promise<RevisionConMemoria> {
  const humana = aplicarRevision(result, itemId, decisiones, memoria, fecha, aprendizaje);
  if (!humana.aprendidos.length) return { ...humana, automaticasExtra: [], atribuciones: {}, pasada: "omitida" };
  try {
    const pasada = await segundaPasada(humana.result, { anterior: memoria, actual: humana.memoria, aprendidos: humana.aprendidos });
    return { ...humana, ...pasada, pasada: "completa" };
  } catch {
    const aviso: TraceEvent = {
      agent: "Conciliador",
      step: "Segunda pasada tras la revisión",
      detail: "No se pudo completar la segunda pasada; se conservó la revisión de la persona, sin cambios automáticos",
      status: "aviso",
      ms: 0,
    };
    return { ...humana, result: { ...humana.result, trace: [...humana.result.trace, aviso] }, automaticasExtra: [], atribuciones: {}, pasada: "fallida" };
  }
}
