import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { crearCaso, huellaDe, planificarCasos, type Caso } from "../../../scripts/casos-comparativa";
import { medirComparativa, MODOS, MODOS_IA, verificarComparativa, type Comparativa, type Medicion, type Modo, type Registro } from "../../../scripts/comparativa";
import { conciliarConControl, medirControlDeterminista } from "../../../scripts/control-determinista";
import { comprobar, DESTINO, ejecutar, guardar, leerOpciones } from "../../../scripts/eval-comparativa";
import { proveedorSimulado, type Conducta } from "../../../scripts/proveedor-simulado";
import { construirEscenario } from "../abstenciones";
import type { OpcionesStrands } from "../ai/strands";
import { createDeadline } from "../deadline";
import type { MemoriaAlias } from "../memoria";
import type { PipelineOptions } from "../pipeline";

const espia = vi.hoisted(() => ({ pipeline: [] as unknown[], agente: [] as unknown[] }));
vi.mock("../pipeline", async (original) => {
  const m = await original<typeof import("../pipeline")>();
  return { ...m, runPipeline: (...a: Parameters<typeof m.runPipeline>) => (espia.pipeline.push(a[2]), m.runPipeline(...a)) };
});
vi.mock("../ai/strands", async (original) => {
  const m = await original<typeof import("../ai/strands")>();
  return { ...m, createStrandsResolver: (o: OpcionesStrands) => (espia.agente.push(o), m.createStrandsResolver(o)) };
});

const plan = planificarCasos();
const caso = (id: string) => plan.find((c) => c.id === id)!;
const carpeta = mkdtempSync(join(tmpdir(), "comparativa-"));
const red = vi.fn(() => Promise.reject(new Error("intento de usar la red")));
const VARIABLES = ["GEMINI_API_KEY", "GOOGLE_API_KEY", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "GROQ_API_KEY", "MYTRO_PROVIDER", "MYTRO_DISABLE_LLM", "MYTRO_FALLBACK", "MYTRO_FALLBACK_BASE_URL", "MYTRO_FALLBACK_MODEL", "MYTRO_FALLBACK_API_KEY", "MYTRO_FALLBACK_PERFIL"];
const COMPAT = { MYTRO_PROVIDER: "compat", MYTRO_FALLBACK_BASE_URL: "https://simulado.invalid/v1", MYTRO_FALLBACK_MODEL: "modelo-simulado", MYTRO_FALLBACK_API_KEY: "CLAVE-SINTETICA" };
const env = (vars: Record<string, string> = {}) => VARIABLES.forEach((k) => vi.stubEnv(k, vars[k] ?? ""));

beforeEach(() => {
  env();
  espia.pipeline.length = espia.agente.length = 0;
  vi.stubGlobal("fetch", red);
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  // Ninguna prueba sale a la red ni publica resultados.
  expect(red).not.toHaveBeenCalled();
  expect(existsSync(DESTINO)).toBe(false);
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});
afterAll(() => rmSync(carpeta, { recursive: true, force: true }));

async function medir(casos: Caso[], conducta?: (modo: Modo, n: number) => Conducta, extra: Partial<Medicion> = {}) {
  const doble = proveedorSimulado(conducta);
  const datos = await medirComparativa({ casos, origen: "simulada", conexion: { modelo: "modelo-simulado", transporte: { baseURL: "https://simulado.invalid/v1", apiKey: "CLAVE-SINTETICA", fetch: doble.enviar } }, ...extra });
  const de = (modo: Modo, id = casos[0].id) => datos.runs.find((r) => r.modo === modo && r.id === id)!;
  return { datos, de, peticiones: doble.peticiones };
}
/** Un mes sin empates: ningún híbrido tiene qué investigar. */
function sinEmpates(): Caso {
  const { ds } = construirEscenario({ seed: 1, variante: "inequivoco" });
  const lineas = ds.bankCsv.content.split("\n");
  return crearCaso({ id: "sin-empates", grupo: "ejemplo", seed: null, escala: null, variante: null }, { ...ds, cfdiFiles: ds.cfdiFiles.slice(0, 1), bankCsv: { ...ds.bankCsv, content: lineas.slice(0, 2).join("\n") } });
}

describe("Plan de casos", () => {
  it("tiene 16 casos en orden fijo, con huellas únicas y reproducibles", () => {
    expect(plan.map((c) => c.id)).toEqual([
      "ejemplo",
      "dificil-s1-x1", "dificil-s2-x1", "dificil-s3-x1", "dificil-s1-x2", "dificil-s2-x2", "dificil-s3-x2", "dificil-s1-x5", "dificil-s2-x5", "dificil-s3-x5",
      "ambiguo-s1", "inequivoco-s1", "ambiguo-s2", "inequivoco-s2", "ambiguo-s3", "inequivoco-s3",
    ]);
    expect(plan).toHaveLength(16);
    expect(new Set(plan.map((c) => c.huella)).size).toBe(16);
    expect(planificarCasos().map((c) => c.huella)).toEqual(plan.map((c) => c.huella));
  });

  it("la huella cambia con cualquier XML, el CSV o el RFC", () => {
    const { entrada } = caso("ejemplo");
    const [primero, ...resto] = entrada.cfdiFiles;
    const variantes = [entrada, { ...entrada, csv: entrada.csv + " " }, { ...entrada, rfc: "XAXX010101000" }, { ...entrada, cfdiFiles: [{ ...primero, content: primero.content + " " }, ...resto] }, { ...entrada, cfdiFiles: resto }];
    expect(new Set(variantes.map(huellaDe)).size).toBe(variantes.length);
  });
});

describe("A1 y A8: mismas entradas, estado aislado", () => {
  it("los cuatro modos comparten huella; los híbridos, candidatos, presupuesto y memoria vacía propia", async () => {
    const casos = [caso("ejemplo"), caso("dificil-s1-x1")];
    const { datos, de, peticiones } = await medir(casos);
    expect(verificarComparativa(datos, casos)).toEqual([]);
    for (const c of casos) {
      expect(MODOS.map((m) => de(m, c.id).huella)).toEqual(Array(4).fill(c.huella));
      expect(de("ia-csv", c.id).candidatos).toMatch(/^[0-9a-f]{64}$/);
      expect(de("strands", c.id).candidatos).toBe(de("ia-csv", c.id).candidatos);
    }
    expect(de("strands", casos[1].id).candidatos).not.toBe(de("strands", casos[0].id).candidatos);
    expect(new Set(peticiones.map((p) => `${p.cuerpo.model} ${p.url}`)).size).toBe(1);

    const opciones = espia.pipeline as PipelineOptions[];
    expect(opciones).toHaveLength(6);
    expect(opciones.map((o) => [o.rfc, o.idioma])).toEqual(casos.flatMap((c) => Array(3).fill([c.entrada.rfc, "es"])));
    const memorias = opciones.map((o) => o.memoria as MemoriaAlias);
    for (const m of memorias) expect(m).toEqual({ version: 1, alias: [] });
    expect(new Set(memorias).size).toBe(6);
    // El agente consulta la memoria de su propia ejecución.
    const agentes = espia.agente as OpcionesStrands[];
    expect(agentes).toHaveLength(2);
    for (const a of agentes) {
      expect(memorias.filter((m) => m === a.memoria)).toHaveLength(1);
      expect(a.idioma).toBe("es");
      expect(a.deadline!.remaining()).toBeLessThanOrEqual(105_000);
    }
    expect(agentes[0].deadline).not.toBe(agentes[1].deadline);
  });

  it("el orden de los modos con IA rota y el de los registros no cambia", async () => {
    const casos = ["ambiguo-s1", "ambiguo-s2", "ambiguo-s3"].map(caso);
    const { datos, de } = await medir(casos);
    expect(datos.runs.map((r) => r.modo)).toEqual([...MODOS, ...MODOS, ...MODOS]);
    expect(casos.map((c) => MODOS_IA.map((m) => de(m, c.id).turno))).toEqual([[2, 3, 4], [4, 2, 3], [3, 4, 2]]);
  });

  it("repetir un caso da el mismo informe: nada se aprende entre ejecuciones", async () => {
    const c = caso("ejemplo");
    const primera = await medir([c]);
    const segunda = await medir([c]);
    expect(segunda.datos.runs.map((r) => r.reporte)).toEqual(primera.datos.runs.map((r) => r.reporte));
  });
});

describe("A2 y A10: omisiones sin llamadas", () => {
  it.each([{}, COMPAT])("sin argumentos hay 16 corridas de reglas y 48 omisiones, haya claves o no", async (vars) => {
    env(vars);
    const cargarEntorno = vi.fn();
    const log = vi.mocked(console.log);
    expect(await ejecutar([], { cargarEntorno })).toBe(0);
    expect(cargarEntorno).not.toHaveBeenCalled();
    const lineas = log.mock.calls.map((l) => String(l[0]));
    expect(lineas.filter((l) => /^\S+ +reglas +completa/.test(l))).toHaveLength(16);
    expect(lineas.filter((l) => l.includes("omitida (sin-autorizacion)"))).toHaveLength(48);
  });

  it("una omisión no trae ninguna medición", async () => {
    const { datos } = await medir(plan.slice(0, 1), undefined, { origen: "local", conexion: { omitir: "sin-autorizacion" } });
    expect(verificarComparativa(datos, plan.slice(0, 1))).toEqual([]);
    for (const r of datos.runs.slice(1)) expect(r).toMatchObject({ estado: "omitida", motivo: "sin-autorizacion", modelo: null, reporte: null, duracionMs: null, tokens: null, costoUsd: null, herramientas: null, peticiones: null });
  });

  it.each([
    ["sin proveedor", {}, "no hay ningún proveedor"],
    ["IA apagada", { ...COMPAT, MYTRO_DISABLE_LLM: "1" }, "MYTRO_DISABLE_LLM=1"],
    ["proveedor incompatible", { GEMINI_API_KEY: "sintetica" }, "no es la API compatible"],
    ["destino implícito", { MYTRO_PROVIDER: "compat", GROQ_API_KEY: "sintetica" }, "falta el destino"],
    ["destino inválido", { ...COMPAT, MYTRO_FALLBACK_BASE_URL: "https://u:p@simulado.invalid/v1" }, "no es un destino válido"],
  ])("--real con %s explica la omisión, no llama a nadie y no escribe", async (_, vars, texto) => {
    const destino = join(carpeta, "omitida.json");
    const fetch = vi.fn();
    const codigo = await ejecutar(["--real"], { destino, fetch, cargarEntorno: () => env(vars), casos: () => [caso("ambiguo-s1")] });
    expect(codigo).toBe(1);
    expect(fetch).not.toHaveBeenCalled();
    expect(existsSync(destino)).toBe(false);
    expect(vi.mocked(console.log).mock.calls.flat().join("\n")).toContain(texto);
  });
});

describe("A3: errores, degradaciones y abstenciones", () => {
  const c = caso("inequivoco-s1");

  it("un modo agota el plazo y otro termina: se conservan los dos", async () => {
    const { datos, de } = await medir([c], (modo) => (modo === "strands" ? "cuelga" : "respalda"), { plazo: () => createDeadline(5_400) });
    expect(de("strands")).toMatchObject({ estado: "degradada", motivo: "plazo", tokens: null, consumo: "desconocido", costoUsd: null, peticiones: { porEstado: { "sin-respuesta": 1 } } });
    expect(de("strands").reporte).not.toBeNull();
    expect(de("ia-csv")).toMatchObject({ estado: "completa", motivo: null, reporte: { conciliacion: { tp: 2, fp: 0, fn: 0 } } });
    expect(verificarComparativa(datos, [c])).toEqual([]);
    expect(() => guardar(datos, DESTINO, true)).toThrow("Solo se publican corridas reales");
  }, 20_000);

  it("un fallo del servicio degrada al híbrido y deja al modelo solo sin informe", async () => {
    const { datos, de } = await medir([c], () => 503);
    expect(de("ia-csv")).toMatchObject({ estado: "degradada", motivo: "proveedor", fallos: { proveedor: 1 }, tokens: null, peticiones: { total: 2, porEstado: { "503": 2 } } });
    expect(de("strands")).toMatchObject({ estado: "degradada", motivo: "proveedor", peticiones: { total: 1 } });
    expect(de("llm-solo")).toMatchObject({ estado: "error", motivo: "proveedor", reporte: null, tokens: null });
    expect(de("ia-csv").esperaMs).toBeGreaterThan(0);
    expect(de("strands").esperaMs).toBe(0);
    expect(JSON.stringify(datos)).not.toMatch(/DETALLE-PRIVADO|CLAVE-SINTETICA|simulado\.invalid/);
    expect(verificarComparativa(datos, [c])).toEqual([]);
  });

  it("una abstención es una corrida completa, no un fallo", async () => {
    const { de } = await medir([caso("ambiguo-s1")], () => "abstiene");
    for (const modo of ["ia-csv", "strands"] as const) expect(de(modo)).toMatchObject({ estado: "completa", motivo: null, fallos: {}, resolutor: { abstenciones: 1, fallos: 0 }, reporte: { decisiones: { abstencion: { numerador: 2, denominador: 2, valor: 1 } } } });
  });

  it("sin empates no se consulta al modelo, y se distingue de no haber podido", async () => {
    const c = sinEmpates();
    const { datos, de, peticiones } = await medir([c]);
    for (const modo of ["ia-csv", "strands"] as const) expect(de(modo)).toMatchObject({ estado: "sin-consulta", motivo: "sin-empates", consumo: "sin-llamadas", tokens: { entrada: 0, salida: 0 }, peticiones: { total: 0 } });
    expect(peticiones.map((p) => p.modo)).toEqual(["llm-solo"]);
    expect(verificarComparativa(datos, [c])).toEqual([]);
  });

  it("sin etiquetas o sin casos en el denominador no se inventa un cero", async () => {
    const { de } = await medir([caso("ejemplo"), caso("ambiguo-s1")]);
    expect(de("reglas", "ejemplo").reporte!.decisiones).toBeNull();
    expect(de("reglas", "ambiguo-s1").reporte!.decisiones!.coberturaConEvidencia).toEqual({ numerador: 0, denominador: 0, valor: null });
  });
});

describe("A4: consumo y herramientas", () => {
  it("dos llamadas de 100 tokens suman 200, con sus herramientas", async () => {
    const { de } = await medir([caso("inequivoco-s1")]);
    expect(de("strands")).toMatchObject({ peticiones: { total: 2 }, consumo: "completo", tokens: { entrada: 180, salida: 20 }, herramientas: { contrastarPar: 4 }, costoUsd: null, modelo: "modelo-simulado" });
    expect(de("ia-csv")).toMatchObject({ peticiones: { total: 1 }, tokens: { entrada: 90, salida: 10 }, herramientas: {} });
    expect(de("reglas")).toMatchObject({ peticiones: { total: 0 }, tokens: { entrada: 0, salida: 0 }, costoUsd: 0, modelo: null });
  });

  it("si el servicio no informa el consumo, queda desconocido", async () => {
    const { datos, de } = await medir([caso("inequivoco-s1")], () => "sin-consumo");
    for (const modo of MODOS_IA) expect(de(modo)).toMatchObject({ estado: "completa", consumo: "desconocido", tokens: null, costoUsd: null });
    expect(verificarComparativa(datos, [caso("inequivoco-s1")])).toEqual([]);
  });
});

describe("A5: control determinista", () => {
  it("reproduce lo observado y no se mezcla con los modos", async () => {
    const control = await medirControlDeterminista(plan);
    expect(control.map((r) => [r.caso, r.huella])).toEqual(plan.map((c) => [c.id, c.huella]));
    const contar = (filtro: (c: Caso) => boolean) => {
      const rs = control.filter((_, i) => filtro(plan[i])).map((r) => r.reporte);
      return { tp: rs.reduce((n, r) => n + r.conciliacion.tp, 0), fp: rs.reduce((n, r) => n + r.conciliacion.fp, 0), fn: rs.reduce((n, r) => n + r.conciliacion.fn, 0), revision: rs.reduce((n, r) => n + r.movimientosEnRevision!, 0) };
    };
    expect(contar((c) => c.grupo === "ejemplo")).toMatchObject({ tp: 13, fp: 0, fn: 0 });
    expect(contar((c) => c.grupo === "dificil")).toMatchObject({ tp: 398, fp: 0, fn: 0 });
    expect(contar((c) => c.variante === "inequivoco")).toEqual({ tp: 6, fp: 0, fn: 0, revision: 0 });
    expect(contar((c) => c.variante === "ambiguo")).toEqual({ tp: 0, fp: 0, fn: 6, revision: 6 });
    expect(MODOS).not.toContain(control[0].control);
  });
});

describe("A6 y A7: la respuesta correcta no llega al sistema", () => {
  it("invertir la verdad de un empate ambiguo no cambia lo que recibe ni lo que decide", async () => {
    const [normal, invertido] = [false, true].map((invertirVerdad) => {
      const { seed, variante, ds, etiquetas } = construirEscenario({ seed: 1, variante: "ambiguo", invertirVerdad });
      return crearCaso({ id: "ambiguo", grupo: "abstencion", seed, escala: null, variante }, ds, etiquetas);
    });
    expect(invertido.oraculo.ds.truth).not.toEqual(normal.oraculo.ds.truth);
    expect(invertido.huella).toBe(normal.huella);
    const [a, b] = [await medir([normal]), await medir([invertido])];
    expect(b.peticiones.map((p) => p.cuerpo.messages[0])).toEqual(a.peticiones.map((p) => p.cuerpo.messages[0]));
    const decidido = (r: Registro) => [r.estado, r.candidatos, r.reporte!.movimientosEnRevision, r.reporte!.decisiones!.movimientos.map((m) => [m.txnId, m.destino]), r.resolutor?.propuestas];
    expect(b.datos.runs.map(decidido)).toEqual(a.datos.runs.map(decidido));
    const conciliado = async (c: Caso) => (({ matches, review }) => ({ matches, review }))(await conciliarConControl(c.entrada));
    expect(await conciliado(invertido)).toEqual(await conciliado(normal));
  });

  it("el oráculo solo se lee cuando el sistema ya terminó", async () => {
    const original = caso("inequivoco-s1");
    const { peticiones: esperadas } = await medir([original]);
    const doble = proveedorSimulado();
    const lecturas: number[] = [];
    const vigilado = { ...original, get oraculo() { lecturas.push(doble.peticiones.length); return original.oraculo; } } as Caso;
    await medirComparativa({ casos: [vigilado], origen: "simulada", conexion: { modelo: "modelo-simulado", transporte: { baseURL: "https://simulado.invalid/v1", fetch: doble.enviar } } });
    // Peticiones acumuladas al terminar reglas, llm-solo, ia-csv y strands; las lecturas a mitad de un modo darían otras.
    expect([...new Set(lecturas)]).toEqual([0, 1, 2, 4]);
    expect(doble.peticiones).toHaveLength(esperadas.length);
  });

  it("ninguna petición lleva etiquetas, claves del generador ni nombres del escenario", async () => {
    const casos = [caso("ejemplo"), caso("ambiguo-s1"), caso("inequivoco-s2")];
    const { peticiones } = await medir(casos);
    const cuerpos = JSON.stringify(peticiones.map((p) => p.cuerpo));
    for (const c of casos) {
      expect(Object.keys(c.entrada).sort()).toEqual(["cfdiFiles", "csv", "rfc"]);
      expect(cuerpos).not.toContain(c.id === "ejemplo" ? "F-A612.xml" : c.id);
      for (const f of c.oraculo.ds.cfdiFiles) expect(cuerpos).not.toContain(f.name);
    }
    expect(cuerpos).not.toMatch(/inequivoco|\\"truth|etiquetas|oraculo|invertirVerdad/);
  });
});

describe("A9: una regresión se detecta", () => {
  const casos = [caso("inequivoco-s1"), caso("ambiguo-s1")];
  const buscar = (d: Comparativa, modo: Modo) => d.runs.find((r) => r.modo === modo)!;

  it.each<[string, Conducta, (d: Comparativa) => void, RegExp]>([
    ["falta un registro", "respalda", (d) => void d.runs.pop(), /matriz/],
    ["un registro repetido", "respalda", (d) => void (d.runs[1] = structuredClone(d.runs[0])), /matriz/],
    ["otra entrada", "respalda", (d) => void (d.runs[2].huella = "0".repeat(64)), /matriz/],
    ["total planeado encogido", "respalda", (d) => void (d.planeados.registros = 7), /planeados/],
    ["tokens contados dos veces", "respalda", (d) => void (buscar(d, "strands").tokens!.entrada *= 2), /tokens no son la suma/],
    ["consumo desconocido como cero", "sin-consumo", (d) => void (buscar(d, "strands").tokens = { entrada: 0, salida: 0 }), /tokens no corresponden/],
    ["degradación como abstención", 503, (d) => void Object.assign(buscar(d, "strands"), { estado: "completa", motivo: null }), /debería ser degradada/],
    ["fallos sin contar", 503, (d) => void (buscar(d, "ia-csv").fallos = {}), /fallos no son/],
    ["error con informe", 503, (d) => void (buscar(d, "llm-solo").reporte = d.runs[0].reporte), /informe no corresponde/],
    ["candidatos distintos", "respalda", (d) => void (buscar(d, "ia-csv").candidatos = "otros"), /candidatos distintos/],
    ["otro modelo", "respalda", (d) => void (buscar(d, "ia-csv").modelo = "otro"), /modelo/],
    ["versión anterior", "respalda", (d) => void Object.assign(d.runs[0].reporte!, { versionEvaluador: 1 }), /versión/],
  ])("%s", async (_, conducta, dañar, mensaje) => {
    const { datos } = await medir(casos, () => conducta);
    expect(verificarComparativa(datos, casos)).toEqual([]);
    dañar(datos);
    expect(verificarComparativa(datos, casos).join("\n")).toMatch(mensaje);
  });

  it("--check falla si dos casos comparten entrada", async () => {
    expect(await comprobar([casos[0]])).toEqual([]);
    expect((await comprobar([casos[0], { ...casos[0], id: "copia" }])).join("\n")).toMatch(/misma entrada/);
  });
});

describe("Consola", () => {
  it.each([[["--check", "--real"]], [["--real", "--check", "--reemplazar"]], [["--reemplazar"]], [["--rael"]], [["real"]]])("rechaza %j antes de cualquier efecto", async (args) => {
    expect(() => leerOpciones(args)).toThrow();
    const [cargarEntorno, casos, fetch] = [vi.fn(), vi.fn(), vi.fn()];
    await expect(ejecutar(args, { cargarEntorno, casos, fetch })).rejects.toThrow();
    for (const f of [cargarEntorno, casos, fetch]) expect(f).not.toHaveBeenCalled();
  });

  it("--check recorre la matriz completa sin credenciales, red ni escritura", async () => {
    const cargarEntorno = vi.fn();
    const destino = join(carpeta, "check.json");
    expect(await ejecutar(["--check"], { cargarEntorno, destino })).toBe(0);
    expect(cargarEntorno).not.toHaveBeenCalled();
    expect(existsSync(destino)).toBe(false);
    expect(vi.mocked(console.log).mock.calls.at(-1)![0]).toContain("16 casos y 64 registros");
  }, 60_000);

  it("--real con un transporte simulado guarda completo, y exige --reemplazar antes de cargar claves o medir", async () => {
    const destino = join(carpeta, "real.json");
    const doble = proveedorSimulado();
    const cargarEntorno = vi.fn(() => env({ ...COMPAT, GROQ_API_KEY: "sintetica", GEMINI_API_KEY: "sintetica" }));
    const deps = { destino, fetch: doble.enviar, cargarEntorno, casos: () => [caso("inequivoco-s1")] };
    expect(await ejecutar(["--real"], deps)).toBe(0);
    const texto = readFileSync(destino, "utf8");
    const datos = JSON.parse(texto) as Comparativa;
    expect(datos).toMatchObject({ version: 1, versionEvaluador: 2, origen: "simulada", planeados: { casos: 1, registros: 4 }, configuracion: { proveedor: "compat", modelo: "modelo-simulado", destino: "otra API compatible", respaldo: false, plazoMs: 105_000 } });
    expect(verificarComparativa(datos, [caso("inequivoco-s1")])).toEqual([]);
    for (const secreto of ["CLAVE-SINTETICA", "simulado.invalid", "<cfdi", caso("inequivoco-s1").entrada.rfc]) expect(texto).not.toContain(secreto);

    const enviadas = doble.peticiones.length;
    cargarEntorno.mockClear();
    await expect(ejecutar(["--real"], deps)).rejects.toThrow("--reemplazar");
    expect(cargarEntorno).not.toHaveBeenCalled();
    expect(doble.peticiones).toHaveLength(enviadas);
    expect(readFileSync(destino, "utf8")).toBe(texto);

    writeFileSync(destino, "anterior");
    expect(await ejecutar(["--real", "--reemplazar"], deps)).toBe(0);
    expect(JSON.parse(readFileSync(destino, "utf8")).runs).toHaveLength(4);
    expect(readdirSync(carpeta).filter((f) => f.endsWith(".tmp"))).toEqual([]);
  });

  it("una corrida simulada no puede apuntar al archivo publicado", async () => {
    const [cargarEntorno, fetch] = [vi.fn(), vi.fn()];
    await expect(ejecutar(["--real", "--reemplazar"], { cargarEntorno, fetch })).rejects.toThrow("simulada");
    expect(cargarEntorno).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });
});
