import { describe, expect, it } from "vitest";
import { audit, noRequiereCfdi } from "../audit";
import { checkBalanceChain, parseAmount, parseBankCsv, parseDate } from "../bank-csv";
import { CfdiParseError, inferTaxpayerRfc, parseCfdi } from "../cfdi";
import { evaluate } from "../evaluate";
import { runPipeline } from "../pipeline";
import { buildPaymentEvents, nameScore, reconcile, type Resolver } from "../reconcile";
import { buildSampleDataset, SALDO_INICIAL, USER_RFC } from "../sample";

const ds = buildSampleDataset();
const byName = (n: string) => ds.cfdiFiles.find((f) => f.name === n)!;

describe("Parser CFDI", () => {
  it("lee una factura PUE", () => {
    const c = parseCfdi(byName("F-A101.xml").content, "F-A101.xml");
    expect(c).toMatchObject({ tipo: "I", metodoPago: "PUE", total: 34800, folio: "A101", fecha: "2026-11-03" });
    expect(c.emisor.rfc).toBe(USER_RFC);
    expect(c.uuid).toBe(ds.uuidByKey["F-A101"]);
    expect(c.conceptos).toEqual(["Desarrollo de tablero de ventas"]);
  });

  it("lee un complemento de pago 2.0", () => {
    const c = parseCfdi(byName("P-A103.xml").content, "P-A103.xml");
    expect(c.tipo).toBe("P");
    expect(c.pagos).toHaveLength(1);
    expect(c.pagos[0]).toMatchObject({ fechaPago: "2026-11-25", monto: 23200 });
    expect(c.pagos[0].documentos[0].uuid).toBe(ds.uuidByKey["F-A103"]);
  });

  it("rechaza XML que no es CFDI o no está timbrado", () => {
    expect(() => parseCfdi("<foo/>", "x.xml")).toThrow(CfdiParseError);
    const sinTimbre = byName("F-A101.xml").content.replace(/<tfd:TimbreFiscalDigital[^>]*\/>/, "");
    expect(() => parseCfdi(sinTimbre, "x.xml")).toThrow(/sin TimbreFiscalDigital/);
  });

  it("infiere el RFC del contribuyente", () => {
    const cfdis = ds.cfdiFiles.map((f) => parseCfdi(f.content, f.name));
    expect(inferTaxpayerRfc(cfdis)).toBe(USER_RFC);
  });
});

describe("Lector CSV", () => {
  it("lee montos y fechas mexicanas", () => {
    expect(parseAmount("$1,234.56")).toBe(1234.56);
    expect(parseAmount("(500.00)")).toBe(-500);
    expect(parseDate("05/11/2026")).toBe("2026-11-05");
    expect(parseDate("2026-11-05")).toBe("2026-11-05");
  });

  it("lee el estado de cuenta y la cadena de saldos cuadra", () => {
    const txns = parseBankCsv(ds.bankCsv.content);
    expect(txns).toHaveLength(19);
    expect(txns[1]).toMatchObject({ id: "txn-002", tipo: "abono", monto: 34800, fecha: "2026-11-05" });
    expect(checkBalanceChain(txns, SALDO_INICIAL).ok).toBe(true);
  });

  it("detecta un movimiento mal extraído por la cadena de saldos", () => {
    const txns = parseBankCsv(ds.bankCsv.content);
    txns[4] = { ...txns[4], monto: txns[4].monto + 100 };
    expect(checkBalanceChain(txns, SALDO_INICIAL)).toEqual({ ok: false, breaks: [4] });
  });

  it("acepta CSV con punto y coma e importe con signo", () => {
    const txns = parseBankCsv("Fecha;Concepto;Importe\n01/11/2026;PAGO CLIENTE;1.500,00\n02/11/2026;RENTA;-800\n".replace("1.500,00", "1500.00"));
    expect(txns.map((t) => [t.tipo, t.monto])).toEqual([
      ["abono", 1500],
      ["cargo", 800],
    ]);
  });
});

describe("Conciliador", () => {
  const cfdis = ds.cfdiFiles.map((f) => parseCfdi(f.content, f.name));
  const txns = parseBankCsv(ds.bankCsv.content);
  const events = buildPaymentEvents(cfdis, USER_RFC);

  it("no espera en el banco facturas pagadas en efectivo ni PPD cubiertas por complemento", () => {
    const sources = events.map((e) => e.sourceUuid);
    expect(sources).not.toContain(ds.uuidByKey["G-PAPEL"]);
    expect(sources).not.toContain(ds.uuidByKey["F-A103"]);
    expect(events.find((e) => e.sourceUuid === ds.uuidByKey["F-A104"])?.kind).toBe("PPD");
  });

  it("reconoce nombres abreviados en la descripción", () => {
    expect(nameScore("SERVICIOS INTEGRALES DEL BAJIO SC", "", "SPEI RECIBIDO SERV INTEGRALES BAJIO")).toBeGreaterThanOrEqual(0.5);
    expect(nameScore("INMOBILIARIA ROMA SA DE CV", "", "COMPRA TDC LA CASONA REST")).toBe(0);
  });

  it("sin IA: concilia lo seguro y manda los empates a revisión", async () => {
    const r = await reconcile(events, txns);
    expect(r.stats.sumas).toBe(1);
    expect(r.review).toHaveLength(1);
    expect(r.review[0].txnIds.sort()).toEqual([ds.txnIdByKey.T09, ds.txnIdByKey.T10].sort());
  });

  it("con IA: acepta solo decisiones con confianza suficiente y pares válidos", async () => {
    const ev105 = events.find((e) => e.folio === "A105")!.id;
    const ev106 = events.find((e) => e.folio === "A106")!.id;
    const resolver: Resolver = async () => [
      { txnId: ds.txnIdByKey.T09, eventId: ev106, confidence: 0.92, razon: "LICENCIAS NOV" },
      { txnId: ds.txnIdByKey.T10, eventId: ev105, confidence: 0.5, razon: "poco seguro" },
      { txnId: "txn-999", eventId: ev105, confidence: 0.99, razon: "id inventado" },
    ];
    const r = await reconcile(events, txns, resolver);
    const llm = r.matches.filter((m) => m.method === "llm");
    expect(llm).toHaveLength(1);
    expect(llm[0]).toMatchObject({ txnId: ds.txnIdByKey.T09, eventIds: [ev106] });
    expect(r.review).toHaveLength(1);
    expect(r.review[0].txnIds).toEqual([ds.txnIdByKey.T10]);
  });

  it("si la IA falla, nada se pierde: todo va a revisión", async () => {
    const r = await reconcile(events, txns, async () => {
      throw new Error("timeout");
    });
    expect(r.review[0].motivo).toMatch(/falló \(timeout\)/);
  });
});

describe("Auditor", () => {
  it("no pide factura de comisiones, retiros ni pagos de tarjeta", () => {
    const t = (descripcion: string) => ({ id: "x", fecha: "2026-11-01", descripcion, tipo: "cargo" as const, monto: 1 });
    expect(noRequiereCfdi(t("COMISION MANEJO DE CUENTA"))).toBeTruthy();
    expect(noRequiereCfdi(t("RETIRO CAJERO AUTOMATICO"))).toBeTruthy();
    expect(noRequiereCfdi(t("PAGO TARJETA DE CREDITO"))).toBeTruthy();
    expect(noRequiereCfdi(t("SPEI ENVIADO JUAN PEREZ"))).toBeNull();
  });

  it("marca PUE pagada en otro mes", () => {
    const cfdis = [parseCfdi(byName("F-A102.xml").content, "a.xml")];
    const events = buildPaymentEvents(cfdis, USER_RFC);
    const txns = [{ id: "t1", fecha: "2026-12-03", descripcion: "SPEI RECIBIDO BAJIO", tipo: "abono" as const, monto: 11600 }];
    const f = audit({ rfc: USER_RFC, cfdis, txns, events, matches: [{ txnId: "t1", eventIds: [events[0].id], method: "exacto", confidence: 0.9, diferencia: 0, razones: [] }], review: [] });
    expect(f.map((x) => x.code)).toContain("PUE_PAGADO_OTRO_MES");
  });
});

describe("Pipeline completo contra la respuesta correcta", () => {
  it("sin IA: 100 % de precisión, los empates quedan en revisión", async () => {
    const result = await runPipeline(ds.cfdiFiles, { name: ds.bankCsv.name, content: ds.bankCsv.content, kind: "csv" });
    const rep = evaluate(result, ds);
    expect(rep.conciliacion.precision).toBe(1);
    expect(rep.conciliacion.tp).toBe(11);
    expect(rep.conciliacion.fn).toBe(2);
    expect(rep.hallazgos.precision).toBe(1);
    expect(rep.hallazgos.recall).toBe(1);
    expect(rep.enRevision).toBe(1);
    expect(result.trace.every((t) => t.status !== "error")).toBe(true);
  });

  it("con un resolutor perfecto: 100 % de precisión y de cobertura", async () => {
    const resolver: Resolver = async (g) =>
      g.txns.map((t) => {
        const concepto = t.descripcion.includes("LICENCIAS") ? "Licencias" : "Soporte";
        const ev = g.events.find((e) => e.concepto.startsWith(concepto))!;
        return { txnId: t.id, eventId: ev.id, confidence: 0.9, razon: "concepto" };
      });
    const result = await runPipeline(ds.cfdiFiles, { name: "x.csv", content: ds.bankCsv.content, kind: "csv" }, { resolver, llmModel: "test" });
    const rep = evaluate(result, ds);
    expect(rep.errores).toEqual([]);
    expect(rep.conciliacion.recall).toBe(1);
  });

  it("PDF o texto sin IA da un error claro", async () => {
    await expect(runPipeline(ds.cfdiFiles, { name: "x.txt", content: ds.bankText.content, kind: "text" })).rejects.toThrow(/ANTHROPIC_API_KEY/);
  });
});
