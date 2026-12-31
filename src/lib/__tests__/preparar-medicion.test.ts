import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { planificarCasos } from "../../../scripts/casos-comparativa";
import { limitesDeSalida, medirComparativa, MODOS_IA, verificarComparativa, type Comparativa } from "../../../scripts/comparativa";
import { loadEnv } from "../../../scripts/entorno";
import { ejecutar, leerOpciones, validarConfiguracion } from "../../../scripts/eval-comparativa";
import { redactar } from "../../../scripts/informe-markdown";
import { reunirEntradas, RUTAS } from "../../../scripts/informe-comparativo";
import { proveedorSimulado } from "../../../scripts/proveedor-simulado";
import { leerComparativa } from "../../../scripts/validar-comparativa";

// Varias pruebas recorren la matriz completa.
vi.setConfig({ testTimeout: 30_000 });

const plan = planificarCasos();
const casos = plan.filter((c) => ["ejemplo", "inequivoco-s1"].includes(c.id));
const red = vi.fn(() => Promise.reject(new Error("intento de usar la red")));
const base = mkdtempSync(join(tmpdir(), "medicion-"));
const original = { ...process.env };
let salida: string[] = [];

const HOST = "recurso-privado.openai.azure.com";
const CLAVE = "CLAVE-FICTICIA-123";
const EJEMPLO = `AZURE_AI_ENDPOINT=https://${HOST}/openai/v1
AZURE_AI_API_KEY=${CLAVE}
MODEL_GPT_MINI=gpt-4.1-mini

MYTRO_PROVIDER=compat
MYTRO_RESOLVER=strands
MYTRO_DISABLE_LLM=0
MYTRO_FALLBACK=0

MYTRO_FALLBACK_BASE_URL=\${AZURE_AI_ENDPOINT}
MYTRO_FALLBACK_API_KEY=\${AZURE_AI_API_KEY}
MYTRO_FALLBACK_MODEL=\${MODEL_GPT_MINI}
`;
const LITERAL = EJEMPLO.replace("${AZURE_AI_ENDPOINT}", `https://${HOST}/openai/v1`).replace("${AZURE_AI_API_KEY}", CLAVE).replace("${MODEL_GPT_MINI}", "gpt-4.1-mini");

function carpeta(local?: string, env?: string): string {
  const dir = mkdtempSync(join(base, "c-"));
  if (local !== undefined) writeFileSync(join(dir, ".env.local"), local);
  if (env !== undefined) writeFileSync(join(dir, ".env"), env);
  return dir;
}
const mensajeDe = (dir: string) => {
  try {
    loadEnv(dir);
  } catch (e) {
    return (e as Error).message;
  }
  return null;
};
const diagnosticar = async (local?: string) => {
  const dir = carpeta(local);
  const antes = readdirSync(dir);
  const codigo = await ejecutar(["--diagnostico"], { destino: join(dir, "salida.json"), cargarEntorno: () => loadEnv(dir) });
  expect(readdirSync(dir)).toEqual(antes);
  expect(red).not.toHaveBeenCalled();
  return { codigo, texto: salida.join("\n") };
};

beforeEach(() => {
  for (const k of Object.keys(process.env)) if (/^(MYTRO_|AZURE_|MODEL_|GEMINI_|GOOGLE_API|ANTHROPIC_|GROQ_|PRUEBA_)/.test(k)) delete process.env[k];
  salida = [];
  for (const m of ["log", "error"] as const) vi.spyOn(console, m).mockImplementation((...a) => void salida.push(a.join(" ")));
  vi.stubGlobal("fetch", red);
  red.mockClear();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  for (const k of Object.keys(process.env)) if (!(k in original)) delete process.env[k];
  Object.assign(process.env, original);
});
afterAll(() => rmSync(base, { recursive: true, force: true }));

describe("Carga de variables", () => {
  it.each([["con referencias", EJEMPLO], ["literal", LITERAL]])("A1 y A3: la configuración %s da la misma conexión", (_, texto) => {
    loadEnv(carpeta(texto));
    expect(validarConfiguracion()).toMatchObject({ problemas: [], conexion: { modelo: "gpt-4.1-mini", transporte: { baseURL: `https://${HOST}/openai/v1`, apiKey: CLAVE } } });
  });

  it("A2: el proceso manda, también dentro de una referencia, y sus valores no se expanden", () => {
    process.env.MODEL_GPT_MINI = "del-proceso";
    process.env.PRUEBA_CLAVE = "a$b${NO_EXISTE}";
    loadEnv(carpeta(`${EJEMPLO}PRUEBA_CLAVE=del-archivo\n`));
    expect(process.env).toMatchObject({ MODEL_GPT_MINI: "del-proceso", MYTRO_FALLBACK_MODEL: "del-proceso", PRUEBA_CLAVE: "a$b${NO_EXISTE}" });
    expect(process.env.__NEXT_PROCESSED_ENV).toBe(original.__NEXT_PROCESSED_ENV);
  });

  it(".env.local gana a .env, y .env puede usar lo que aquel define", () => {
    loadEnv(carpeta("PRUEBA_A=local\n", "PRUEBA_A=env\nPRUEBA_B=${PRUEBA_A}/x\n"));
    expect(process.env).toMatchObject({ PRUEBA_A: "local", PRUEBA_B: "local/x" });
  });

  it("no ejecuta comandos y respeta el $ escapado y los valores por defecto", () => {
    loadEnv(carpeta('PRUEBA_CMD=$(echo hola)\nPRUEBA_ESC=a\\$b\nPRUEBA_DEF=${PRUEBA_NADA:-def}\nPRUEBA_TXT="x # y"\n'));
    expect(process.env).toMatchObject({ PRUEBA_CMD: "$(echo hola)", PRUEBA_ESC: "a$b", PRUEBA_DEF: "def", PRUEBA_TXT: "x # y" });
  });

  it.each([
    ["ausente", "PRUEBA_A=${PRUEBA_NADA}", "PRUEBA_A usa ${PRUEBA_NADA}, que no está definida"],
    ["ausente a través de otra", "PRUEBA_A=${PRUEBA_B}\nPRUEBA_B=${PRUEBA_NADA}", "PRUEBA_B usa ${PRUEBA_NADA}"],
    ["circular", "PRUEBA_A=${PRUEBA_B}\nPRUEBA_B=${PRUEBA_A}", "PRUEBA_A tiene una referencia circular"],
    ["a sí misma", "PRUEBA_A=${PRUEBA_A}", "PRUEBA_A tiene una referencia circular"],
  ])("A4: una referencia %s es un error y no carga nada", (_, texto, esperado) => {
    const mensaje = mensajeDe(carpeta(`PRUEBA_SECRETO=${CLAVE}\n${texto}\n`));
    expect(mensaje).toContain(esperado);
    expect(mensaje).not.toContain(CLAVE);
    expect(process.env.PRUEBA_SECRETO).toBeUndefined();
  });

  it("A4 y A5: una clave que contiene un $ no se muestra ni en parte", () => {
    const mensaje = mensajeDe(carpeta("PRUEBA_CLAVE=abc$Secreto99\n"));
    expect(mensaje).toContain("PRUEBA_CLAVE usa una referencia que no está definida");
    expect(mensaje).not.toMatch(/abc|Secreto99/);
  });

  it("sin archivos no cambia nada", () => {
    const antes = { ...process.env };
    loadEnv(carpeta());
    expect({ ...process.env }).toEqual(antes);
  });
});

describe("Límites de salida", () => {
  const medir = async (maxOutputTokens?: number) => {
    const doble = proveedorSimulado();
    const datos = await medirComparativa({ casos, origen: "simulada", conexion: { modelo: "simulado", transporte: { baseURL: "https://simulado.invalid/v1", maxOutputTokens, fetch: doble.enviar } } });
    const enviados = (modo: string) => [...new Set(doble.peticiones.filter((p) => p.modo === modo).map(({ cuerpo }) => { const c = cuerpo as { max_tokens?: number; max_completion_tokens?: number }; return c.max_tokens ?? c.max_completion_tokens; }))];
    return { datos, enviados };
  };

  it.each([
    [undefined, [32768, 8000, 1024]],
    [20000, [20000, 8000, 1024]],
    [5000, [5000, 5000, 1024]],
    [500, [500, 500, 500]],
  ])("A6 y A7: con tope de servicio %s se declara lo que viaja en el cuerpo HTTP", async (tope, esperados) => {
    const { datos, enviados } = await medir(tope);
    expect(MODOS_IA.map(enviados)).toEqual(esperados.map((n) => [n]));
    expect(MODOS_IA.map((m) => datos.configuracion.limites[m].efectivo)).toEqual(esperados);
    expect(MODOS_IA.map((m) => datos.configuracion.limites[m].solicitado)).toEqual([60000, 8000, 1024]);
    expect(verificarComparativa(datos, casos)).toEqual([]);
  });

  it("una colección que declara otro límite que el enviado no es íntegra", async () => {
    const { datos } = await medir();
    datos.configuracion.limites["ia-csv"] = { solicitado: 7000, adaptador: 32768, efectivo: 7000 };
    expect(verificarComparativa(datos, casos).join()).toContain("el límite de salida enviado no es el declarado");
    datos.configuracion.limites["ia-csv"].efectivo = 8000;
    expect(verificarComparativa(datos, casos).join()).toContain("los límites de salida se contradicen");
  });

  it("una colección anterior, sin límites ni topes enviados, se sigue leyendo", async () => {
    const doble = proveedorSimulado();
    const datos = await medirComparativa({ casos: plan, origen: "simulada", conexion: { modelo: "simulado", transporte: { baseURL: "https://simulado.invalid/v1", fetch: doble.enviar } } });
    const antigua = JSON.parse(JSON.stringify({ ...datos, origen: "real" })) as Comparativa;
    delete (antigua.configuracion as Partial<Comparativa["configuracion"]>).limites;
    for (const r of antigua.runs) if (r.peticiones) delete r.peticiones.topesSalida;
    const archivo = join(carpeta(), "antigua.json");
    writeFileSync(archivo, JSON.stringify(antigua));
    const leida = leerComparativa(JSON.parse(readFileSync(archivo, "utf8")), plan, datos.runs.filter((r) => r.modo === "reglas"));
    expect(leida).toMatchObject({ ok: true, datos: { configuracion: { limites: limitesDeSalida() } } });
  });

  it("A6 y A12: el informe muestra lo solicitado, el tope y lo enviado, sin inventar mediciones", async () => {
    const entradas = await reunirEntradas({ ...RUTAS, comparativa: join(base, "no-existe.json") }, plan);
    if (!entradas.ok) throw new Error(entradas.errores.join());
    const md = redactar(entradas.datos);
    for (const fila of ["| Output tokens per call | `llm-solo` | `ia-csv` | `strands` |", "| Requested by the mode | 60000 | 8000 | 1024 |", "| Adapter limit | 32768 | 32768 | 1024 |", "| Sent to the provider | 32768 | 8000 | 1024 |"]) expect(md).toContain(fila);
    expect(md).toContain("Not measured");
  });
});

describe("--diagnostico", () => {
  it("A5 y A8: describe la configuración sin red, escritura ni secretos", async () => {
    const { codigo, texto } = await diagnosticar(EJEMPLO);
    expect(codigo).toBe(0);
    for (const t of ["Proveedor: compat", "Modelo: gpt-4.1-mini", "Servicio: Azure", "Credencial: presente", "Destino: estructura válida", "Respaldo: apagado", "60000 / 32768 / 32768", "16 casos y 64 ejecuciones", "no demuestra"]) expect(texto).toContain(t);
    expect(texto).not.toMatch(/CLAVE-FICTICIA|recurso-privado|https?:|Bearer/i);
  });

  it.each([
    ["sin configuración", "", "no hay ningún proveedor"],
    ["IA apagada", EJEMPLO.replace("DISABLE_LLM=0", "DISABLE_LLM=1"), "MYTRO_DISABLE_LLM=1"],
    ["sin clave", LITERAL.replace(/MYTRO_FALLBACK_API_KEY=.*/, ""), "falta la clave en MYTRO_FALLBACK_API_KEY"],
    ["sin modelo", LITERAL.replace(/MYTRO_FALLBACK_MODEL=.*/, ""), "falta el modelo"],
    ["ruta de Azure equivocada", LITERAL.replaceAll("/openai/v1", "/openai"), "debe terminar en /openai/v1"],
    ["URL con credenciales", LITERAL.replaceAll("https://", `https://u:${CLAVE}@`), "no es un destino válido"],
    ["perfil desconocido", `${EJEMPLO}MYTRO_FALLBACK_PERFIL=otro\n`, "MYTRO_FALLBACK_PERFIL"],
    ["clave escrita como modelo", EJEMPLO.replace("${MODEL_GPT_MINI}", "${AZURE_AI_API_KEY}"), null],
  ])("A5: %s", async (_, local, problema) => {
    const { codigo, texto } = await diagnosticar(local);
    if (problema) expect([codigo, texto]).toEqual([1, expect.stringContaining(problema)]);
    expect(texto).not.toMatch(/CLAVE-FICTICIA|recurso-privado/);
  });

  it("A4: una referencia ausente detiene el diagnóstico y también la corrida real, sin peticiones", async () => {
    const dir = carpeta(EJEMPLO.replace("MODEL_GPT_MINI=gpt-4.1-mini\n", ""));
    const fetch = vi.fn();
    for (const modo of ["--diagnostico", "--real"]) await expect(ejecutar([modo], { destino: join(dir, "x.json"), cargarEntorno: () => loadEnv(dir), fetch })).rejects.toThrow("MYTRO_FALLBACK_MODEL usa ${MODEL_GPT_MINI}");
    expect(fetch).not.toHaveBeenCalled();
    expect(readdirSync(dir)).toEqual([".env.local"]);
  });

  it.each([["--diagnostico", "--check"], ["--diagnostico", "--real"], ["--diagnostico", "--reemplazar"], ["--check", "--real"], ["--check", "--reemplazar"], ["--diagnostico", "--real", "--reemplazar"]])("rechaza %s con %s", (...args) => {
    expect(() => leerOpciones(args)).toThrow();
  });

  it("A9: --check y el comando sin argumentos no cargan la configuración", async () => {
    const cargarEntorno = vi.fn();
    for (const args of [[], ["--check"]]) expect(await ejecutar(args, { cargarEntorno, destino: join(base, "nada.json") })).toBe(0);
    expect(cargarEntorno).not.toHaveBeenCalled();
  });
});

describe("--diagnostico y --real aplican las mismas reglas", () => {
  /** El diagnóstico y dos corridas con transporte simulado: una sin nada guardado y otra que reemplazaría una medición. */
  const probar = async (local: string) => {
    const dir = carpeta(local);
    const destino = join(dir, "salida.json");
    const doble = proveedorSimulado();
    const deps = { destino, fetch: doble.enviar, cargarEntorno: () => loadEnv(dir), casos: () => casos.filter((c) => c.id === "inequivoco-s1") };
    const diagnostico = await ejecutar(["--diagnostico"], deps);
    const delDiagnostico = salida.filter((l) => l.startsWith("PROBLEMA"));
    salida = [];
    const real = await ejecutar(["--real"], deps);
    const guardado = existsSync(destino) ? (JSON.parse(readFileSync(destino, "utf8")) as Comparativa) : null;
    const deReal = salida.filter((l) => l.startsWith("PROBLEMA"));
    writeFileSync(destino, "medición anterior");
    const reemplazo = await ejecutar(["--real", "--reemplazar"], deps);
    expect(red).not.toHaveBeenCalled();
    return { diagnostico, real, reemplazo, delDiagnostico, deReal, guardado, archivo: readFileSync(destino, "utf8"), carpeta: readdirSync(dir), peticiones: doble.peticiones };
  };

  it.each([
    ["modelo vacío", LITERAL.replace(/(MYTRO_FALLBACK_MODEL)=.*/, "$1="), ["modelo-ausente"]],
    ["modelo en blanco", LITERAL.replace(/(MYTRO_FALLBACK_MODEL)=.*/, '$1="  "'), ["modelo-ausente"]],
    ["Azure sin clave", LITERAL.replace(/(MYTRO_FALLBACK_API_KEY)=.*/, "$1="), ["credencial-ausente"]],
    ["Azure terminado en /models", LITERAL.replaceAll("openai.azure.com/openai/v1", "services.ai.azure.com/models"), ["ruta-incompatible"]],
    ["perfil desconocido", `${LITERAL}MYTRO_FALLBACK_PERFIL=otro\n`, ["perfil-desconocido"]],
    ["Groq sin clave", "MYTRO_PROVIDER=compat\nMYTRO_FALLBACK_BASE_URL=https://api.groq.com/openai/v1\nMYTRO_FALLBACK_MODEL=m\n", ["credencial-ausente"]],
    ["otro proveedor activo", `${LITERAL.replace("MYTRO_PROVIDER=compat", "MYTRO_PROVIDER=gemini")}GEMINI_API_KEY=${CLAVE}\n`, ["proveedor-incompatible"]],
    ["varios a la vez", LITERAL.replace(/(MYTRO_FALLBACK_MODEL)=.*/, "$1=").replace(/(MYTRO_FALLBACK_API_KEY)=.*/, "$1="), ["modelo-ausente", "credencial-ausente"]],
  ])("A1, A4, A6 y A7: %s no pasa el diagnóstico ni mide", async (_, local, problemas) => {
    const r = await probar(local);
    expect(r).toMatchObject({ diagnostico: 1, real: 1, reemplazo: 1, peticiones: [], guardado: null, archivo: "medición anterior" });
    expect(r.carpeta).toEqual([".env.local", "salida.json"]);
    expect(r.deReal).toEqual(r.delDiagnostico);
    expect(r.deReal).toHaveLength(problemas.length);
    // Lo estructurado dice lo mismo, sin leer la consola.
    expect(validarConfiguracion()).toMatchObject({ problemas, conexion: null });
    expect(salida.join("\n")).not.toMatch(/CLAVE-FICTICIA|recurso-privado|https?:/);
  });

  it.each([
    ["A2: Azure con gpt-4.1-mini", EJEMPLO, "gpt-4.1-mini", "Azure"],
    ["A3: Ollama sin clave", "MYTRO_PROVIDER=compat\nMYTRO_FALLBACK_BASE_URL=http://localhost:11434/v1\nMYTRO_FALLBACK_MODEL=qwen3:8b\n", "qwen3:8b", "Ollama"],
    ["A3: otra API local sin clave", "MYTRO_PROVIDER=compat\nMYTRO_FALLBACK_BASE_URL=http://localhost:8080/v1\nMYTRO_FALLBACK_MODEL=local\n", "local", "otra API compatible"],
    ["respaldo permitido y otras claves: no intervienen", `${EJEMPLO.replace("MYTRO_FALLBACK=0", "MYTRO_FALLBACK=1")}GEMINI_API_KEY=${CLAVE}\nGROQ_API_KEY=${CLAVE}\n`, "gpt-4.1-mini", "Azure"],
  ])("%s", async (_, local, modelo, servicio) => {
    const r = await probar(local);
    expect(r).toMatchObject({ diagnostico: 0, real: 0, reemplazo: 0, delDiagnostico: [], guardado: { configuracion: { modelo, destino: servicio } } });
    expect(new Set(r.peticiones.map((p) => p.cuerpo.model))).toEqual(new Set([modelo]));
    expect(r.guardado!.runs.map((x) => x.estado)).toEqual(["completa", "completa", "completa", "completa"]);
    // A8
    expect(MODOS_IA.map((m) => r.guardado!.configuracion.limites[m].efectivo)).toEqual([32768, 8000, 1024]);
    expect(MODOS_IA.map((m) => r.guardado!.runs.find((x) => x.modo === m)!.peticiones!.topesSalida)).toEqual([[32768], [8000], [1024]]);
  });
});
