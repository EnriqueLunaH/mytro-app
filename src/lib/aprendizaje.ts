// Qué alias enseñaría una confirmación y qué evidencia del propio reporte los pone en duda.
//
// Confirmar y aprender son dos decisiones: la persona siempre puede confirmar una conciliación válida, pero un alias
// con evidencia en contra solo se recuerda si además lo autoriza. La evidencia es una señal de precaución, no una
// prueba de error: una misma persona puede pagar por varios clientes.
//
// Todo es local, de solo lectura y determinista. No usa IA ni supone que el alias nuevo es cierto.

import { esTraspasoPropio } from "./audit";
import { contradiccionesDe } from "./evidencia";
import { aprenderAlias, coincide, respaldadaPorAlias, tokensAlias, type AliasAprendido, type MemoriaAlias } from "./memoria";
import {
  buildContrapartes, buscarSuma, candidatosDe, claveContraparte, combinaciones, crearIdentidad, elegibleParaSuma,
  MAX_CANDIDATAS_SUMA, MIN_FACTURAS_SUMA, MIN_SCORE, participantes, scorePair,
} from "./reconcile";
import type { DecisionHumana } from "./revision";
import { PALABRAS_GENERICAS, PALABRAS_SERVICIO } from "./texto";
import type { BankTxn, PaymentEvent, ReconciliationResult, ReviewItem } from "./types";

/**
 * - `contradiccion-directa`: otro movimiento del mismo pagador apunta a otra contraparte que el grupo ofrecía.
 * - `asignacion-competidora`: el alias usa una factura que esa evidencia atribuye a otro movimiento del grupo.
 * - `sin-contradiccion`: no hay evidencia suficiente en contra. No significa que el alias sea correcto.
 */
export type EvidenciaAlias = "contradiccion-directa" | "asignacion-competidora" | "sin-contradiccion";

export interface Duda {
  /** Movimiento del grupo cuyo pagador tiene otra explicación. En una contradicción directa es el del alias. */
  disputado: string;
  /** Movimiento independiente, con ese mismo pagador, que origina la duda. */
  movimiento: string;
  /** Facturas que lo explican y nombre de su contraparte. */
  eventIds: string[];
  contraparte: string;
  /** Facturas de esa contraparte que el grupo ofrecía al movimiento disputado. */
  disputadas: string[];
}

export interface PropuestaAlias {
  alias: AliasAprendido;
  /** Decisiones del grupo que lo enseñan. Casi siempre es una. */
  decisiones: DecisionHumana[];
  evidencia: EvidenciaAlias;
  /** Presente si `evidencia` es una advertencia. */
  duda?: Duda;
  /**
   * Identifica la selección, el contexto y la evidencia que vio la persona. Una autorización es esta huella: si
   * cambia cualquiera de ellos, deja de valer.
   */
  huella: string;
}

export interface PoliticaAprendizaje {
  /** Huellas de las propuestas advertidas que la persona aceptó recordar. */
  autorizaciones: string[];
  /** Distingue las autorizaciones de reportes con memorias distintas. */
  contexto?: string;
}

/**
 * Movimientos independientes de un mismo pagador que se analizan, los más cercanos en fecha. Acota el coste, que es
 * proporcional a ellos; con más, podría quedar evidencia sin ver.
 */
export const MAX_INDEPENDIENTES = 100;

const claveAlias = ({ rfc, tokens }: AliasAprendido) => `${rfc}/${tokens.join(" ")}`;
const advertida = ({ evidencia }: PropuestaAlias) => evidencia !== "sin-contradiccion";

/** Una contraparte que explica un movimiento independiente. */
interface Respaldo {
  contraparte: string;
  nombre: string;
  movimiento: string;
  eventIds: string[];
}

/** Las palabras de la descripción de `t` identifican a alguien: no son solo giros ni conceptos. */
function pagadorDe(t: BankTxn): string[] | null {
  const tokens = tokensAlias(t.descripcion);
  return tokens?.some((p) => !PALABRAS_GENERICAS.has(p) && !PALABRAS_SERVICIO.has(p)) ? tokens : null;
}

/** El banco escribió el mismo pagador. Con una sola palabra en común, no puede haber ninguna otra. */
function mismoPagador(tokens: string[], t: BankTxn): boolean {
  if (tokens.length === 1) return tokensAlias(t.descripcion)?.join(" ") === tokens[0];
  return coincide({ tokens } as AliasAprendido, t.descripcion);
}

const distancia = (a: BankTxn, b: BankTxn) => Math.abs(Date.parse(a.fecha) - Date.parse(b.fecha));

function crearExplicador(result: ReconciliationResult) {
  const { txns, events, matches, cfdis, rfcContribuyente } = result;
  const evById = new Map(events.map((ev) => [ev.id, ev]));
  const matchDe = new Map(matches.map((m) => [m.txnId, m]));
  const consumidas = new Set(matches.flatMap((m) => m.eventIds));
  const revisados = new Set(result.txnIdsRevisados ?? []);
  const libres = events.filter((ev) => !consumidas.has(ev.id));
  const abierto = (t: BankTxn) => !matchDe.has(t.id) && !revisados.has(t.id) && !esTraspasoPropio(t);
  const esPar = (ev: PaymentEvent, t: BankTxn) => (scorePair(ev, t)?.score ?? 0) >= MIN_SCORE;
  // Sin memoria: el alias que se está evaluando no puede servir de evidencia a su favor ni en contra.
  const { contradice, objecion, mencionaAOtra } = crearIdentidad(events, undefined, buildContrapartes(cfdis, rfcContribuyente));

  /** Facturas libres que podrían sumar el movimiento, por contraparte. */
  const sumables = (t: BankTxn) => {
    const grupos = new Map<string, PaymentEvent[]>();
    for (const ev of libres) if (elegibleParaSuma(ev, t)) grupos.set(claveContraparte(ev), [...(grupos.get(claveContraparte(ev)) ?? []), ev]);
    return [...grupos.values()].filter((cands) => cands.length >= MIN_FACTURAS_SUMA);
  };

  /** La única combinación de facturas libres, de cualquier contraparte, que paga el movimiento. `null` si no hay o hay varias. */
  function unica(t: BankTxn): PaymentEvent[] | null {
    const opciones = libres.filter((ev) => esPar(ev, t)).map((ev) => [ev]);
    for (const cands of sumables(t)) {
      if (opciones.length > 1) return null;
      if (cands.length <= MAX_CANDIDATAS_SUMA) opciones.push(...combinaciones(cands, t.monto, 2));
      // Con tantas candidatas no se enumeran las sumas, así que no se puede asegurar que haya una sola.
      else if (buscarSuma(cands, t.monto)) return null;
    }
    return opciones.length === 1 ? opciones[0] : null;
  }

  /** Otro movimiento abierto también podría pagar alguna de esas facturas. */
  const disputadas = (evs: PaymentEvent[], t: BankTxn) =>
    txns.some((otro) => otro.id !== t.id && otro.tipo === t.tipo && abierto(otro) && (
      evs.some((ev) => esPar(ev, otro)) ||
      sumables(otro).some((cands) => cands.some((ev) => evs.includes(ev)) && evs.some((ev) => participantes(cands, otro.monto).has(ev.id)))));

  function explicar(t: BankTxn): Respaldo | null {
    const match = matchDe.get(t.id);
    // Lo que se concilió por un alias solo repite lo que ya se había aprendido.
    if (match && respaldadaPorAlias(match)) return null;
    if (!match && !abierto(t)) return null;
    const evs = match ? match.eventIds.map((id) => evById.get(id)!) : unica(t);
    if (!evs || new Set(evs.map(claveContraparte)).size !== 1) return null;
    if (!match) {
      const exacta = evs.length > 1 || Math.abs(scorePair(evs[0], t)!.diferencia) <= 0.01;
      const enContra = contradiccionesDe(evs, t).length > 0 || evs.some((ev) => contradice(ev, t) || mencionaAOtra(ev, t) || ["otra", "ajeno"].includes(objecion(ev, t) ?? ""));
      if (!exacta || enContra || disputadas(evs, t)) return null;
    }
    return { contraparte: claveContraparte(evs[0]), nombre: evs[0].contraparteNombre, movimiento: t.id, eventIds: evs.map((ev) => ev.id).sort() };
  }

  const calculados = new Map<string, Respaldo | null>();
  return (t: BankTxn): Respaldo | null => {
    if (!calculados.has(t.id)) calculados.set(t.id, explicar(t));
    return calculados.get(t.id)!;
  };
}

/** Dudas sobre las respuestas de un grupo, por movimiento, y movimientos cuya respuesta sí tiene respaldo. */
function analizar(result: ReconciliationResult, item: ReviewItem, decisiones: DecisionHumana[]) {
  const evById = new Map(result.events.map((ev) => [ev.id, ev]));
  const explicar = crearExplicador(result);
  const dudas: Duda[] = [];
  const respaldados = new Set<string>();
  for (const { txnId, eventIds } of decisiones) {
    const txn = result.txns.find((t) => t.id === txnId)!;
    const tokens = pagadorDe(txn);
    if (!tokens) continue;
    // Los demás movimientos del grupo dependen de la misma respuesta: no son evidencia independiente.
    const respaldos = result.txns
      .filter((t) => t.tipo === txn.tipo && !item.txnIds.includes(t.id) && mismoPagador(tokens, t))
      .sort((a, b) => distancia(a, txn) - distancia(b, txn) || a.fecha.localeCompare(b.fecha) || a.id.localeCompare(b.id))
      .slice(0, MAX_INDEPENDIENTES)
      .flatMap((t) => explicar(t) ?? []);
    const elegidas = new Set(eventIds.map((id) => claveContraparte(evById.get(id)!)));
    if (respaldos.some((r) => elegidas.has(r.contraparte))) {
      respaldados.add(txnId);
      continue;
    }
    const candidatos = candidatosDe(item, txnId);
    for (const { contraparte, nombre, movimiento, eventIds: explican } of respaldos) {
      // Que el pagador tenga otro cliente no basta: ese cliente también tenía que ser una opción aquí.
      const disputadas = candidatos.filter((id) => claveContraparte(evById.get(id)!) === contraparte).sort();
      if (!disputadas.length) continue;
      dudas.push({ disputado: txnId, movimiento, eventIds: explican, contraparte: nombre, disputadas });
      break;
    }
  }
  return { dudas, respaldados };
}

/**
 * Alias que enseñaría confirmar un grupo, cada uno con su evidencia. Supone que `decisiones` ya pasó
 * `validarRevision`. No modifica nada y da el mismo resultado para la misma entrada.
 */
export function anticiparAprendizaje(
  result: ReconciliationResult,
  itemId: string,
  decisiones: DecisionHumana[],
  memoria: MemoriaAlias,
  fecha: string,
  contexto = "",
): PropuestaAlias[] {
  const item = result.review.find((grupo) => grupo.id === itemId);
  if (!item) return [];
  const porAlias = new Map<string, { alias: AliasAprendido; decisiones: DecisionHumana[] }>();
  for (const decision of decisiones) {
    const alias = aliasDe(result, decision, memoria, fecha);
    if (!alias) continue;
    const previa = porAlias.get(claveAlias(alias));
    if (previa) previa.decisiones.push(decision);
    else porAlias.set(claveAlias(alias), { alias, decisiones: [decision] });
  }
  if (!porAlias.size) return [];

  const { dudas, respaldados } = analizar(result, item, decisiones);
  return [...porAlias.values()].map(({ alias, decisiones: suyas }): PropuestaAlias => {
    const directa = dudas.find((d) => suyas.some(({ txnId }) => txnId === d.disputado));
    const duda = directa ?? dudas.find((d) => suyas.some(({ txnId, eventIds }) => !respaldados.has(txnId) && eventIds.some((id) => d.disputadas.includes(id))));
    const evidencia = directa ? "contradiccion-directa" : duda ? "asignacion-competidora" : "sin-contradiccion";
    const seleccion = suyas.map(({ txnId, eventIds }) => [txnId, ...[...eventIds].sort()]).sort();
    const huella = JSON.stringify([contexto, result.rfcContribuyente, result.periodo, itemId, seleccion, claveAlias(alias), evidencia, duda ?? null]);
    return { alias, decisiones: suyas, evidencia, ...(duda ? { duda } : {}), huella };
  });
}

/** El alias nuevo que enseña una decisión, si paga facturas de una sola contraparte que la descripción no nombra. */
function aliasDe(result: ReconciliationResult, { txnId, eventIds }: DecisionHumana, memoria: MemoriaAlias, fecha: string): AliasAprendido | null {
  const eventos = eventIds.map((id) => result.events.find((ev) => ev.id === id)!);
  if (!eventos.length || eventos.some((ev) => ev.contraparteRfc !== eventos[0].contraparteRfc)) return null;
  const txn = result.txns.find((t) => t.id === txnId)!;
  return aprenderAlias(memoria, { txn, evento: eventos[0], periodo: result.periodo, fecha }).aprendido;
}

/**
 * Propuestas que no se deben aprender: tienen una advertencia y ninguna autorización vigente. Las autorizaciones que
 * no corresponden a una propuesta actual se ignoran.
 */
export function sinAutorizar(propuestas: PropuestaAlias[], { autorizaciones }: PoliticaAprendizaje): PropuestaAlias[] {
  return propuestas.filter((p) => advertida(p) && !autorizaciones.includes(p.huella));
}

export { advertida };
