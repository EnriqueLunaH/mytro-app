import { ApiError } from "@google/genai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { getProvider, LlmError, type LlmProvider, type StructuredRequest } from "../ai";
import { createCompatProvider, extractJson } from "../ai/compat";
import { withFallback } from "../ai/fallback";
import { geminiError, toGeminiSchema } from "../ai/gemini";
import { createDeadline } from "../deadline";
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
    const mal = { saldoInicial: 1000, saldoFinal: 1200, movimientos: [mov("2026-11-01", "DEPOSITO", 500, null, 1500), mov("2026-11-02", "RENTA", null, 300, 1200)] };
    mal.movimientos[0].abono = 50; // error de lectura: 50 en vez de 500
    const bien = { saldoInicial: 1000, saldoFinal: 1200, movimientos: [mov("2026-11-01", "DEPOSITO", 500, null, 1500), mov("2026-11-02", "RENTA", null, 300, 1200)] };
    const p = fakeProvider([mal, bien]);
    const r = await createExtractor(p)({ name: "x.txt", content: "...", kind: "text" });
    expect(r.intentos).toBe(2);
    expect(r.txns[0].monto).toBe(500);
    expect(r.llm).toMatchObject({ inputTokens: 20, outputTokens: 10 });
    // La segunda petición incluye la respuesta anterior y el aviso con la fila exacta.
    const aviso = p.calls[1].turns.at(-1)!.parts[0];
    expect(aviso.type === "text" && aviso.text).toMatch(/Movimiento #1/);
    expect(aviso.type === "text" && aviso.text).not.toMatch(/Movimiento #2/);
  });

  it("el PDF llega al proveedor como documento, no como texto", async () => {
    const p = fakeProvider([{ saldoInicial: null, saldoFinal: null, movimientos: [] }]);
    await createExtractor(p)({ name: "x.pdf", content: "JVBERi0=", kind: "pdf" });
    expect(p.calls[0].turns[0].parts[0]).toEqual({ type: "pdf", base64: "JVBERi0=" });
  });

  it("el resolutor descarta una confianza fuera de [0, 1] en vez de recortarla", async () => {
    const decisiones = [1.7, 1.0001, -0.1, 1, 0].map((confianza, i) => ({ txnId: `t${i}`, eventId: `e${i}`, confianza, razon: "folio" }));
    const { resolver } = createResolver(fakeProvider([{ decisiones }]));
    const d = await resolver({ events: [], txns: [], pairs: [] });
    expect(d.map((x) => [x.txnId, x.confidence])).toEqual([["t3", 1], ["t4", 0]]);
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
    for (const k of ["GEMINI_API_KEY", "GOOGLE_API_KEY", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "MYTRO_PROVIDER", "MYTRO_DISABLE_LLM", "MYTRO_GEMINI_MODEL", "MYTRO_MODEL", "GROQ_API_KEY", "MYTRO_FALLBACK", "MYTRO_FALLBACK_BASE_URL", "MYTRO_FALLBACK_MODEL", "MYTRO_FALLBACK_API_KEY"])
      vi.stubEnv(k, vars[k] ?? "");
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

  it("con GROQ_API_KEY, Gemini queda con Qwen de respaldo; MYTRO_FALLBACK=0 lo quita", () => {
    env({ GEMINI_API_KEY: "g", GROQ_API_KEY: "q" });
    const p = getProvider()!;
    expect(p.name).toBe("gemini");
    expect(p.fallback?.model).toBe("qwen/qwen3.8-27b");
    env({ GEMINI_API_KEY: "g", GROQ_API_KEY: "q", MYTRO_FALLBACK: "0" });
    expect(getProvider()?.fallback).toBeUndefined();
  });

  it("solo con la API compatible, Qwen es el principal; MYTRO_PROVIDER=compat lo fuerza", () => {
    env({ MYTRO_FALLBACK_BASE_URL: "http://localhost:11434/v1", MYTRO_FALLBACK_MODEL: "qwen3:8b" });
    expect(getProvider()).toMatchObject({ name: "compat", model: "qwen3:8b" });
    env({ GEMINI_API_KEY: "g", GROQ_API_KEY: "q", MYTRO_PROVIDER: "compat" });
    expect(getProvider()?.name).toBe("compat");
  });
});

describe("Respaldo entre proveedores", () => {
  const Schema = z.object({ ok: z.boolean() });
  const req = (parts: StructuredRequest<unknown>["turns"][number]["parts"] = [{ type: "text", text: "hola" }]): StructuredRequest<{ ok: boolean }> => ({
    system: "s",
    turns: [{ role: "user", parts }],
    schema: Schema,
    effort: "low",
    maxTokens: 100,
    deadline: createDeadline(60_000),
  });
  const failing = (msg: string): LlmProvider => ({ name: "gemini", model: "gemini-x", generate: async () => Promise.reject(new LlmError(msg)) });
  const ok = (model: string, textOnly = false): LlmProvider => ({
    name: "compat",
    model,
    textOnly,
    generate: async <T,>(r: StructuredRequest<T>) => ({ data: r.schema.parse({ ok: true }), usage: { model, inputTokens: 3, outputTokens: 2 } }),
  });

  it("si el principal falla, responde el respaldo y queda marcado", async () => {
    const res = await withFallback(failing("saturado (503)"), ok("qwen")).generate(req());
    expect(res.data).toEqual({ ok: true });
    expect(res.usage).toMatchObject({ model: "qwen", fallback: true });
  });

  it("si el principal responde, no se toca el respaldo", async () => {
    const res = await withFallback(ok("gemini-x"), failing("no debería llamarse")).generate(req());
    expect(res.usage.fallback).toBeUndefined();
  });

  it("un PDF no va a un respaldo que solo lee texto", async () => {
    await expect(withFallback(failing("saturado (503)"), ok("qwen", true)).generate(req([{ type: "pdf", base64: "JVBERi0=" }]))).rejects.toThrow("saturado (503)");
  });

  it("si fallan los dos, el error menciona ambos (y conserva el 503 para las evaluaciones)", async () => {
    await expect(withFallback(failing("saturado (503)"), { ...failing("límite (429)"), model: "qwen" }).generate(req())).rejects.toThrow(
      /503.*qwen.*429/,
    );
  });

  it("a un principal que se cuelga se le corta a tiempo para el respaldo", async () => {
    const hangs: LlmProvider = {
      name: "gemini",
      model: "lento",
      generate: (r) => new Promise((_, reject) => r.deadline.signal.addEventListener("abort", () => reject(new LlmError("tiempo")))),
    };
    const t0 = Date.now();
    const res = await withFallback(hangs, ok("qwen"), { primaryMs: 50 }).generate(req());
    expect(res.usage.fallback).toBe(true);
    expect(Date.now() - t0).toBeLessThan(2_000);
  });
});

describe("Adaptador compatible con OpenAI (Groq / Ollama)", () => {
  afterEach(() => vi.unstubAllGlobals());
  const Schema = z.object({ ok: z.boolean() });
  const base = { system: "s", schema: Schema, effort: "low" as const, maxTokens: 100, deadline: createDeadline(60_000) };
  const reply = (content: string, status = 200, extra: Record<string, unknown> = {}) =>
    new Response(status === 200 ? JSON.stringify({ model: "qwen/qwen3.8-27b", choices: [{ message: { content }, finish_reason: "stop" }], usage: { prompt_tokens: 7, completion_tokens: 4 }, ...extra }) : content, { status });

  it("extrae el JSON aunque venga con <think> o en un bloque de código", () => {
    expect(extractJson('<think>pienso…</think>\n{"ok":true}')).toEqual({ ok: true });
    expect(extractJson('```json\n{"ok":true}\n```')).toEqual({ ok: true });
    expect(extractJson('Claro: {"ok":true} listo')).toEqual({ ok: true });
  });

  it("manda el esquema en el prompt, pide modo JSON y valida la salida", async () => {
    const fetchMock = vi.fn(async () => reply('{"ok":true}'));
    vi.stubGlobal("fetch", fetchMock);
    const p = createCompatProvider({ model: "qwen/qwen3.8-27b", baseURL: "https://api.groq.com/openai/v1", apiKey: "k" });
    const res = await p.generate({ ...base, turns: [{ role: "user", parts: [{ type: "text", text: "hola" }] }] });
    expect(res).toEqual({ data: { ok: true }, usage: { model: "qwen/qwen3.8-27b", inputTokens: 7, outputTokens: 4 } });
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api.groq.com/openai/v1/chat/completions");
    const body = JSON.parse(init.body as string);
    expect(body).toMatchObject({ response_format: { type: "json_object" }, reasoning_format: "hidden", reasoning_effort: "none" });
    expect(body.messages[0].content).toMatch(/JSON Schema/);
    expect((init.headers as Record<string, string>).authorization).toBe("Bearer k");
  });

  it("si el modelo no acepta los parámetros de razonamiento, reintenta sin ellos", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(reply("reasoning_effort is not supported", 400)).mockResolvedValueOnce(reply('{"ok":true}'));
    vi.stubGlobal("fetch", fetchMock);
    const p = createCompatProvider({ model: "otro", baseURL: "https://api.groq.com/openai/v1" });
    await p.generate({ ...base, turns: [{ role: "user", parts: [{ type: "text", text: "hola" }] }] });
    expect(JSON.parse((fetchMock.mock.calls[1] as unknown as [string, RequestInit])[1].body as string).reasoning_format).toBeUndefined();
  });

  it("traduce errores y rechaza PDF y salidas fuera del esquema", async () => {
    const turns = [{ role: "user" as const, parts: [{ type: "text" as const, text: "hola" }] }];
    const p = createCompatProvider({ model: "qwen3:8b", baseURL: "http://localhost:11434/v1" });
    vi.stubGlobal("fetch", vi.fn(async () => reply("not found", 404)));
    await expect(p.generate({ ...base, turns })).rejects.toThrow(/qwen3:8b.*Ollama.*MYTRO_FALLBACK_MODEL/);
    vi.stubGlobal("fetch", vi.fn(async () => reply('{"ok":"si"}')));
    await expect(p.generate({ ...base, turns })).rejects.toThrow(/esquema/);
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new TypeError("fetch failed"))));
    await expect(p.generate({ ...base, turns })).rejects.toThrow(/no se pudo conectar con Ollama/);
    await expect(p.generate({ ...base, turns: [{ role: "user", parts: [{ type: "pdf", base64: "x" }] }] })).rejects.toThrow(/no lee PDF/);
  });
});
