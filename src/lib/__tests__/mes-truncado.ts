// Mes con dos sumas válidas de $1,000 (A100 + A101 y A102 + A103) y facturas de relleno que llevan el
// grupo al número de candidatas pedido. Con más de 14 el motor deja de enumerar todas las sumas.

import { runPipeline } from "../pipeline";
import type { Resolver } from "../reconcile";
import { assembleDataset, USER_RFC } from "../sample";
import type { ReconciliationResult } from "../types";

export const FECHA = "2026-11-10";
export const SOLAR = { rfc: "GSO200115MN3", nombre: "GRUPO SOLAR SA DE CV" };

export interface Abono {
  key: string;
  monto?: number;
  descripcion?: string;
}

export async function mesTruncado(o: { candidatas: number; abonos?: Abono[]; invertir?: boolean; resolver?: Resolver }) {
  const { candidatas, abonos = [{ key: "T1" }], invertir = false, resolver } = o;
  const montos: [string, number][] = [["A100", 400], ["A101", 600], ["A102", 300], ["A103", 700]];
  for (let i = 0; montos.length < candidatas; i++) montos.push([`B${200 + i}`, 800 + i]);
  if (invertir) montos.reverse();
  const ds = assembleDataset({
    invoices: montos.map(([folio, total]) => ({ key: folio, folio, fecha: FECHA, direccion: "ingreso", contraparte: SOLAR, concepto: "Servicio", total, metodoPago: "PUE", formaPago: "03" })),
    pagos: [],
    txns: abonos.map(({ key, monto = 1000, descripcion = "SPEI RECIBIDO GRUPO SOLAR" }) => ({ key, fecha: FECHA, descripcion, tipo: "abono", monto })),
    truth: { matches: {}, findings: [] },
    saldoInicial: 0,
    bankName: "truncado",
  });
  const result = await runPipeline(ds.cfdiFiles, { ...ds.bankCsv, kind: "csv" }, { rfc: USER_RFC, resolver });
  return { result, txn: (key: string) => ds.txnIdByKey[key], ...porFolio(result) };
}

/** Traduce entre folios e ids de evento, para no depender del orden de las facturas. */
export function porFolio(result: ReconciliationResult) {
  const folio = (id: string) => result.events.find((e) => e.id === id)!.folio!;
  return {
    ids: (...folios: string[]) => folios.map((f) => result.events.find((e) => e.folio === f)!.id),
    folios: (ids: string[]) => ids.map(folio).sort(),
    sinPago: () => result.findings.filter((f) => f.code === "CFDI_SIN_PAGO").map((f) => result.cfdis.find((c) => c.uuid === f.cfdiUuid)!.folio!).sort(),
  };
}
