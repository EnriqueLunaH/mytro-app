import { ApiError } from "@google/genai";
import { describe, expect, it } from "vitest";
import { translateStep, translateTraceDetail } from "@/i18n/analysis";
import { parseBankCsv } from "../bank-csv";
import { parseCfdi } from "../cfdi";
import { parseIdioma } from "../idioma";
import { geminiError, toGeminiSchema } from "../ai/gemini";
import { LlmError, type LlmProvider, type StructuredRequest } from "../ai";
import { createResolver } from "../llm";
import { runPipeline } from "../pipeline";
import { buildSampleDataset } from "../sample";

/** Proveedor falso que guarda las peticiones y responde con una decisión válida. */
function fakeProvider(): LlmProvider & { calls: StructuredRequest<unknown>[] } {
  const calls: StructuredRequest<unknown>[] = [];
  return {
    name: "gemini",
    model: "fake",
    calls,
    async generate<T>(req: StructuredRequest<T>) {
      calls.push(req as StructuredRequest<unknown>);
      const data = req.schema.parse({ decisiones: [] });
      return { data, usage: { model: "fake", inputTokens: 1, outputTokens: 1 } };
    },
  };
}

describe("Idioma de los textos del backend", () => {
  it("parseIdioma acepta en y cae a español en cualquier otro caso", () => {
    expect(parseIdioma("en")).toBe("en");
    expect(parseIdioma("es")).toBe("es");
    expect(parseIdioma(undefined)).toBe("es");
    expect(parseIdioma("fr")).toBe("es");
  });

  it("el resolutor pide la razón en inglés solo cuando se pidió inglés", async () => {
    const en = fakeProvider();
    await createResolver(en, undefined, "en").resolver({ events: [], txns: [], pairs: [] });
    const enReq = en.calls[0];
    expect(enReq.system).toMatch(/razon" field in English/);
    const enSchema = toGeminiSchema(enReq.schema) as { properties: { decisiones: { items: { properties: { razon: { description: string } } } } } };
    expect(enSchema.properties.decisiones.items.properties.razon.description).toMatch(/English/);

    const es = fakeProvider();
    await createResolver(es).resolver({ events: [], txns: [], pairs: [] });
    const esReq = es.calls[0];
    expect(esReq.system).not.toMatch(/English/);
    const esSchema = toGeminiSchema(esReq.schema) as { properties: { decisiones: { items: { properties: { razon: { description: string } } } } } };
    expect(esSchema.properties.decisiones.items.properties.razon.description).toMatch(/español/);
  });

  it("los errores de Gemini salen en el idioma pedido", () => {
    expect(geminiError(new ApiError({ status: 429, message: "quota" }), "m", "en")).toEqual(
      new LlmError("the Gemini API quota is used up (429); try again later"),
    );
    expect((geminiError(new ApiError({ status: 404, message: "not found" }), "gemini-x", "en") as Error).message).toMatch(/gemini-x.*MYTRO_GEMINI_MODEL/);
    expect((geminiError(new ApiError({ status: 404, message: "not found" }), "gemini-x", "en") as Error).message).toMatch(/does not exist/);
  });

  it("los errores de los CFDI salen en el idioma pedido", () => {
    expect(() => parseCfdi("<foo/>", "x.xml", "en")).toThrow("x.xml: it has no cfdi:Comprobante node");
    expect(() => parseCfdi("<foo/>", "x.xml")).toThrow(/no contiene un nodo cfdi:Comprobante/);
  });

  it("los errores del CSV del banco salen en el idioma pedido", () => {
    expect(() => parseBankCsv("Fecha,Concepto\n", "en")).toThrow("the CSV has no transactions");
    expect(() => parseBankCsv("Fecha,Concepto\n", "es")).toThrow("el CSV no tiene movimientos");
  });

  it("el pipeline responde en inglés cuando se le pide", async () => {
    const ds = buildSampleDataset();
    const text = { name: ds.bankText.name, content: ds.bankText.content, kind: "text" as const };
    await expect(runPipeline(ds.cfdiFiles, text, { idioma: "en" })).rejects.toThrow("Reading a PDF or free text needs AI");
    await expect(runPipeline(ds.cfdiFiles, text)).rejects.toThrow("Para leer PDF o texto libre se necesita la IA");
  });

  it("la relectura de saldos se explica en los dos idiomas", async () => {
    const ds = buildSampleDataset();
    const detalle = async (movimientos: boolean, saldoInicial: boolean, saldoFinal: boolean) => {
      const relectura = { movimientos, saldoInicial, saldoFinal };
      const r = await runPipeline(ds.cfdiFiles, { name: "x.txt", content: "", kind: "text" }, { extractor: async () => ({ txns: [], intentos: 2, relectura }) });
      return r.trace.find((t) => t.step === "Revisar la autocorrección")!.detail;
    };
    expect(translateStep("Revisar la autocorrección", "en")).toBe("Review the self-correction");
    expect(translateTraceDetail(await detalle(true, false, false), "en")).toBe("The second attempt added or corrected movements without changing the opening or closing balance");
    expect(translateTraceDetail(await detalle(false, false, true), "en")).toBe(
      "The second attempt changed the closing balance without changing the movements: it was reread during self-correction. Check it against the original document",
    );
    expect(translateTraceDetail(await detalle(true, true, false), "en")).toMatch(/changed the opening balance and also the movements: it was reread/);
    expect(translateTraceDetail(await detalle(true, true, true), "en")).toMatch(/changed the opening and closing balances and also the movements: they were reread.*Check them/);
    expect(await detalle(false, true, true)).toBe(
      "El segundo intento cambió los saldos inicial y final sin cambiar los movimientos: se releyeron durante la autocorrección. Compruébalos contra el documento original",
    );
  });

  it("la verificación de saldos se explica en los dos idiomas", async () => {
    const ds = buildSampleDataset();
    const banco = { name: "x.txt", content: "", kind: "text" as const };
    const txns = [{ id: "txn-001", fecha: "2026-11-01", descripcion: "DEPOSITO", tipo: "abono" as const, monto: 500, saldo: 1500 }];
    const detalle = async (saldos: { saldoInicial?: number; saldoFinal?: number }, saldo?: number) => {
      const r = await runPipeline(ds.cfdiFiles, banco, { extractor: async () => ({ txns: [{ ...txns[0], saldo }], ...saldos, intentos: 1 }) });
      const d = r.trace.find((t) => t.step === "Verificar cadena de saldos")!.detail;
      return [translateTraceDetail(d, "es"), translateTraceDetail(d, "en")];
    };
    expect(await detalle({ saldoInicial: 1000, saldoFinal: 1500 }, 1500)).toEqual([
      "Saldos por fila: 1 de 1 filas contrastadas, todas cuadran. Cierre global: cuadra",
      "Row balances: 1 of 1 rows checked, all match. Overall closing: matches",
    ]);
    expect(await detalle({})).toEqual([
      "Saldos por fila: omitidos, no hay saldos suficientes para contrastar. Cierre global: omitido, faltan los saldos inicial y final",
      "Row balances: skipped, not enough balances to compare. Overall closing: skipped, missing the opening and closing balances",
    ]);
    expect((await detalle({ saldoInicial: 1000 }))[1]).toMatch(/missing the closing balance$/);
    expect((await detalle({ saldoFinal: 1500 }))[1]).toMatch(/missing the opening balance$/);

    const extractor = async () => ({ txns, saldoInicial: 1000, saldoFinal: 1800, intentos: 2 });
    await expect(runPipeline(ds.cfdiFiles, banco, { extractor, idioma: "en" })).rejects.toThrow(/does not add up.*off by \$300\.00.*attempted 2 time\(s\).*upload the bank's CSV/);
    await expect(runPipeline(ds.cfdiFiles, banco, { extractor })).rejects.toThrow(/no cuadra.*difiere en \$300\.00.*2 intento\(s\).*sube el CSV del banco/);
  });
});
