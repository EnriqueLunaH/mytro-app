// Agente 3 — Conciliador. Reglas deterministas primero; los empates reales se delegan
// a un "resolutor" (Claude) o a la cola de revisión humana. Nunca se adivina.

import { rfcPorAlias, type MemoriaAlias } from "./memoria";
import { clean, nameScore } from "./texto";
import type { BankTxn, Cfdi, Match, PaymentEvent, ReviewItem } from "./types";

export { nameScore } from "./texto";

// ---------------------------------------------------------------------------
// Eventos de pago esperados a partir de los CFDI
// ---------------------------------------------------------------------------

export function buildPaymentEvents(cfdis: Cfdi[], rfc: string): PaymentEvent[] {
  const coveredByComplemento = new Set<string>();
  for (const c of cfdis) if (c.tipo === "P") for (const p of c.pagos) for (const d of p.documentos) coveredByComplemento.add(d.uuid);

  const events: PaymentEvent[] = [];
  for (const c of cfdis) {
    const esIngreso = c.emisor.rfc === rfc;
    const contraparte = esIngreso ? c.receptor : c.emisor;
    const base = {
      direccion: esIngreso ? ("ingreso" as const) : ("egreso" as const),
      contraparteRfc: contraparte.rfc,
      contraparteNombre: contraparte.nombre,
      sourceUuid: c.uuid,
    };
    if (c.tipo === "I") {
      if (c.formaPago === "01") continue; // pagado en efectivo: no se espera en el banco
      if (c.metodoPago === "PPD" && coveredByComplemento.has(c.uuid)) continue; // lo cubre el complemento
      events.push({
        ...base,
        id: `ev-${c.uuid.slice(0, 8)}`,
        kind: c.metodoPago === "PPD" ? "PPD" : "PUE",
        monto: c.total,
        fecha: c.fecha,
        cfdiUuids: [c.uuid],
        folio: c.folio,
        concepto: c.conceptos.join("; "),
      });
    } else if (c.tipo === "P") {
      c.pagos.forEach((p, i) =>
        events.push({
          ...base,
          id: `ev-${c.uuid.slice(0, 8)}-${i + 1}`,
          kind: "PAGO",
          monto: p.monto,
          fecha: p.fechaPago,
          cfdiUuids: p.documentos.map((d) => d.uuid),
          folio: c.folio,
          concepto: `Complemento de pago de ${p.documentos.length} factura(s)`,
        }),
      );
    }
  }
  return events;
}

// ---------------------------------------------------------------------------
// Puntaje de un par (evento, movimiento)
// ---------------------------------------------------------------------------

export function daysBetween(fromIso: string, toIso: string): number {
  return Math.round((Date.parse(toIso) - Date.parse(fromIso)) / 86_400_000);
}

export interface PairScore {
  eventId: string;
  txnId: string;
  score: number;
  diferencia: number;
  razones: string[];
  alias?: string;
}

export function scorePair(ev: PaymentEvent, t: BankTxn, memoria?: MemoriaAlias): PairScore | null {
  const dirOk = (ev.direccion === "ingreso" && t.tipo === "abono") || (ev.direccion === "egreso" && t.tipo === "cargo");
  if (!dirOk) return null;

  const diferencia = Math.round((t.monto - ev.monto) * 100) / 100;
  const absDiff = Math.abs(diferencia);
  let amount: number;
  if (absDiff <= 0.01) amount = 1;
  else if (absDiff <= Math.max(1, ev.monto * 0.015)) amount = 0.6;
  else return null;

  const d = daysBetween(ev.fecha, t.fecha);
  let date: number;
  if (ev.kind === "PAGO") date = Math.abs(d) <= 3 ? 1 : Math.abs(d) <= 10 ? 0.5 : 0.1;
  else if (d < -5) date = 0;
  else if (d < 0) date = 0.8;
  else if (d <= 7) date = 1;
  else if (d <= 30) date = 0.7;
  else if (d <= 60) date = 0.4;
  else date = 0.1;

  let name = nameScore(ev.contraparteNombre, ev.contraparteRfc, t.descripcion);
  let alias: string | undefined;
  if (memoria && name < 1) {
    const a = rfcPorAlias(memoria, t.descripcion);
    if (a && a.rfc === ev.contraparteRfc) {
      name = 1;
      alias = a.tokens.join(" ");
    }
  }
  const folioNum = ev.folio?.match(/\d{3,}/)?.[0];
  const folioHit = !!folioNum && clean(t.descripcion).includes(folioNum);
  if (folioHit) name = Math.min(1, name + 0.5);

  const score = 0.5 * amount + 0.25 * date + 0.25 * name;
  const razones = [
    absDiff <= 0.01 ? "monto exacto" : `diferencia de $${absDiff.toFixed(2)}`,
    d === 0 ? "misma fecha" : `${Math.abs(d)} día(s) ${d >= 0 ? "después" : "antes"} de la ${ev.kind === "PAGO" ? "fecha de pago" : "factura"}`,
    alias !== undefined ? `contraparte reconocida por un alias aprendido (${alias})` : name >= 0.5 ? "contraparte reconocida en la descripción" : name > 0 ? "contraparte parcialmente reconocida" : "contraparte no aparece en la descripción",
  ];
  if (folioHit) razones.push(`folio ${folioNum} en la descripción`);
  return { eventId: ev.id, txnId: t.id, score: Math.round(score * 1000) / 1000, diferencia, razones, ...(alias !== undefined ? { alias } : {}) };
}

// ---------------------------------------------------------------------------
// Resolución de empates (Claude o revisión humana)
// ---------------------------------------------------------------------------

export interface AmbiguousGroup {
  events: PaymentEvent[];
  txns: BankTxn[];
  pairs: PairScore[];
}

export interface ResolverDecision {
  txnId: string;
  eventId: string;
  confidence: number;
  razon: string;
}

export type Resolver = (group: AmbiguousGroup) => Promise<ResolverDecision[]>;

export const RESOLVER_MIN_CONFIDENCE = 0.75;

// ---------------------------------------------------------------------------
// Conciliación
// ---------------------------------------------------------------------------

export interface ReconcileOutput {
  matches: Match[];
  review: ReviewItem[];
  stats: { exactos: number; sumas: number; grupos: number; resueltosIa: number; aRevision: number; porAlias: number };
}

const TIE_MARGIN = 0.08;
export const RESOLVER_CONCURRENCY = 4;

/** Promise.all con a lo más `limit` tareas a la vez; conserva el orden de los resultados. */
export async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}
const MIN_SCORE = 0.6;

export async function reconcile(events: PaymentEvent[], txns: BankTxn[], resolver?: Resolver, memoria?: MemoriaAlias): Promise<ReconcileOutput> {
  const evById = new Map(events.map((e) => [e.id, e]));
  const txById = new Map(txns.map((t) => [t.id, t]));
  const usedEv = new Set<string>();
  const usedTx = new Set<string>();
  const matches: Match[] = [];
  const review: ReviewItem[] = [];
  const stats = { exactos: 0, sumas: 0, grupos: 0, resueltosIa: 0, aRevision: 0, porAlias: 0 };

  const allPairs: PairScore[] = [];
  for (const ev of events)
    for (const t of txns) {
      const p = scorePair(ev, t, memoria);
      if (p && p.score >= MIN_SCORE) allPairs.push(p);
    }
  const freePairs = () => allPairs.filter((p) => !usedEv.has(p.eventId) && !usedTx.has(p.txnId));

  // Paso 1: "mejor mutuo" con margen claro sobre la segunda opción.
  for (let changed = true; changed; ) {
    changed = false;
    const pairs = freePairs();
    for (const p of [...pairs].sort((a, b) => b.score - a.score)) {
      if (usedEv.has(p.eventId) || usedTx.has(p.txnId)) continue;
      const rivals = pairs.filter((q) => q !== p && !usedEv.has(q.eventId) && !usedTx.has(q.txnId) && (q.eventId === p.eventId || q.txnId === p.txnId));
      if (rivals.some((q) => q.score > p.score - TIE_MARGIN)) continue;
      usedEv.add(p.eventId);
      usedTx.add(p.txnId);
      matches.push({ txnId: p.txnId, eventIds: [p.eventId], method: "exacto", confidence: Math.min(0.99, p.score), diferencia: p.diferencia, razones: p.razones });
      stats.exactos++;
      if (p.alias !== undefined) stats.porAlias++;
      changed = true;
    }
  }

  // Paso 2: un movimiento que paga varias facturas de la misma contraparte (suma exacta).
  for (const t of txns) {
    if (usedTx.has(t.id) || freePairs().some((p) => p.txnId === t.id)) continue;
    const alias = memoria ? rfcPorAlias(memoria, t.descripcion) : null;
    const rfcAlias = alias?.rfc ?? null;
    const cands = events.filter((ev) => {
      if (usedEv.has(ev.id) || ev.kind === "PAGO") return false;
      if ((ev.direccion === "ingreso") !== (t.tipo === "abono")) return false;
      const d = daysBetween(ev.fecha, t.fecha);
      return d >= -5 && d <= 60 && (nameScore(ev.contraparteNombre, ev.contraparteRfc, t.descripcion) >= 0.5 || ev.contraparteRfc === rfcAlias);
    });
    if (cands.length < 2 || cands.length > 14) continue;
    const found: PaymentEvent[][] = [];
    const walk = (start: number, chosen: PaymentEvent[], sum: number) => {
      if (chosen.length >= 2 && Math.abs(sum - t.monto) <= 0.01) found.push([...chosen]);
      if (chosen.length === 4 || found.length > 1) return;
      for (let i = start; i < cands.length; i++) {
        if (sum + cands[i].monto > t.monto + 0.01) continue;
        chosen.push(cands[i]);
        walk(i + 1, chosen, sum + cands[i].monto);
        chosen.pop();
      }
    };
    walk(0, [], 0);
    if (found.length === 1) {
      const combo = found[0];
      const razonContraparte = alias && combo.some((ev) => nameScore(ev.contraparteNombre, ev.contraparteRfc, t.descripcion) < 0.5)
        ? `contraparte reconocida por un alias aprendido (${alias.tokens.join(" ")})`
        : null;
      combo.forEach((ev) => usedEv.add(ev.id));
      usedTx.add(t.id);
      matches.push({
        txnId: t.id,
        eventIds: combo.map((e) => e.id),
        method: "suma",
        confidence: 0.9,
        diferencia: 0,
        razones: [`un solo movimiento paga ${combo.length} facturas (${combo.map((e) => e.folio ?? e.id).join(" + ")})`, razonContraparte ?? "contraparte reconocida en la descripción"],
      });
      stats.sumas++;
      if (razonContraparte) stats.porAlias++;
    } else if (found.length > 1) {
      usedTx.add(t.id);
      review.push({ id: `rev-${t.id}`, motivo: "Varias combinaciones de facturas suman el mismo monto", txnIds: [t.id], eventIds: [...new Set(found.flat().map((e) => e.id))] });
      stats.aRevision++;
    }
  }

  // Paso 3: empates reales -> grupos conectados -> resolutor IA o revisión humana.
  const pending = freePairs();
  const groups: AmbiguousGroup[] = [];
  const seenTx = new Set<string>();
  for (const start of pending) {
    if (seenTx.has(start.txnId)) continue;
    const gEv = new Set<string>();
    const gTx = new Set<string>([start.txnId]);
    for (let grew = true; grew; ) {
      grew = false;
      for (const p of pending)
        if ((gTx.has(p.txnId) || gEv.has(p.eventId)) && !(gTx.has(p.txnId) && gEv.has(p.eventId))) {
          if (!gTx.has(p.txnId)) gTx.add(p.txnId);
          if (!gEv.has(p.eventId)) gEv.add(p.eventId);
          grew = true;
        }
    }
    gTx.forEach((id) => seenTx.add(id));
    groups.push({
      events: [...gEv].map((id) => evById.get(id)!),
      txns: [...gTx].map((id) => txById.get(id)!),
      pairs: pending.filter((p) => gTx.has(p.txnId)),
    });
  }

  // Los grupos no comparten movimientos ni facturas, así que se consultan en paralelo
  // (con tope para no disparar el límite de peticiones) y se aplican en orden fijo.
  const outcomes = await mapLimit(groups, RESOLVER_CONCURRENCY, async (g) => {
    if (!resolver) return { decisions: [] as ResolverDecision[] };
    try {
      return { decisions: await resolver(g) };
    } catch (e) {
      return { decisions: [] as ResolverDecision[], error: (e as Error).message };
    }
  });

  for (const [gi, g] of groups.entries()) {
    stats.grupos++;
    const { decisions, error } = outcomes[gi];
    const allowed = new Set(g.pairs.map((p) => `${p.txnId}|${p.eventId}`));
    for (const d of decisions.sort((a, b) => b.confidence - a.confidence)) {
      if (d.confidence < RESOLVER_MIN_CONFIDENCE || !allowed.has(`${d.txnId}|${d.eventId}`)) continue;
      if (usedTx.has(d.txnId) || usedEv.has(d.eventId)) continue;
      const p = g.pairs.find((x) => x.txnId === d.txnId && x.eventId === d.eventId)!;
      usedTx.add(d.txnId);
      usedEv.add(d.eventId);
      matches.push({ txnId: d.txnId, eventIds: [d.eventId], method: "llm", confidence: d.confidence, diferencia: p.diferencia, razones: [...p.razones, `IA: ${d.razon}`] });
      stats.resueltosIa++;
      if (p.alias !== undefined) stats.porAlias++;
    }
    const leftTx = g.txns.filter((t) => !usedTx.has(t.id));
    const leftEv = g.events.filter((e) => !usedEv.has(e.id));
    if (leftTx.length && leftEv.length) {
      leftTx.forEach((t) => usedTx.add(t.id));
      leftEv.forEach((e) => usedEv.add(e.id));
      review.push({
        id: `rev-${leftTx[0].id}`,
        motivo: resolver
          ? error
            ? `Empate entre candidatos; el resolutor IA falló (${error})`
            : "Empate entre candidatos; la IA no alcanzó la confianza mínima"
          : "Empate entre candidatos con el mismo monto (IA no disponible)",
        txnIds: leftTx.map((t) => t.id),
        eventIds: leftEv.map((e) => e.id),
        sugerencia: decisions.length ? decisions.map((d) => `${d.txnId} → ${d.eventId} (${Math.round(d.confidence * 100)} %): ${d.razon}`).join(" · ") : undefined,
      });
      stats.aRevision++;
    }
  }

  return { matches, review, stats };
}
