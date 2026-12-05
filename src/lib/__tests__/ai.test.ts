import { ApiError } from "@google/genai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getProvider, LlmError, type LlmProvider, type StructuredRequest } from "../ai";
import { geminiError, toGeminiSchema } from "../ai/gemini";
import { createExtractor, createResolver, StatementSchema } from "../llm";

/** Proveedor falso: responde en orden lo que se le da y guarda las peticiones. */
function fakeProvider(responses: unknown[]): LlmProvider & { calls: StructuredRequest<unknown>[] } {
  const calls: StructuredRequest<unknown>[] = [];
  return {
    name: "gemini",
    model: "fake",
    calls,
    async generate<T>(req: StructuredRequest<T>) {
      calls.push(req as StructuredRequest<unknown>);
      const data = req.schema.parse(responses[calls.length - 1]);
      return { data, usage: { model: "fake", inputTokens: 10, outputTokens: 5 } };
    },
  };
}

const mov = (fecha: string, descripcion: string, abono: number | null, cargo: number | null, saldo: number) => ({ fecha, descripcion, abono, cargo, saldo });

describe("Agentes sobre cualquier proveedor", () => {
  it("el extractor se autocorrige cuando los saldos no cuadran", async () => {
    const mal = { saldoInicial: 1000, saldoFinal: 1300, movimientos: [mov("2026-11-01", "DEPOSITO", 500, null, 1500), mov("2026-11-02", "RENTA", null, 300, 1300)] };
    mal.movimientos[0].abono = 50; // error de lectura: 50 en vez de 500
    const bien = { saldoInicial: 1000, saldoFinal: 1300, movimientos: [mov("2026-11-01", "DEPOSITO", 500, null, 1500), mov("2026-11-02", "RENTA", null, 300, 1300)] };
    const p = fakeProvider([mal, bien]);
    const r = await createExtractor(p)({ name: "x.txt", content: "...", kind: "text" });
    expect(r.intentos).toBe(2);
    expect(r.txns[0].monto).toBe(500);
    expect(r.llm).toMatchObject({ inputTokens: 20, outputTokens: 10 });
    // La segunda petición incluye la respuesta anterior y el aviso con la fila exacta.
    const aviso = p.calls[1].turns.at(-1)!.parts[0];
    expect(aviso.type === "text" && aviso.text).toMatch(/Movimiento #1/);
  });

  it("el PDF llega al proveedor como documento, no como texto", async () => {
    const p = fakeProvider([{ saldoInicial: null, saldoFinal: null, movimientos: [] }]);
    await createExtractor(p)({ name: "x.pdf", content: "JVBERi0=", kind: "pdf" });
    expect(p.calls[0].turns[0].parts[0]).toEqual({ type: "pdf", base64: "JVBERi0=" });
  });

  it("el resolutor acota la confianza a [0, 1]", async () => {
    const p = fakeProvider([{ decisiones: [{ txnId: "t1", eventId: "e1", confianza: 1.7, razon: "folio" }] }]);
    const { resolver } = createResolver(p);
    const d = await resolver({ events: [], txns: [], pairs: [] });
    expect(d[0].confidence).toBe(1);
  });
});

describe("Adaptador de Gemini", () => {
  it("convierte el esquema Zod a JSON Schema sin $schema", () => {
    const s = toGeminiSchema(StatementSchema);
    expect(s.$schema).toBeUndefined();
    expect(s.type).toBe("object");
    expect(s.required).toEqual(["saldoInicial", "saldoFinal", "movimientos"]);
  });

  it("traduce los errores de la API a mensajes claros", () => {
    expect(geminiError(new ApiError({ status: 429, message: "quota" }), "m")).toEqual(new LlmError("se agotó la cuota de la API de Gemini (429); intenta más tarde"));
    expect((geminiError(new ApiError({ status: 404, message: "not found" }), "gemini-x") as Error).message).toMatch(/gemini-x.*MYTRO_GEMINI_MODEL/);
    const abort = new Error("aborted");
    abort.name = "AbortError";
    expect((geminiError(abort, "m") as Error).message).toMatch(/tiempo/);
  });
});

describe("Elección del proveedor", () => {
  afterEach(() => vi.unstubAllEnvs());
  const env = (vars: Record<string, string>) => {
    for (const k of ["GEMINI_API_KEY", "GOOGLE_API_KEY", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "MYTRO_PROVIDER", "MYTRO_DISABLE_LLM", "MYTRO_GEMINI_MODEL", "MYTRO_MODEL"]) vi.stubEnv(k, vars[k] ?? "");
  };

  it("sin claves no hay IA", () => {
    env({});
    expect(getProvider()).toBeNull();
  });

  it("con clave de Gemini usa Gemini; MYTRO_PROVIDER fuerza otro si tiene clave", () => {
    env({ GEMINI_API_KEY: "g", ANTHROPIC_API_KEY: "a" });
    expect(getProvider()?.name).toBe("gemini");
    env({ GEMINI_API_KEY: "g", ANTHROPIC_API_KEY: "a", MYTRO_PROVIDER: "claude" });
    expect(getProvider()?.name).toBe("claude");
    env({ GEMINI_API_KEY: "g", MYTRO_GEMINI_MODEL: "gemini-otro" });
    expect(getProvider()?.model).toBe("gemini-otro");
  });

  it("MYTRO_DISABLE_LLM apaga la IA aunque haya clave", () => {
    env({ GEMINI_API_KEY: "g", MYTRO_DISABLE_LLM: "1" });
    expect(getProvider()).toBeNull();
  });
});
