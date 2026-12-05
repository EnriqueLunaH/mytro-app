import { describe, expect, it } from "vitest";
import { createDeadline } from "../deadline";
import { evaluate, scorePrediction } from "../evaluate";
import { countPdfPages, RateLimiter } from "../limits";
import { callOptions, LlmError } from "../llm";
import { runPipeline } from "../pipeline";
import { mapLimit, reconcile, type Resolver } from "../reconcile";
import { buildSampleDataset } from "../sample";

const ds = buildSampleDataset();

describe("Límite de uso", () => {
  it("permite hasta el tope por ventana y luego dice cuándo reintentar", () => {
    let t = 0;
    const rl = new RateLimiter(2, 60_000, () => t);
    expect(rl.check("ip").ok).toBe(true);
    expect(rl.check("ip").ok).toBe(true);
    expect(rl.check("otra-ip").ok).toBe(true);
    const blocked = rl.check("ip");
    expect(blocked).toEqual({ ok: false, retryAfterS: 60 });
    t = 60_001;
    expect(rl.check("ip").ok).toBe(true);
  });

  it("cuenta las páginas de un PDF", () => {
    const pdf = Buffer.from("%PDF-1.4\n1 0 obj << /Type /Pages /Kids [2 0 R 3 0 R] /Count 2 >>\n2 0 obj << /Type /Page >>\n3 0 obj << /Type /Page >>", "latin1");
    expect(countPdfPages(pdf)).toBe(2);
    expect(countPdfPages(Buffer.from("no es un pdf"))).toBe(0);
  });
});

describe("Presupuesto de tiempo", () => {
  it("no inicia una llamada a la IA si ya no alcanza el tiempo", () => {
    let t = 0;
    const d = createDeadline(10_000, () => t);
    expect(callOptions(d).timeout).toBe(10_000);
    t = 6_000;
    expect(() => callOptions(d)).toThrow(LlmError);
  });

  it("si el resolutor se queda sin tiempo, los empates van a revisión y el resto sigue", async () => {
    const resolver: Resolver = async () => {
      throw new LlmError("se agotó el tiempo de la IA para esta petición");
    };
    const result = await runPipeline(ds.cfdiFiles, { name: "x.csv", content: ds.bankCsv.content, kind: "csv" }, { resolver, llmModel: "test" });
    expect(result.review[0].motivo).toMatch(/se agotó el tiempo/);
    expect(evaluate(result, ds).conciliacion.precision).toBe(1);
  });
});

describe("Resolutor en paralelo", () => {
  it("mapLimit respeta el tope de concurrencia y el orden", async () => {
    let active = 0;
    let peak = 0;
    const out = await mapLimit([5, 1, 4, 2, 3], 2, async (n) => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, n));
      active--;
      return n * 10;
    });
    expect(out).toEqual([50, 10, 40, 20, 30]);
    expect(peak).toBe(2);
  });

  it("varios grupos empatados se resuelven y aplican sin cruzarse", async () => {
    const ev = (id: string, monto: number, concepto: string) => ({ id, kind: "PUE" as const, direccion: "ingreso" as const, monto, fecha: "2026-11-01", contraparteRfc: "X", contraparteNombre: "CLIENTE", cfdiUuids: [id], sourceUuid: id, concepto });
    const tx = (id: string, monto: number, descripcion: string) => ({ id, fecha: "2026-11-02", descripcion, tipo: "abono" as const, monto });
    const events = [ev("a1", 100, "LIC"), ev("a2", 100, "SOP"), ev("b1", 200, "LIC"), ev("b2", 200, "SOP")];
    const txns = [tx("t1", 100, "LIC"), tx("t2", 100, "SOP"), tx("t3", 200, "LIC"), tx("t4", 200, "SOP")];
    let calls = 0;
    const resolver: Resolver = async (g) => {
      calls++;
      return g.txns.map((t) => ({ txnId: t.id, eventId: g.events.find((e) => e.concepto === t.descripcion)!.id, confidence: 0.9, razon: "concepto" }));
    };
    const r = await reconcile(events, txns, resolver);
    expect(calls).toBe(2);
    expect(r.matches.map((m) => `${m.txnId}>${m.eventIds[0]}`).sort()).toEqual(["t1>a1", "t2>a2", "t3>b1", "t4>b2"]);
  });
});

describe("Evaluación de predicciones externas (baseline solo LLM)", () => {
  it("cuenta referencias inventadas y no las da por buenas", () => {
    const rep = scorePrediction(
      {
        matches: [
          { txnId: ds.txnIdByKey.T01, cfdiUuids: [ds.uuidByKey["G-ROMA"]] },
          { txnId: "txn-999", cfdiUuids: ["00000000-0000-0000-0000-000000000000"] },
        ],
        findings: [{ code: "GASTO_SIN_CFDI", txnId: ds.txnIdByKey.T07, cfdiUuid: null }],
        enRevision: 0,
      },
      ds,
    );
    expect(rep.conciliacion.tp).toBe(1);
    expect(rep.conciliacion.fp).toBe(1);
    expect(rep.hallazgos.tp).toBe(1);
    expect(rep.idsInventados).toBe(2);
  });
});
