// Caso de la tarea 017: dos complementos que solo dicen «Pago», del mismo cliente, importe y día. Lo que el banco escribe
// está en las facturas que liquidan. Lo comparten las pruebas de la 017 y la 017-A.

import { createHash } from "node:crypto";
import { assembleDataset, type InvoiceSpec, type PagoSpec, type SampleDataset, type TxnSpec } from "../sample";

export const NORTE = { rfc: "CNO150312KP4", nombre: "COMERCIALIZADORA DEL NORTE SA DE CV" };
export const BANCO = "SPEI RECIBIDO COMERCIALIZADORA DEL NORTE";
export const TOTAL = 5800;

export const factura = (folio: string, concepto: string, o: Partial<InvoiceSpec> = {}): InvoiceSpec => ({
  key: folio, folio, fecha: "2026-11-10", direccion: "ingreso", contraparte: NORTE, concepto, total: TOTAL, metodoPago: "PPD", formaPago: "99", ...o,
});
/** `folio` es solo el número: el generador agrega la serie P. */
export const complemento = (folio: string, paga: string, o: Partial<PagoSpec> = {}): PagoSpec => ({
  key: `P${folio}`, folio, fecha: "2026-11-25", fechaPago: "2026-11-25", contraparte: NORTE, documentos: [{ invoiceKey: paga, monto: TOTAL }], ...o,
});
export const abono = (key: string, pista: string, o: Partial<TxnSpec> = {}): TxnSpec => ({
  key, fecha: "2026-11-25", descripcion: `${BANCO} ${pista}`.trim(), tipo: "abono", monto: TOTAL, ...o,
});

export interface PartesComplementos {
  invoices?: InvoiceSpec[];
  pagos?: PagoSpec[];
  txns?: TxnSpec[];
  matches?: Record<string, string[]>;
}

/**
 * UUID válido y estable de una clave. `fakeUuid` los genera mal formados, y corregirlo cambiaría las huellas de los datos
 * históricos.
 */
export function uuidValido(clave: string): string {
  const h = createHash("sha256").update(clave).digest("hex").toUpperCase();
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-A${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/** Sustituye los UUID del generador en los XML, incluidos los vínculos, y en el índice de la muestra. */
function conUuidValidos(ds: SampleDataset): SampleDataset {
  const claves = Object.keys(ds.uuidByKey);
  const cambiar = (xml: string) => claves.reduce((x, k) => x.replaceAll(ds.uuidByKey[k], uuidValido(k)), xml);
  return { ...ds, cfdiFiles: ds.cfdiFiles.map((f) => ({ ...f, content: cambiar(f.content) })), uuidByKey: Object.fromEntries(claves.map((k) => [k, uuidValido(k)])) };
}

/** La verdad contable apunta a los complementos, no a sus facturas. Los abonos van en orden inverso al de los pagos. */
export const casoComplementos = ({
  invoices = [factura("A701", "LICENCIAS NOVIEMBRE 2026"), factura("A702", "SOPORTE OCTUBRE 2026")],
  pagos = [complemento("901", "A701"), complemento("902", "A702")],
  txns = [abono("SOPORTE", "CONCEPTO SOPORTE OCTUBRE 2026"), abono("LICENCIAS", "CONCEPTO LICENCIAS NOVIEMBRE 2026")],
  matches = { SOPORTE: ["P902"], LICENCIAS: ["P901"] },
}: PartesComplementos = {}): SampleDataset =>
  conUuidValidos(assembleDataset({ invoices, pagos, txns, truth: { matches, findings: [] }, saldoInicial: 0, bankName: "complementos" }));
