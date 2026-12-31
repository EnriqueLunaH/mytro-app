// Prueba de despliegues de Azure: parámetros por perfil, destino, límites y diagnósticos. Todo con transporte simulado.

import { createServer } from "node:http";
import { Socket, type AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST } from "@/app/api/reconcile/route";
import { translateTraceDetail } from "@/i18n/analysis";
import { azureSimulado, type Escenario } from "../../../scripts/azure-simulado";
import { configurar, describir, ejecutar, leerOpciones, MAX_TOKENS, probar, revisarPeticion, type Entorno, type Informe } from "../../../scripts/probar-azure";
import { getProvider } from "../ai";
import { ajustesChat, esAzure, normalizarEndpointAzure, PERFILES_AZURE, type PerfilAzure } from "../ai/azure";
import { createCompatProvider, serviceLabel } from "../ai/compat";
import { transporteStrands } from "../ai/resolutor";
import { createStrandsResolver } from "../ai/strands";
import { createResolver } from "../llm";
import type { AmbiguousGroup } from "../reconcile";
import type { MotorResolutor, ReconciliationResult } from "../types";

const MOTORES: MotorResolutor[] = ["strands", "clasico"];
const CLAVE = "0123456789abcdefSECRETO0123456789";
const REAL = { AZURE_AI_ENDPOINT: "https://recurso-privado.services.ai.azure.com/models", AZURE_AI_API_KEY: CLAVE, MODEL_GPT_NANO: "despliegue-propio-n", MODEL_GPT_LUNA: "despliegue-propio-l", MODEL_DEEPSEEK: "despliegue-propio-d" };
const VARIABLE = { nano: "MODEL_GPT_NANO", luna: "MODEL_GPT_LUNA", deepseek: "MODEL_DEEPSEEK" } as const;

function entorno(extra: Partial<Entorno> = {}) {
  const lineas: string[] = [];
  const red = vi.fn<Entorno["red"]>(async () => new Response("{}", { status: 500 }));
  const leerArchivo = vi.fn<Entorno["leerArchivo"]>(() => null);
  return { salida: () => lineas.join("\n"), e: { env: {}, leerArchivo, red, escribir: (t: string) => void lineas.push(t), ...extra } as Entorno, red, leerArchivo };
}
const simulada = (perfil: PerfilAzure, motor: MotorResolutor) => configurar([`--perfil=${perfil}`, `--motor=${motor}`], {}, () => null);
const probarEscenario = async (escenario: Escenario, motor: MotorResolutor = "strands", perfil: PerfilAzure = "nano") => {
  const azure = azureSimulado(perfil, escenario);
  return { informe: await probar(simulada(perfil, motor), azure.enviar), peticiones: azure.peticiones };
};

const cierres: (() => Promise<void>)[] = [];
let conexiones: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  conexiones = vi.spyOn(Socket.prototype, "connect");
});
afterEach(async () => {
  conexiones.mockRestore();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await Promise.all(cierres.splice(0).map((c) => c()));
});

describe("A1: sin --real no hay red ni claves", () => {
  it.each([[[]], [["--check"]], [["--diagnostico"]], [["--perfil=luna", "--motor=clasico"]]])("%j no se conecta aunque haya variables reales", async (args) => {
    const global = vi.fn();
    vi.stubGlobal("fetch", global);
    const { e, red, leerArchivo, salida } = entorno({ env: { ...REAL, OPENAI_API_KEY: "otra", OPENAI_BASE_URL: "https://example.com" } });
    expect(await ejecutar(args, e)).toBe(0);
    expect(red).not.toHaveBeenCalled();
    expect(global).not.toHaveBeenCalled();
    expect(conexiones).not.toHaveBeenCalled();
    expect(leerArchivo).not.toHaveBeenCalled();
    expect(salida()).toMatch(/^(SIMULACIÓN|DIAGNÓSTICO LOCAL)/);
    expect(salida()).not.toMatch(/privado|SECRETO|propio/);
  });

  it("dos ejecuciones simultáneas no comparten estado", async () => {
    const [a, b] = await Promise.all([probarEscenario("correcta"), probarEscenario("bucle", "strands", "luna")]);
    expect([a.informe.estados.length, a.informe.causa, b.informe.estados.length, b.informe.causa]).toEqual([2, "correcta", 3, "presupuesto"]);
    expect(a.peticiones.every((p) => p.cuerpo.model === "despliegue-ficticio-nano")).toBe(true);
  });

  it.each<[string, string[], Record<string, string | undefined>]>([
    ["--check con --real", ["--check", "--real"], REAL],
    ["--diagnostico con --real", ["--real", "--diagnostico"], REAL],
    ["--diagnostico con --check", ["--check", "--diagnostico"], REAL],
    ["perfil desconocido", ["--real", "--perfil=otro"], REAL],
    ["motor desconocido", ["--real", "--motor=ambos"], REAL],
    ["dos perfiles", ["--real", "--perfil=nano", "--perfil=luna"], REAL],
    ["opción desconocida", ["--real", "--todos"], REAL],
    ["opción con valor de más", ["--real=1"], REAL],
    ["IA apagada", ["--real"], { ...REAL, MYTRO_DISABLE_LLM: "1" }],
    ["sin despliegue", ["--real"], { ...REAL, MODEL_GPT_NANO: "" }],
    ["despliegue de ejemplo", ["--real"], { ...REAL, MODEL_GPT_NANO: "nombre-del-despliegue" }],
    ["despliegue de otro perfil", ["--real"], { ...REAL, MODEL_GPT_NANO: "GPT-6-Luna" }],
    ["sin clave", ["--real"], { ...REAL, AZURE_AI_API_KEY: undefined }],
    ["clave de ejemplo", ["--real"], { ...REAL, AZURE_AI_API_KEY: "tu-clave-de-azure-aqui-000000" }],
    ["clave corta", ["--real"], { ...REAL, AZURE_AI_API_KEY: "abc" }],
    ["clave con espacios", ["--real"], { ...REAL, AZURE_AI_API_KEY: `Bearer ${CLAVE}` }],
    ["recurso de ejemplo", ["--real"], { ...REAL, AZURE_AI_ENDPOINT: "https://tu-recurso.services.ai.azure.com/models" }],
    ["sin endpoint, con clave de Groq", ["--real"], { ...REAL, AZURE_AI_ENDPOINT: "", GROQ_API_KEY: CLAVE }],
  ])("%s termina antes de usar la red", async (_, args, env) => {
    const { e, red, salida } = entorno({ env });
    expect(await ejecutar(args, e)).toBe(2);
    expect(red).not.toHaveBeenCalled();
    expect(salida()).toMatch(/^PROBLEMA DE CONFIGURACIÓN: .*No se hizo ninguna llamada\.$/);
    expect(salida()).not.toMatch(/SECRETO|privado|tu-/);
  });

  it("los valores por defecto son nano y strands, y una opción mala no lee el archivo local", async () => {
    expect(leerOpciones([])).toEqual({ modo: "simulacion", perfil: "nano", motor: "strands" });
    const { e, leerArchivo } = entorno();
    await ejecutar(["--real", "--check"], e);
    expect(leerArchivo).not.toHaveBeenCalled();
  });

  it("en modo real toma del archivo solo sus variables, y el entorno manda", () => {
    const antes = { ...process.env };
    const archivo = Object.entries({ ...REAL, OPENAI_API_KEY: "ajena" }).map(([k, v]) => `${k}="${v}"`).join("\n");
    const c = configurar(["--real"], { MODEL_GPT_NANO: "del-entorno" }, () => archivo);
    expect(c).toEqual({ modo: "real", perfil: "nano", motor: "strands", modelo: "del-entorno", baseURL: "https://recurso-privado.services.ai.azure.com/openai/v1", apiKey: CLAVE });
    expect(process.env).toEqual(antes);
  });
});

describe("Destino", () => {
  it("normaliza las dos terminaciones y conserva el host", () => {
    for (const fin of ["models", "models/", "openai/v1", "openai/v1/"]) expect(normalizarEndpointAzure(`https://My-Foundry.services.ai.azure.com/${fin}`)).toBe("https://my-foundry.services.ai.azure.com/openai/v1");
    expect(normalizarEndpointAzure("https://r1.openai.azure.com/openai/v1/")).toBe("https://r1.openai.azure.com/openai/v1");
  });

  it.each([
    "", "http://r.services.ai.azure.com/models", "https://r.services.ai.azure.com", "https://r.services.ai.azure.com/api/projects/p", "https://r.services.ai.azure.com/openai/v1/chat/completions",
    "https://r.services.ai.azure.com/models?api-version=1", "https://r.services.ai.azure.com/models#x", "https://u:p@r.services.ai.azure.com/models", "https://r.services.ai.azure.com:8443/models",
    "https://r.services.ai.azure.com.example.com/models", "https://example.com/r.services.ai.azure.com/models", "https://a.b.services.ai.azure.com/models", "https://services.ai.azure.com/models",
    "[https://r.services.ai.azure.com/models](https://r.services.ai.azure.com/models)", "<https://r.services.ai.azure.com/models>", "https://r.openai.azure.com/models", "https://api.groq.com/openai/v1", " https://r.services.ai.azure.com/models",
  ])("rechaza %j", (url) => expect(normalizarEndpointAzure(url)).toBeNull());

  it("no sigue redirecciones: nada llega al segundo destino", async () => {
    const rutas: string[] = [];
    const server = createServer((req, res) => (rutas.push(req.url!), req.resume(), res.writeHead(307, { location: "/otro" }).end()));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    cierres.push(() => new Promise((r) => (server.closeAllConnections(), server.close(() => r()))));
    const local = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    for (const motor of MOTORES) {
      const { e, salida } = entorno({ env: REAL, red: (url, init) => fetch(local + new URL(String(url)).pathname, init) });
      expect(await ejecutar(["--real", `--motor=${motor}`], e)).toBe(1);
      expect(salida()).toMatch(/Causa de parada: transporte/);
    }
    expect(rutas).toEqual(["/openai/v1/chat/completions", "/openai/v1/chat/completions"]);
  });
});

describe("A2: peticiones por perfil y motor", () => {
  const casos = PERFILES_AZURE.flatMap((perfil) => MOTORES.map((motor) => [perfil, motor] as const));

  it.each(casos)("%s con %s", async (perfil, motor) => {
    const azure = azureSimulado(perfil);
    const { e, salida } = entorno({ env: REAL, red: vi.fn(azure.enviar) });
    expect(await ejecutar(["--real", `--perfil=${perfil}`, `--motor=${motor}`], e)).toBe(0);
    const config = configurar(["--real", `--perfil=${perfil}`, `--motor=${motor}`], REAL, () => null);
    expect(azure.peticiones).toHaveLength(motor === "strands" ? 2 : 1);
    for (const p of azure.peticiones) {
      expect(p.url).toBe("https://recurso-privado.services.ai.azure.com/openai/v1/chat/completions");
      expect(p.init).toMatchObject({ method: expect.stringMatching(/^post$/i), redirect: "error" });
      expect(new Headers(p.init.headers).get("authorization")).toBe(`Bearer ${CLAVE}`);
      expect(revisarPeticion(p, config)).toEqual([]);
      const { model, messages, tools, stream, stream_options, response_format, ...parametros } = p.cuerpo;
      expect([model, messages.length > 1, tools?.length, stream]).toEqual([REAL[VARIABLE[perfil]], true, ...(motor === "strands" ? [4, true] : [undefined, undefined])]);
      expect(motor === "strands" ? stream_options : response_format).toEqual(motor === "strands" ? { include_usage: true } : { type: "json_object" });
      // Lo que queda es exactamente esto: ningún otro parámetro.
      expect(parametros).toEqual(
        motor === "strands"
          ? { max_completion_tokens: MAX_TOKENS, ...(perfil === "luna" ? { reasoning_effort: "none" } : {}) }
          : perfil === "deepseek" ? { max_tokens: MAX_TOKENS, temperature: 0 } : { max_completion_tokens: MAX_TOKENS },
      );
    }
    expect(salida()).toMatch(/^PRUEBA REAL EN AZURE/);
    expect(salida()).not.toMatch(/ficticio/);
  });

  it("con el perfil equivocado, el simulador rechaza el parámetro y el informe lo nombra", async () => {
    const azure = azureSimulado("luna");
    const informe = await probar(simulada("nano", "strands"), azure.enviar);
    expect(informe).toMatchObject({ clase: "incompatibilidad", causa: "parametro-no-admitido", error: { parametro: "reasoning_effort" }, estados: [400] });
  });

  it("la app usa los mismos ajustes, con su presupuesto habitual", async () => {
    const cuerpos: Record<string, unknown>[] = [];
    vi.stubGlobal("fetch", async (_: string, init: RequestInit) => (cuerpos.push(JSON.parse(init.body as string)), new Response("{}", { status: 400 })));
    const grupo: AmbiguousGroup = { txns: [], events: [], pairs: [] };
    const usar = async (vars: Record<string, string>) => {
      for (const k of ["GEMINI_API_KEY", "GOOGLE_API_KEY", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "GROQ_API_KEY", "MYTRO_DISABLE_LLM", "MYTRO_FALLBACK_PERFIL", "MYTRO_FALLBACK_API_KEY"]) vi.stubEnv(k, vars[k] ?? "");
      for (const k of ["MYTRO_FALLBACK_BASE_URL", "MYTRO_FALLBACK_MODEL"]) vi.stubEnv(k, vars[k]);
      vi.stubEnv("MYTRO_PROVIDER", "compat");
      cuerpos.length = 0;
      const p = getProvider()!;
      const t = transporteStrands(p);
      if (!t.ok) throw new Error(t.razon);
      await createResolver(p).resolver(grupo).catch(() => {});
      await createStrandsResolver({ modelo: t.modelo, transporte: t.transporte }).resolver(grupo).catch(() => {});
      return cuerpos.map(({ max_tokens, max_completion_tokens, temperature, reasoning_effort }) => ({ max_tokens, max_completion_tokens, temperature, reasoning_effort }));
    };
    const azure = "https://recurso.services.ai.azure.com/openai/v1";
    const generales = [{ max_tokens: 8000, temperature: 0 }, { max_completion_tokens: 1024 }];
    const luna = [{ max_completion_tokens: 8000 }, { max_completion_tokens: 1024, reasoning_effort: "none" }];
    expect(await usar({ MYTRO_FALLBACK_BASE_URL: azure, MYTRO_FALLBACK_MODEL: "mi-luna", MYTRO_FALLBACK_PERFIL: "luna" })).toEqual(luna);
    expect(await usar({ MYTRO_FALLBACK_BASE_URL: azure, MYTRO_FALLBACK_MODEL: "gpt-6-luna" })).toEqual(luna);
    expect(await usar({ MYTRO_FALLBACK_BASE_URL: azure, MYTRO_FALLBACK_MODEL: "gpt-5-nano" })).toEqual([{ max_completion_tokens: 8000 }, { max_completion_tokens: 1024 }]);
    expect(await usar({ MYTRO_FALLBACK_BASE_URL: azure, MYTRO_FALLBACK_MODEL: "DeepSeek-V4.1-Flash" })).toEqual(generales);
    // Un nombre parecido no basta, y fuera de Azure el perfil no se aplica.
    expect(await usar({ MYTRO_FALLBACK_BASE_URL: azure, MYTRO_FALLBACK_MODEL: "gpt-6-luna-pruebas" })).toEqual(generales);
    expect(await usar({ MYTRO_FALLBACK_BASE_URL: "https://example.com/v1", MYTRO_FALLBACK_MODEL: "gpt-6-luna", MYTRO_FALLBACK_PERFIL: "luna" })).toEqual(generales);
  });

  it("solo Azure cambia de redirección y de nombre visible", async () => {
    const opciones: RequestInit[] = [];
    const enviar = async (_: unknown, init: RequestInit = {}) => (opciones.push(init), new Response("{}", { status: 400 }));
    for (const baseURL of ["https://r.openai.azure.com/openai/v1", "http://localhost:11434/v1"]) await createResolver(createCompatProvider({ model: "m", baseURL, fetch: enviar })).resolver({ txns: [], events: [], pairs: [] }).catch(() => {});
    expect(opciones.map((o) => o.redirect)).toEqual(["error", undefined]);
    expect(serviceLabel("https://recurso-privado.services.ai.azure.com/openai/v1")).toBe("Azure");
    expect(esAzure("http://r.openai.azure.com/openai/v1")).toBe(false);
    expect(ajustesChat({ baseURL: "https://api.groq.com/openai/v1", model: "gpt-5-nano", perfil: "nano" })).toEqual({});
  });

  it("el navegador no elige perfil, destino ni clave, y un perfil desconocido se avisa", async () => {
    const urls: string[] = [];
    const cuerpos: Record<string, unknown>[] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => (urls.push(url), cuerpos.push(JSON.parse(init.body as string)), new Response("{}", { status: 400 })));
    for (const k of ["GEMINI_API_KEY", "GOOGLE_API_KEY", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "GROQ_API_KEY", "MYTRO_DISABLE_LLM", "MYTRO_RESOLVER"]) vi.stubEnv(k, "");
    vi.stubEnv("MYTRO_PROVIDER", "compat");
    vi.stubEnv("MYTRO_FALLBACK_BASE_URL", "https://recurso.services.ai.azure.com/openai/v1");
    vi.stubEnv("MYTRO_FALLBACK_MODEL", "propio");
    vi.stubEnv("MYTRO_FALLBACK_PERFIL", "VALOR-RARO");
    const body = JSON.stringify({ perfil: "luna", MYTRO_FALLBACK_PERFIL: "luna", baseURL: "https://example.com", AZURE_AI_API_KEY: "x" });
    const res = await POST(new Request("http://localhost/api/reconcile", { method: "POST", headers: { "content-type": "application/json", "x-forwarded-for": "10.99.0.1" }, body }));
    const { result } = (await res.json()) as { result: ReconciliationResult };
    expect(urls).toEqual(["https://recurso.services.ai.azure.com/openai/v1/chat/completions"]);
    expect(cuerpos[0]).toMatchObject({ max_tokens: 8000, temperature: 0 });
    const aviso = result.trace.find((t) => t.detail.includes("MYTRO_FALLBACK_PERFIL"))!;
    expect(aviso.status).toBe("aviso");
    expect(translateTraceDetail(aviso.detail, "en")).toBe("MYTRO_FALLBACK_PERFIL has an unknown value; it is not applied.");
    expect(JSON.stringify(result.trace)).not.toMatch(/VALOR-RARO|recurso\./);
  });
});

describe("A3 y A4: diagnósticos", () => {
  it("contrasta T09, recibe el resultado, propone A106 y el motor acepta", async () => {
    const { informe, peticiones } = await probarEscenario("correcta");
    expect(informe).toMatchObject({ clase: "correcta", estados: [200, 200], herramientas: { contrastarPar: 2 }, contrastadas: 1, propuestas: { emitidas: 1, descartadas: 0, aceptadas: 1, rechazadas: {} }, consumo: "completo", tokens: { entrada: 200, salida: 20 } });
    expect(Object.values(informe.capacidades).every(Boolean)).toBe(true);
    // El segundo turno llevaba los resultados, y ninguno dice al modelo cuál es la respuesta esperada.
    expect(peticiones[1].cuerpo.messages.filter((m) => m.role === "tool")).toHaveLength(2);
    expect(JSON.stringify(peticiones[0].cuerpo)).not.toMatch(/A106|A105/);
    expect(peticiones.every((p) => !("tool_choice" in p.cuerpo))).toBe(true);
  });

  const sinComprobar = (i: Informe) => /Sin comprobar: (.*)/.exec(describir(i))![1];

  it.each<[Escenario, MotorResolutor, Partial<Informe>, RegExp]>([
    ["sin-contraste", "strands", { clase: "sin-aceptar", causa: "sin-contraste", contrastadas: 0 }, /Con contraste previo: 0 de 1/],
    ["vacia", "strands", { clase: "abstencion", causa: "abstencion" }, /ABSTENCIÓN DEL MODELO/],
    ["vacia", "clasico", { clase: "abstencion", causa: "abstencion" }, /ABSTENCIÓN DEL MODELO/],
    ["incorrecta", "strands", { clase: "decision-incorrecta", aceptadaPorMotor: false }, /DECISIÓN INCORRECTA.*[\s\S]*el motor la rechazó/],
    ["incorrecta", "clasico", { clase: "decision-incorrecta", aceptadaPorMotor: false }, /DECISIÓN INCORRECTA/],
    ["400", "strands", { clase: "sin-diagnostico", causa: "http-sin-diagnostico" }, /SIN CAUSA IDENTIFICADA \(no prueba una incompatibilidad del modelo\)/],
    ["400-parametro", "strands", { clase: "incompatibilidad", causa: "parametro-no-admitido" }, /INCOMPATIBILIDAD[\s\S]*parámetro response_format/],
    ["400-esquema", "strands", { clase: "incompatibilidad", causa: "esquema-herramienta" }, /tools\[0\]\.function\.parameters · herramienta buscarFacturas/],
    ["401", "strands", { clase: "configuracion", causa: "autenticacion" }, /PROBLEMA DE CONFIGURACIÓN/],
    ["403", "clasico", { clase: "configuracion", causa: "acceso" }, /403/],
    ["404", "strands", { clase: "configuracion", causa: "despliegue" }, /404/],
    ["429", "clasico", { clase: "servicio", causa: "cuota" }, /429/],
    ["503", "strands", { clase: "servicio", causa: "servicio", consumo: "desconocido" }, /no dice nada del modelo/],
    ["503", "clasico", { clase: "servicio", causa: "servicio", consumo: "desconocido" }, /no dice nada del modelo/],
    ["corte", "strands", { clase: "incompatibilidad", causa: "streaming" }, /streaming/],
  ])("%s con %s", async (escenario, motor, esperado, texto) => {
    const { informe, peticiones } = await probarEscenario(escenario, motor);
    expect(informe).toMatchObject(esperado);
    expect(describir(informe)).toMatch(texto);
    // Ninguna situación se repite sola.
    expect(peticiones).toHaveLength(escenario === "incorrecta" && motor === "strands" ? 2 : 1);
  });

  it("un HTTP 200 no acredita la investigación: la abstención dice qué quedó sin comprobar", async () => {
    const { informe } = await probarEscenario("vacia");
    expect(informe.estados).toEqual([200]);
    expect(sinComprobar(informe)).toBe("consulta de herramientas; continuación tras recibir resultados; propuesta aceptada por el motor");
  });

  it("se detiene antes de la cuarta petición", async () => {
    const { informe, peticiones } = await probarEscenario("bucle");
    expect(peticiones).toHaveLength(3);
    expect(informe).toMatchObject({ clase: "limite", causa: "presupuesto", estados: [200, 200, 200] });
  });

  it("el clásico sin reintentos hace una sola petición por sí mismo; en el uso ordinario conserva el suyo", async () => {
    const contar = async (sinReintentos?: true) => {
      const enviar = vi.fn(async () => new Response("{}", { status: 503, headers: { "retry-after": "0.01" } }));
      const provider = createCompatProvider({ model: "m", baseURL: "https://r.openai.azure.com/openai/v1", fetch: enviar, sinReintentos });
      await expect(createResolver(provider).resolver({ txns: [], events: [], pairs: [] })).rejects.toThrow(/503/);
      return enviar.mock.calls.length;
    };
    expect([await contar(true), await contar()]).toEqual([1, 2]);
  });

  it("sin datos de consumo no informa cero", async () => {
    for (const motor of MOTORES) {
      const { informe } = await probarEscenario("sin-consumo", motor);
      expect(informe).toMatchObject({ causa: "correcta", consumo: "desconocido" });
      expect(informe.tokens).toBeUndefined();
      expect(describir(informe)).toMatch(/Tokens: desconocido.*no equivale a cero/);
    }
  });

  it.each<[string, () => Promise<Response>, string]>([
    ["conexión", () => Promise.reject(new TypeError("fetch failed recurso-privado")), "transporte"],
    ["filtro de contenido", async () => Response.json({ error: { code: "content_filter" } }, { status: 400 }), "filtro"],
    ["400 sin detalle", async () => new Response("<html>", { status: 400 }), "http-sin-diagnostico"],
    ["salida cortada", async () => Response.json({ choices: [{ message: { content: '{"deci' }, finish_reason: "length" }] }), "presupuesto"],
    ["fuera del esquema", async () => Response.json({ choices: [{ message: { content: "{}" }, finish_reason: "stop" }] }), "esquema"],
    ["no es JSON", async () => new Response("<html>"), "esquema"],
  ])("clásico: %s", async (_, enviar, causa) => {
    expect((await probar(simulada("nano", "clasico"), enviar)).causa).toBe(causa);
  });

  it("strands: una respuesta cortada por tokens es un límite, no una incompatibilidad", async () => {
    const sse = `data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: "assistant", content: "x" }, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "length" }] })}\n\ndata: [DONE]\n\n`;
    expect(await probar(simulada("nano", "strands"), async () => new Response(sse, { headers: { "content-type": "text/event-stream" } }))).toMatchObject({ causa: "presupuesto", clase: "limite", estados: [200] });
  });

  it("el informe no incluye textos, claves ni destinos", async () => {
    for (const motor of MOTORES)
      for (const escenario of ["correcta", "400", "400-esquema", "401", "503"] as const) {
        const { e, salida } = entorno({ env: REAL, red: azureSimulado("nano", escenario).enviar });
        await ejecutar(["--real", `--motor=${motor}`], e);
        expect(salida()).not.toMatch(/PRIVADO|privado|SECRETO|propio|https?:|Bearer|LICENCIAS|A106|txn-|M1|F1/);
      }
  });
});
