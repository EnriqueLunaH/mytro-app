import { ApiError } from "@google/genai";
import { describe, expect, it } from "vitest";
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
});
