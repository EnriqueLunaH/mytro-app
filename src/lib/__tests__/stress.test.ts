import { describe, expect, it } from "vitest";
import { parseBankCsv } from "../bank-csv";
import { parseCfdi } from "../cfdi";
import { evaluate } from "../evaluate";
import { runPipeline } from "../pipeline";
import { buildStressDataset } from "../stress";

describe("Generador de meses difíciles", () => {
  it("es determinista: la misma semilla da exactamente el mismo mes", () => {
    const a = buildStressDataset({ seed: 7, escala: 2 });
    const b = buildStressDataset({ seed: 7, escala: 2 });
    expect(a).toEqual(b);
    expect(buildStressDataset({ seed: 8, escala: 2 }).bankCsv.content).not.toBe(a.bankCsv.content);
  });

  it("crece con la escala", () => {
    const n1 = buildStressDataset({ seed: 1, escala: 1 }).cfdiFiles.length;
    const n5 = buildStressDataset({ seed: 1, escala: 5 }).cfdiFiles.length;
    expect(n1).toBeGreaterThanOrEqual(20);
    expect(n5).toBeGreaterThanOrEqual(100);
  });

  it("la respuesta correcta solo menciona CFDI y movimientos que existen y que se pueden leer", () => {
    for (const seed of [1, 2, 3]) {
      const ds = buildStressDataset({ seed, escala: 2 });
      const uuids = new Set(ds.cfdiFiles.map((f) => parseCfdi(f.content, f.name).uuid));
      const txnIds = new Set(parseBankCsv(ds.bankCsv.content).map((t) => t.id));
      for (const [tk, keys] of Object.entries(ds.truth.matches)) {
        expect(txnIds.has(ds.txnIdByKey[tk])).toBe(true);
        for (const k of keys) expect(uuids.has(ds.uuidByKey[k])).toBe(true);
      }
      for (const f of ds.truth.findings) expect(uuids.has(ds.uuidByKey[f.ref]) || txnIds.has(ds.txnIdByKey[f.ref])).toBe(true);
      // Cada movimiento se concilia a lo más una vez y cada factura la liquida a lo más un movimiento.
      const all = Object.values(ds.truth.matches).flat();
      expect(new Set(all).size).toBe(all.length);
    }
  });

  it("cubre todos los tipos de hallazgo", () => {
    const codes = new Set(buildStressDataset({ seed: 1, escala: 2 }).truth.findings.map((f) => f.code));
    for (const c of ["GASTO_SIN_CFDI", "INGRESO_SIN_CFDI", "CFDI_SIN_PAGO", "PPD_SIN_COMPLEMENTO", "PUE_PAGADO_OTRO_MES", "EFECTIVO_MAYOR_2000", "USO_SIN_EFECTOS_FISCALES", "DIFERENCIA_MONTO", "CFDI_AJENO"])
      expect(codes.has(c as never)).toBe(true);
  });

  it("las reglas, sin IA, nunca afirman una conciliación falsa (los empates van a revisión)", async () => {
    for (const seed of [1, 2, 3]) {
      const ds = buildStressDataset({ seed, escala: 2 });
      const res = await runPipeline(ds.cfdiFiles, { name: ds.bankCsv.name, content: ds.bankCsv.content, kind: "csv" });
      const r = evaluate(res, ds);
      expect(r.conciliacion.fp).toBe(0);
      expect(r.idsInventados).toBe(0);
      expect(res.review.length).toBeGreaterThan(0);
    }
  });
});
