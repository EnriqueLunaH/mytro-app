// Agente 4 — Auditor. Reglas fiscales deterministas sobre el resultado de la conciliación.
// Cada hallazgo apunta a un CFDI o a un movimiento concreto para que sea verificable.

import type { BankTxn, Cfdi, Finding, Match, PaymentEvent, ReviewItem } from "./types";

/** Movimientos que por naturaleza no llevan CFDI de un tercero. */
const NO_REQUIERE_CFDI: { re: RegExp; motivo: string }[] = [
  { re: /\bCOMISION\b|\bIVA COMISION\b|\bANUALIDAD\b/, motivo: "comisión bancaria (el estado de cuenta es el comprobante)" },
  { re: /\bINTERES(ES)?\b|\bISR RETENIDO\b/, motivo: "intereses o retenciones del banco" },
  { re: /\bRETIRO (DE )?(CAJERO|EFECTIVO)\b|\bRETIRO ATM\b/, motivo: "retiro de efectivo propio" },
  { re: /\bPAGO (A )?TARJETA\b|\bPAGO TDC\b/, motivo: "pago de tarjeta de crédito propia (los gastos se facturan por separado)" },
];

const normalizar = (s: string) => s.toUpperCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");

/** Traspaso inequívoco entre cuentas del contribuyente: ni paga facturas ni necesita una. */
export function esTraspasoPropio(t: BankTxn): boolean {
  const desc = normalizar(t.descripcion);
  // "Traspaso entre cuentas de terceros" sí puede pagar una factura.
  return /\bTRASPASO (ENTRE )?CUENTAS\b|\bTRASPASO PROPIO\b/.test(desc) && !/\bTERCEROS?\b/.test(desc);
}

export function noRequiereCfdi(t: BankTxn): string | null {
  if (esTraspasoPropio(t)) return "traspaso entre cuentas propias";
  const desc = normalizar(t.descripcion);
  return NO_REQUIERE_CFDI.find((r) => r.re.test(desc))?.motivo ?? null;
}

const fmt = (n: number) => `$${n.toLocaleString("es-MX", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const nombreCfdi = (c: Cfdi) => (c.folio ? (c.serie && !c.folio.startsWith(c.serie) ? c.serie + c.folio : c.folio) : c.uuid.slice(0, 8));

export function audit(args: { rfc: string; cfdis: Cfdi[]; txns: BankTxn[]; events: PaymentEvent[]; matches: Match[]; review: ReviewItem[] }): Finding[] {
  const { rfc, cfdis, txns, events, matches, review } = args;
  const findings: Finding[] = [];
  const cfdiByUuid = new Map(cfdis.map((c) => [c.uuid, c]));
  const evById = new Map(events.map((e) => [e.id, e]));
  const matchedTx = new Set(matches.map((m) => m.txnId));
  const matchedEv = new Set(matches.flatMap((m) => m.eventIds));
  const inReviewTx = new Set(review.flatMap((r) => r.txnIds));
  const inReviewEv = new Set(review.flatMap((r) => r.eventIds));

  // Movimientos sin soporte
  for (const t of txns) {
    if (matchedTx.has(t.id) || inReviewTx.has(t.id) || noRequiereCfdi(t)) continue;
    if (t.tipo === "cargo")
      findings.push({ code: "GASTO_SIN_CFDI", severidad: "alta", titulo: "Gasto sin factura", detalle: `"${t.descripcion}" por ${fmt(t.monto)} no tiene CFDI. Si es un gasto del negocio, pide la factura al proveedor; sin ella no es deducible.`, txnId: t.id, monto: t.monto });
    else
      findings.push({ code: "INGRESO_SIN_CFDI", severidad: "alta", titulo: "Ingreso sin factura", detalle: `"${t.descripcion}" por ${fmt(t.monto)} no corresponde a ningún CFDI emitido. Si es un cobro, debes facturarlo; si es un préstamo o aportación, documéntalo.`, txnId: t.id, monto: t.monto });
  }

  // Facturas y eventos
  for (const ev of events) {
    const c = cfdiByUuid.get(ev.sourceUuid)!;
    const matched = matchedEv.has(ev.id);
    if (!matched && !inReviewEv.has(ev.id) && ev.kind === "PUE")
      findings.push({
        code: "CFDI_SIN_PAGO",
        severidad: "media",
        titulo: ev.direccion === "ingreso" ? "Factura PUE sin cobro en el banco" : "Factura PUE sin pago en el banco",
        detalle: `${nombreCfdi(c)} (${ev.contraparteNombre}) por ${fmt(ev.monto)} se emitió como Pago en Una Exhibición, pero no aparece en el estado de cuenta. Si se paga en otro mes, debió emitirse como PPD con complemento de pago.`,
        cfdiUuid: c.uuid,
        monto: ev.monto,
      });
    if (matched && ev.kind === "PPD")
      findings.push({
        code: "PPD_SIN_COMPLEMENTO",
        severidad: "alta",
        titulo: "Factura PPD pagada sin complemento de pago",
        detalle:
          ev.direccion === "ingreso"
            ? `${nombreCfdi(c)} (${ev.contraparteNombre}) por ${fmt(ev.monto)} ya se cobró, pero no hay complemento de pago. Debes emitirlo a más tardar el día 5 del mes siguiente al cobro.`
            : `${nombreCfdi(c)} de ${ev.contraparteNombre} ya se pagó, pero el proveedor no ha emitido el complemento de pago. Sin él, el IVA no es acreditable.`,
        cfdiUuid: c.uuid,
        monto: ev.monto,
      });
  }

  for (const m of matches) {
    const t = txns.find((x) => x.id === m.txnId)!;
    for (const id of m.eventIds) {
      const ev = evById.get(id)!;
      if (ev.kind === "PUE" && ev.fecha.slice(0, 7) !== t.fecha.slice(0, 7))
        findings.push({ code: "PUE_PAGADO_OTRO_MES", severidad: "media", titulo: "Factura PUE pagada en otro mes", detalle: `${nombreCfdi(cfdiByUuid.get(ev.sourceUuid)!)} se emitió en ${ev.fecha.slice(0, 7)} como PUE, pero se pagó el ${t.fecha}. Debió ser PPD con complemento de pago.`, cfdiUuid: ev.sourceUuid, txnId: t.id });
    }
    if (Math.abs(m.diferencia) > 0.01)
      findings.push({ code: "DIFERENCIA_MONTO", severidad: "baja", titulo: "Diferencia entre factura y movimiento", detalle: `"${t.descripcion}" difiere en ${fmt(Math.abs(m.diferencia))} del total facturado. Revisa si es una comisión, propina o un error de captura.`, txnId: t.id, monto: m.diferencia });
  }

  // Reglas sobre facturas de gasto
  for (const c of cfdis) {
    if (c.tipo !== "I" || c.emisor.rfc === rfc) continue;
    if (c.receptor.rfc !== rfc)
      findings.push({ code: "CFDI_AJENO", severidad: "alta", titulo: "Factura de gasto a otro RFC", detalle: `${nombreCfdi(c)} de ${c.emisor.nombre} está emitida a ${c.receptor.rfc}${c.receptor.rfc === "XAXX010101000" ? " (público en general)" : ""}, no a tu RFC. No es deducible: pide al proveedor que la cancele y la reexpida.`, cfdiUuid: c.uuid, monto: c.total });
    if (c.formaPago === "01" && c.total > 2000)
      findings.push({ code: "EFECTIVO_MAYOR_2000", severidad: "alta", titulo: "Gasto mayor a $2,000 pagado en efectivo", detalle: `${nombreCfdi(c)} de ${c.emisor.nombre} por ${fmt(c.total)} se pagó en efectivo. Los gastos mayores a $2,000 deben pagarse por transferencia, cheque o tarjeta para ser deducibles (LISR art. 27, fr. III).`, cfdiUuid: c.uuid, monto: c.total });
    if (c.receptor.usoCfdi === "S01")
      findings.push({ code: "USO_SIN_EFECTOS_FISCALES", severidad: "media", titulo: "Factura con uso “Sin efectos fiscales”", detalle: `${nombreCfdi(c)} de ${c.emisor.nombre} tiene UsoCFDI S01, así que no es deducible. Si fue un gasto del negocio, pide que la reexpidan con G03 (gastos en general).`, cfdiUuid: c.uuid, monto: c.total });
  }

  const order = { alta: 0, media: 1, baja: 2 };
  return findings.sort((a, b) => order[a.severidad] - order[b.severidad]);
}
