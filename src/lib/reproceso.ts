// Segunda pasada: después de que una persona confirma un grupo, busca otros movimientos del mismo reporte que
// solo explica el alias que acaba de enseñar. Es local y determinista: no usa IA ni llama al servidor.
//
// Aplica las reglas de reconcile.ts en su modo más estricto. Lo que ya se decidió o espera en otro grupo no se
// toca, pero sigue compitiendo: así una asociación no parece única solo porque se ocultó a su rival.

import { audit } from "./audit";
import { coincide, rfcPorAlias, type AliasAprendido, type MemoriaAlias } from "./memoria";
import { buildContrapartes, cuadraSuma, MAX_FACTURAS_SUMA, reconcile } from "./reconcile";
import { calcularResumen } from "./resumen";
import type { BankTxn, Match, ReconciliationResult, ReviewItem } from "./types";

interface Aprendizaje {
  /** Memoria antes y después de la confirmación. */
  anterior: MemoriaAlias;
  actual: MemoriaAlias;
  aprendidos: AliasAprendido[];
}

export interface SegundaPasada {
  result: ReconciliationResult;
  automaticasExtra: Match[];
  /** El alias recién aprendido que explica cada conciliación, por id de movimiento. */
  atribuciones: Record<string, AliasAprendido>;
}

/** Todas las facturas que un grupo ofrece o puede volver a ofrecer (ver actualizarRevision). */
const reservadasPor = (item: ReviewItem): string[] => [
  ...item.eventIds,
  ...Object.values(item.opcionesPorTxn ?? {}).flat(2),
  ...(item.busquedasTruncadas ?? []).flatMap((b) => b.eventIds),
  ...(item.desplazadas ?? []).flatMap((d) => [...d.preferidas, ...d.opciones.flat(), ...(d.eventIds ?? [])]),
];

/** El alias recién aprendido que reconoce al movimiento, si antes no lo reconocía ninguno. */
function aliasNuevoDe(txn: BankTxn, { anterior, actual, aprendidos }: Aprendizaje): AliasAprendido | undefined {
  if (anterior.alias.some((alias) => coincide(alias, txn.descripcion))) return undefined;
  const reconocido = rfcPorAlias(actual, txn.descripcion);
  return aprendidos.find((alias) => alias.rfc === reconocido?.rfc && alias.tokens.join(" ") === reconocido.tokens.join(" "));
}

/** En este reporte ya hay un pago con esas mismas palabras para otro cliente: el alias no distingue a uno solo. */
function desmentido(alias: AliasAprendido, { matches, txns, events }: ReconciliationResult): boolean {
  return matches.some((m) =>
    coincide(alias, txns.find((t) => t.id === m.txnId)!.descripcion) &&
    m.eventIds.some((id) => events.find((ev) => ev.id === id)!.contraparteRfc !== alias.rfc));
}

/** Movimientos sueltos (sin conciliar, decidir ni revisar) que un alias nuevo y sin contradicciones reconoce. */
function buscarCandidatos(result: ReconciliationResult, aprendizaje: Aprendizaje): Map<string, AliasAprendido> {
  const cerrados = new Set([
    ...result.matches.map((m) => m.txnId),
    ...result.review.flatMap((item) => item.txnIds),
    ...(result.txnIdsRevisados ?? []),
  ]);
  const utiles = aprendizaje.aprendidos.filter((alias) => !desmentido(alias, result));
  return new Map(result.txns.flatMap((txn): [string, AliasAprendido][] => {
    if (cerrados.has(txn.id)) return [];
    const alias = aliasNuevoDe(txn, aprendizaje);
    return alias && utiles.includes(alias) ? [[txn.id, alias]] : [];
  }));
}

/** Última comprobación, independiente de las reglas que propusieron las asignaciones. Una falla descarta la pasada. */
function comprobar(result: ReconciliationResult, extra: Match[], candidatos: Map<string, AliasAprendido>) {
  const usados = new Set(result.matches.flatMap((m) => m.eventIds));
  const movimientos = new Set<string>();
  for (const { txnId, eventIds } of extra) {
    const txn = result.txns.find((t) => t.id === txnId)!;
    const eventos = eventIds.map((id) => result.events.find((ev) => ev.id === id)!);
    const direccion = txn.tipo === "abono" ? "ingreso" : "egreso";
    const valida =
      !movimientos.has(txnId) &&
      eventIds.length >= 1 && eventIds.length <= MAX_FACTURAS_SUMA &&
      eventos.every((ev) => ev.direccion === direccion && ev.contraparteRfc === candidatos.get(txnId)!.rfc) &&
      cuadraSuma(eventos, txn.monto);
    movimientos.add(txnId);
    for (const id of eventIds) {
      if (!valida || usados.has(id)) throw new Error(`La segunda pasada propuso una asignación incoherente para ${txnId}`);
      usados.add(id);
    }
  }
}

/** `result` ya incluye la decisión de la persona. No lo modifica. */
export async function segundaPasada(result: ReconciliationResult, aprendizaje: Aprendizaje): Promise<SegundaPasada> {
  const sinCambios: SegundaPasada = { result, automaticasExtra: [], atribuciones: {} };
  const candidatos = buscarCandidatos(result, aprendizaje);
  if (!candidatos.size) return sinCambios;

  const { cfdis, txns, events, review, rfcContribuyente: rfc } = result;
  const conciliados = new Set(result.matches.map((m) => m.txnId));
  const consumidas = new Set(result.matches.flatMap((m) => m.eventIds));
  const reservadas = new Set(review.flatMap(reservadasPor));
  const { matches: propuestas } = await reconcile(
    events.filter((ev) => !consumidas.has(ev.id)),
    txns.filter((t) => !conciliados.has(t.id)),
    undefined,
    aprendizaje.actual,
    buildContrapartes(cfdis, rfc),
    { soloIndiscutibles: true },
  );

  const automaticasExtra = propuestas.flatMap((m): Match[] => {
    const alias = candidatos.get(m.txnId);
    // Sin esta razón, la contraparte se reconoció por otra vía y la asignación no se debe a lo recién aprendido.
    const porAlias = !!alias && m.razones.includes(`contraparte reconocida por un alias aprendido (${alias.tokens.join(" ")})`);
    if (!porAlias || m.eventIds.some((id) => reservadas.has(id))) return [];
    return [{ ...m, razones: [...m.razones, "resuelto en la segunda pasada, tras la confirmación de una persona"] }];
  });
  if (!automaticasExtra.length) return sinCambios;
  comprobar(result, automaticasExtra, candidatos);

  // La cola no cambia: ninguna asignación usa un movimiento o una factura de otro grupo.
  const matches = [...result.matches, ...automaticasExtra];
  const findings = audit({ rfc, cfdis, txns, events, matches, review });
  const folio = (id: string) => {
    const ev = events.find((e) => e.id === id)!;
    return ev.folio ?? ev.sourceUuid.slice(0, 8);
  };
  const cambios = automaticasExtra.map((m) => `${m.txnId} → ${m.eventIds.map(folio).join(" + ")}`).join("; ");
  return {
    result: {
      ...result,
      matches,
      findings,
      trace: [...result.trace, {
        agent: "Conciliador",
        step: "Segunda pasada tras la revisión",
        detail: `${automaticasExtra.length} movimiento(s) más conciliado(s) con lo que se acaba de aprender: ${cambios}`,
        status: "ok",
        ms: 0,
      }],
      resumen: calcularResumen({ cfdis, txns, events, matches, review, findings, llmDisponible: result.resumen.llmDisponible }),
    },
    automaticasExtra,
    atribuciones: Object.fromEntries(automaticasExtra.map((m) => [m.txnId, candidatos.get(m.txnId)!])),
  };
}
