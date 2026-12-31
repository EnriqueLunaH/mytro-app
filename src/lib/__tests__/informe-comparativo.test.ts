import { copyFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { planificarCasos, type Caso } from "../../../scripts/casos-comparativa";
import { medirComparativa, MODOS, verificarComparativa, type Comparativa, type Modo, type Registro } from "../../../scripts/comparativa";
import { medirControlDeterminista, type RegistroControl } from "../../../scripts/control-determinista";
import { comparar, deControl, deRegistro, emparejarMemoria, resumirAbstencion, resumirFiabilidad, resumirRecursos } from "../../../scripts/informe-calculo";
import { ejecutar, leerMemoria, reunirEntradas, RUTAS, type Rutas } from "../../../scripts/informe-comparativo";
import { filaRecursos, mostrarSuma, mostrarTasa, redactar, type Entradas } from "../../../scripts/informe-markdown";
import { medirMemoria } from "../../../scripts/memoria-comparada";
import { proveedorSimulado, type Conducta } from "../../../scripts/proveedor-simulado";
import { leerComparativa } from "../../../scripts/validar-comparativa";

const plan = planificarCasos();
const porId = (...ids: string[]) => ids.map((id) => plan.find((c) => c.id === id)!);
const carpeta = mkdtempSync(join(tmpdir(), "informe-"));
const red = vi.fn(() => Promise.reject(new Error("intento de usar la red")));
const copia = <T>(x: T): T => JSON.parse(JSON.stringify(x));

/**
 * Colección hecha con un doble. Con `origen: "real"` solo sirve para probar la lectura de una colección válida: nunca
 * sale de la carpeta temporal.
 */
async function coleccion(casos: Caso[], conducta?: (modo: Modo) => Conducta, origen: Comparativa["origen"] = "real") {
  return copia(await medirComparativa({ casos, origen, conexion: { modelo: "modelo-de-prueba", transporte: { baseURL: "https://simulado.invalid/v1", fetch: proveedorSimulado(conducta).enviar } } }));
}

let valida: Comparativa;
let reglas: Registro[];
let control: RegistroControl[];
let memoria: Entradas["memoria"];
beforeAll(async () => {
  vi.stubGlobal("fetch", red);
  valida = await coleccion(plan);
  reglas = valida.runs.filter((r) => r.modo === "reglas");
  control = await medirControlDeterminista(plan);
  memoria = { fecha: "2026-01-02T00:00:00.000Z", semillas: [1, 2, 3], meses: 3, runs: await medirMemoria() };
}, 60_000);

const original = readFileSync(RUTAS.memoria, "utf8");
beforeEach(() => {
  vi.stubGlobal("fetch", red);
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  expect(red).not.toHaveBeenCalled();
  expect(readFileSync(RUTAS.memoria, "utf8")).toBe(original);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
afterAll(() => rmSync(carpeta, { recursive: true, force: true }));

let n = 0;
/** Rutas propias de cada prueba, con el estudio de memoria real y sin colección. */
function rutas(comparativa?: unknown): Rutas {
  const base = join(carpeta, String(++n));
  const r = { comparativa: `${base}-comparativa.json`, memoria: `${base}-memoria.json`, informe: `${base}-docs-informe.md` };
  copyFileSync(RUTAS.memoria, r.memoria);
  if (comparativa !== undefined) writeFileSync(r.comparativa, typeof comparativa === "string" ? comparativa : JSON.stringify(comparativa));
  return r;
}
const mensajes = () => vi.mocked(console.error).mock.calls.flat().join("\n");
const entradas = (extra: Partial<Entradas> = {}): Entradas => ({ casos: plan, registros: valida.runs, medicion: { fecha: valida.fecha, configuracion: valida.configuracion }, control, memoria, ...extra });
const buscar = (c: Comparativa, modo: Modo, id = "ejemplo") => c.runs.find((r) => r.modo === modo && r.id === id)!;
const seccion = (md: string, numero: number) => md.slice(md.indexOf(`\n## ${numero}. `), md.includes(`\n## ${numero + 1}. `) ? md.indexOf(`\n## ${numero + 1}. `) : undefined);

describe("A1: comparaciones sobre casos comunes", () => {
  it("con tres casos y una omisión, compara dos y explica la que falta sin perderla del total", async () => {
    const casos = porId("ejemplo", "ambiguo-s1", "inequivoco-s1");
    const { runs } = await coleccion(casos);
    const omitida = (r: Registro): Registro => ({ ...r, estado: "omitida", motivo: "proveedor-incompatible", modelo: null, fallos: {}, reporte: null, duracionMs: null, esperaMs: null, peticiones: null, consumo: null, tokens: null, costoUsd: null, herramientas: null, resolutor: null, candidatos: null, turno: null });
    const conOmision = runs.map((r) => (r.modo === "strands" && r.id === "ambiguo-s1" ? omitida(r) : r));
    const de = (m: Modo) => conOmision.filter((r) => r.modo === m);
    const c = comparar(casos, de("ia-csv").map(deRegistro), de("strands").map(deRegistro));
    expect(c.comunes).toEqual(["ejemplo", "inequivoco-s1"]);
    expect(c.excluidos).toEqual([{ caso: "ambiguo-s1", motivos: [{ lado: "variante", motivo: "omitida:proveedor-incompatible" }] }]);
    expect(c.base.casos).toBe(2);
    expect(resumirFiabilidad(de("strands"), 3)).toMatchObject({ planeados: 3, intentados: 2, estados: { omitida: 1 }, finalizacion: { numerador: 2, denominador: 3 }, omisiones: { "proveedor-incompatible": 1 } });
    const md = redactar(entradas({ casos, registros: conOmision, control: control.filter((k) => casos.some((x) => x.huella === k.huella)) }));
    expect(md).toContain("| `strands` vs `ia-csv` | 2/3 | 1 |");
    expect(md).toContain("- `strands` vs `ia-csv`: 1 (ambiguo-s1) excluded. `strands` omitted, active provider not compatible.");
  });

  it("no atribuye a un híbrido lo que el control también resuelve", () => {
    const de = (m: Modo) => valida.runs.filter((r) => r.modo === m).map(deRegistro);
    const frenteAReglas = comparar(plan, de("reglas"), de("ia-csv"));
    const frenteAControl = comparar(plan, control.map(deControl), de("ia-csv"));
    expect(frenteAReglas.asociaciones.soloVariante).toBe(70);
    expect(frenteAControl.asociaciones).toEqual({ ambas: 417, soloBase: 0, soloVariante: 0 });
    expect(seccion(redactar(entradas()), 5)).toContain("| `ia-csv`, beyond the control | 0 (16/16 cases) |");
  });
});

describe("A2: recursos", () => {
  const corrida = (extra: Partial<Registro>): Registro => ({ ...buscar(valida, "strands"), duracionMs: 12_000, esperaMs: 5_000, tokens: { entrada: 90, salida: 10 }, consumo: "completo", costoUsd: null, ...extra });

  it("12 segundos con 5 de espera y sin tarifa", () => {
    expect(filaRecursos("strands", resumirRecursos([corrida({})]))).toEqual(["strands", 1, "12.00 s", "12.00 s", "12.00 s", "5.00 s", "90", "10", "Unknown"]);
  });

  it("distingue cero medido, dato desconocido, parcial y sin medición", () => {
    expect(filaRecursos("x", resumirRecursos([corrida({ costoUsd: 0, esperaMs: 0 })])).slice(-4)).toEqual(["0.00 s", "90", "10", "$0.0000"]);
    expect(filaRecursos("x", resumirRecursos([corrida({ costoUsd: 0.5 }), corrida({ tokens: null, consumo: "desconocido" })])).slice(-3)).toEqual(["Unknown (at least 90; 1 of 2 runs reported it)", "Unknown (at least 10; 1 of 2 runs reported it)", "Unknown (at least $0.5000; 1 of 2 runs reported it)"]);
    expect(filaRecursos("x", resumirRecursos([corrida({ consumo: "parcial" })])).slice(-3)).toEqual(["Unknown", "Unknown", "Unknown"]);
    expect(filaRecursos("x", resumirRecursos([]))).toEqual(["x", 0, ...Array(7).fill("Not measured")]);
  });
});

describe("A3: memoria entre meses", () => {
  it("lo que desbloquea una confirmación solo cuenta en automaticasExtra", () => {
    const [entre, inmediata] = (["entre-meses", "inmediata"] as const).map((b) => memoria.runs.find((r) => r.brazo === b && r.seed === 1 && r.mes === 1)!);
    expect(inmediata).toMatchObject({ automaticasExtra: 1, confirmacionesHumanas: entre.confirmacionesHumanas, aciertos: { iniciales: entre.aciertos.iniciales, segundaPasada: 1 } });
    const { pares, total } = emparejarMemoria(memoria.runs, "entre-meses", "inmediata");
    expect(pares).toHaveLength(9);
    expect(total).toEqual({ iniciales: 0, confirmaciones: 0, grupos: 0, extra: 3, alertasFalsas: -9, finales: 3 });
    expect(emparejarMemoria(memoria.runs, "sin-memoria", "entre-meses").total).toEqual({ iniciales: 18, confirmaciones: -12, grupos: -6, extra: 0, alertasFalsas: -18, finales: 6 });
  });

  it("exige la misma semilla y mes en ambas modalidades", () => {
    expect(() => emparejarMemoria(memoria.runs.slice(0, -1), "entre-meses", "inmediata")).toThrow("no cubren las mismas");
  });

  it("acepta el estudio guardado y rechaza uno alterado", async () => {
    const guardado = JSON.parse(original);
    expect(await leerMemoria(guardado)).toMatchObject({ ok: true });
    expect(await leerMemoria({ ...guardado, fecha: "2020-01-01T00:00:00.000Z" })).toMatchObject({ ok: true });
    const conCampo = (dañar: (d: typeof guardado) => void) => { const d = copia(guardado); dañar(d); return leerMemoria(d); };
    for (const dañar of [
      (d: typeof guardado) => void d.runs[0].aciertos.iniciales++,
      (d: typeof guardado) => void (d.resumen.porBrazo[1].aciertos.finales = 99),
      (d: typeof guardado) => void d.runs.pop(),
      (d: typeof guardado) => void (d.version = 1),
      (d: typeof guardado) => void (d.runs[0].antes.contable = null),
      (d: typeof guardado) => void delete d.runs,
      (d: typeof guardado) => void (d.fecha = "hoy"),
    ]) expect((await conCampo(dañar)).ok).toBe(false);
    for (const raro of [null, 3, "x", [], {}]) expect((await leerMemoria(raro)).ok).toBe(false);
  }, 30_000);
});

describe("A5 y A6: sin mediciones reales", () => {
  it("reproduce los conteos independientes y no publica nada de los modos con IA", async () => {
    const r = rutas();
    expect(await ejecutar([], r)).toBe(0);
    const md = readFileSync(r.informe, "utf8");
    expect(md).toContain("| `reglas` (rules only) | 16/16 | 347 | 0 | 76 | 100.0 % (347/347) | 82.0 % (347/423) | 31 | 76 |");
    expect(md).toContain("| Total | 423 | 347 | 417 | 0 | 0 | 76 | 6 |");
    expect(md).toContain("Review groups go from 31 to 3.");
    for (const linea of md.split("\n").filter((l) => /^\| `(llm-solo|ia-csv|strands)`/.test(l))) expect(linea, linea).toContain("Not measured");
    expect(md).toMatch(/`llm-solo`, `ia-csv`, `strands`: not measured/);
    expect(md).toContain("npm run eval:comparativa -- --real");
    expect(md).not.toMatch(/modelo-|simulado\.invalid|\d ms\b/);
    expect(existsSync(r.comparativa)).toBe(false);
    // Es el que está en el repositorio, salvo que ya exista una medición real.
    if (!existsSync(RUTAS.comparativa)) expect(readFileSync(RUTAS.informe, "utf8").replace(/\r\n/g, "\n")).toBe(md);
  }, 30_000);

  it("tiene las once secciones, sin rutas del equipo ni valores rotos", async () => {
    const { runs } = await medirComparativa({ casos: plan, origen: "local", conexion: { omitir: "sin-autorizacion" } });
    for (const md of [redactar(entradas()), redactar(entradas({ registros: runs, medicion: null }))]) {
      expect([...md.matchAll(/^## (\d+)\. /gm)].map((m) => Number(m[1]))).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
      expect(md).not.toMatch(/undefined|NaN|\[object|Infinity|[A-Z]:\\|\/Users\/|\r/);
      // Cada fila tiene las columnas de su cabecera.
      for (const bloque of md.split("\n\n").filter((b) => b.startsWith("|"))) expect(new Set(bloque.split("\n").map((l) => l.replace(/\\\|/g, "").split("|").length)).size, bloque).toBe(1);
    }
  });
});

describe("A7: una colección alterada no se publica", () => {
  const conCambio = (dañar: (c: Comparativa) => void) => { const c = copia(valida); dañar(c); return c; };
  const inflar = (r: Registro) => { r.reporte!.conciliacion.tp += 1000; r.reporte!.contable.correctas += 1000; };

  it("la original es válida", () => {
    expect(leerComparativa(valida, plan, reglas)).toMatchObject({ ok: true });
  });

  it.each<[string, (c: Comparativa) => unknown, RegExp]>([
    ["semilla 999 en un registro", (c) => (buscar(c, "strands").seed = 999), /ejemplo strands: matriz/],
    ["semilla 999 en un caso", (c) => (c.casos[1].seed = 999), /los casos no son los planeados/],
    ["escala 999 en un registro", (c) => (buscar(c, "ia-csv", "dificil-s1-x5").escala = 999), /dificil-s1-x5 ia-csv: matriz/],
    ["escala 999 en un caso", (c) => (c.casos[1].escala = 999), /los casos no son los planeados/],
    ["grupo cambiado", (c) => (buscar(c, "reglas").grupo = "dificil"), /ejemplo reglas: matriz/],
    ["variante cambiada", (c) => (buscar(c, "strands", "ambiguo-s1").variante = "inequivoco"), /ambiguo-s1 strands: matriz/],
    ["1000 aciertos de más", (c) => inflar(buscar(c, "strands")), /no las 13 conciliaciones esperadas/],
    ["1000 aciertos de más en reglas", (c) => inflar(buscar(c, "reglas")), /conciliaciones esperadas/],
    ["un falso positivo oculto en reglas", (c) => (buscar(c, "reglas").reporte!.idsInventados = 4), /reglas vigentes/],
    ["un acierto movido desde los faltantes", (c) => { const r = buscar(c, "reglas").reporte!; r.conciliacion.tp++; r.conciliacion.fn--; }, /precisión o cobertura/],
    ["precisión retocada", (c) => (buscar(c, "strands").reporte!.conciliacion.precision = 0.5), /precisión o cobertura/],
    ["conteo negativo", (c) => (buscar(c, "strands").reporte!.conciliacion.fp = -1), /conciliacion\.fp/],
    ["conteo decimal", (c) => (buscar(c, "strands").reporte!.enRevision = 1.5), /enRevision/],
    ["tasa imposible", (c) => (buscar(c, "strands", "ambiguo-s1").reporte!.decisiones!.abstencion = { numerador: 3, denominador: 2, valor: 1 }), /numerador/],
    ["tasa sin denominador como éxito", (c) => (buscar(c, "strands", "ambiguo-s1").reporte!.decisiones!.coberturaConEvidencia.valor = 1), /una tasa no corresponde/],
    ["decisiones borradas", (c) => (buscar(c, "strands", "ambiguo-s1").reporte!.decisiones = null), /las decisiones no corresponden/],
    ["peticiones null", (c) => (buscar(c, "strands").peticiones = null), /le faltan peticiones/],
    ["duración null", (c) => (buscar(c, "strands").duracionMs = null), /le faltan peticiones, consumo, duración/],
    ["traza null", (c) => (buscar(c, "strands").resolutor = null), /falta la traza/],
    ["esperas mayores que la duración", (c) => (buscar(c, "strands").esperaMs = 9_999_999), /las esperas superan/],
    ["tokens inflados", (c) => (buscar(c, "strands").tokens!.entrada += 5), /los tokens no son la suma/],
    ["herramientas infladas", (c) => (buscar(c, "strands").herramientas!.contrastarPar += 5), /las herramientas no son la suma/],
    ["costo negativo", (c) => (buscar(c, "strands").costoUsd = -1), /costoUsd/],
    ["motivo ajeno al estado", (c) => (buscar(c, "strands").motivo = "plazo"), /el motivo no corresponde/],
    ["registro duplicado", (c) => c.runs.push(copia(c.runs[0])), /ejemplo reglas está repetido/],
    ["registro que falta", (c) => c.runs.splice(3, 1), /falta ejemplo strands/],
    ["huella equivocada", (c) => (buscar(c, "strands").huella = "0".repeat(64)), /ejemplo strands: matriz/],
    ["total previsto cambiado", (c) => (c.planeados.registros = 60), /totales planeados/],
    ["colección simulada", (c) => (c.origen = "simulada"), /una colección simulada no se puede publicar/],
    ["colección local", (c) => (c.origen = "local"), /una colección local no se puede publicar/],
    ["versión de colección", (c) => ((c as { version: number }).version = 2), /versión incompatible/],
    ["versión del evaluador", (c) => ((c as { versionEvaluador: number }).versionEvaluador = 1), /versión incompatible/],
    ["sin registros", (c) => delete (c as Partial<Comparativa>).runs, /runs/],
    ["informe vacío", (c) => ((buscar(c, "strands") as { reporte: unknown }).reporte = {}), /reporte\.conciliacion/],
  ])("%s", (_, dañar, mensaje) => {
    const r = leerComparativa(conCambio((c) => void dañar(c)), plan, reglas);
    expect(r.ok).toBe(false);
    expect(r.ok ? "" : r.errores.join("\n")).toMatch(mensaje);
  });

  it.each([null, undefined, 7, "x", true, [], {}, { version: 1, versionEvaluador: 2 }, { version: 1, versionEvaluador: 2, origen: "real" }, { version: 1, versionEvaluador: 2, origen: "real", runs: [null], casos: 3 }])("un valor cualquiera da un diagnóstico, no una excepción: %j", (dato) => {
    const r = leerComparativa(dato, plan, reglas);
    expect(r.ok ? [] : r.errores).not.toEqual([]);
  });

  it("quitar o vaciar cualquier campo de un registro nunca lanza", () => {
    const claves = Object.keys(valida.runs[0]) as (keyof Registro)[];
    for (const modo of MODOS) for (const k of claves) for (const valor of [undefined, null, {}, [], -1, "x"]) {
      const c = { ...valida, runs: valida.runs.map((r) => (r.modo === modo && r.id === "ambiguo-s1" ? { ...r, [k]: valor } : r)) };
      expect(() => leerComparativa(c, plan, reglas), `${modo}.${k}=${JSON.stringify(valor)}`).not.toThrow();
    }
  }, 60_000);

  it.each([
    ["JSON truncado", () => JSON.stringify(valida).slice(0, 5000)],
    ["archivo vacío", () => ""],
    ["no es JSON", () => "hola"],
    ["colección simulada", () => ({ ...valida, origen: "simulada" })],
    ["registro duplicado", () => ({ ...valida, runs: [...valida.runs, valida.runs[0]] })],
  ])("%s: código 1, diagnóstico y el informe anterior intacto", async (_, dato) => {
    const r = rutas(dato());
    writeFileSync(r.informe, "informe anterior");
    for (const args of [[], ["--check"]]) expect(await ejecutar(args, r)).toBe(1);
    expect(mensajes()).toMatch(/eval-comparativa-v1\.json: \S/);
    expect(mensajes()).not.toContain("TypeError");
    expect(readFileSync(r.informe, "utf8")).toBe("informe anterior");
  }, 30_000);

  it("sin el estudio de memoria, o con uno malformado, tampoco se escribe", async () => {
    const r = rutas();
    writeFileSync(r.memoria, "{");
    expect(await ejecutar([], r)).toBe(1);
    rmSync(r.memoria);
    expect(await ejecutar([], r)).toBe(1);
    expect(mensajes()).toContain("npm run eval:memoria -- --comparar");
    expect(existsSync(r.informe)).toBe(false);
  });
});

describe("A8: tasas sin denominador", () => {
  it("se muestran como N/A, y casi todo no se redondea a 100 %", () => {
    expect(mostrarTasa({ numerador: 0, denominador: 0, valor: null })).toBe("N/A");
    expect(mostrarTasa({ numerador: 9999, denominador: 10_000, valor: 0.9999 })).toBe("99.9 % (9999/10000)");
    expect(mostrarTasa({ numerador: 0, denominador: 6, valor: 0 })).toBe("0.0 % (0/6)");
    expect(mostrarSuma({ total: 0, conocidos: 0, esperados: 2 })).toBe("Unknown");
    expect(mostrarSuma({ total: 0, conocidos: 2, esperados: 2 })).toBe("0");
  });

  it("el informe nunca publica un 100 % de nada", () => {
    // El modelo solo del doble no afirma ninguna conciliación: el evaluador le da precisión 1.
    expect(buscar(valida, "llm-solo").reporte!.conciliacion).toMatchObject({ tp: 0, fp: 0, precision: 1 });
    const md = redactar(entradas());
    expect(seccion(md, 4)).toContain("| `llm-solo` (model alone) | 16/16 | 0 | 0 | 423 | N/A | 0.0 % (0/423) |");
    for (const [, a, b] of md.matchAll(/100\.0 % \((\d+)\/(\d+)\)/g)) expect([a, Number(b) > 0]).toEqual([b, true]);
  });
});

describe("A9: degradaciones y errores", () => {
  it("un fallo no mejora la abstención ni desaparece de los denominadores", async () => {
    const casos = porId("ambiguo-s1", "ambiguo-s2", "inequivoco-s1");
    const de = (c: Comparativa, m: Modo) => c.runs.filter((r) => r.modo === m);
    const abstencion = (c: Comparativa, m: Modo) => resumirAbstencion(de(c, m).map((r, i) => ({ caso: casos[i], reporte: r.reporte })));
    const legitima = await coleccion(casos, () => "abstiene");
    const fallida = await coleccion(casos, () => 503);
    expect(verificarComparativa(fallida, casos)).toEqual([]);
    for (const m of ["ia-csv", "strands"] as const) {
      expect(abstencion(legitima, m)).toMatchObject({ abstencion: { numerador: 4, denominador: 4 }, sinAsignarPorFallo: 0 });
      // El evaluador por sí solo no las distingue.
      expect(de(fallida, m)[0].reporte!.decisiones!.abstencion.valor).toBe(1);
      expect(abstencion(fallida, m)).toMatchObject({ abstencion: { numerador: 0, denominador: 4 }, revisionExplicita: 0, sinAsignarPorFallo: 4 });
      expect(resumirFiabilidad(de(fallida, m), 3)).toMatchObject({ estados: { degradada: 3 }, finalizacion: { numerador: 0, denominador: 3 }, conResultado: { numerador: 3, denominador: 3 }, empates: { abstenciones: 0, fallos: { proveedor: 3 } } });
    }
    expect(abstencion(fallida, "llm-solo")).toMatchObject({ ambiguos: 4, sinResultado: 4, abstencion: { numerador: 0, denominador: 4 } });
    expect(resumirFiabilidad(de(fallida, "llm-solo"), 3)).toMatchObject({ conResultado: { numerador: 0, denominador: 3 }, errores: { proveedor: 3 } });

    const md = redactar(entradas({ casos, registros: fallida.runs, control: control.filter((k) => casos.some((x) => x.huella === k.huella)) }));
    expect(seccion(md, 6)).toContain("| `strands` (rules + Strands agent) | 4 | 0.0 % (0/4) | 0 | 0 | 4 |");
    expect(seccion(md, 7)).toContain("| `llm-solo` (model alone) | 3 | 0 | 0 | 0 | 3 | 0 | 0.0 % (0/3) | 0.0 % (0/3) |");
    expect(seccion(md, 4)).toContain("| `llm-solo` (model alone) | 0/3 | N/A |");
    expect(md).toContain("`llm-solo`: failed (provider failure: 3)");
  }, 30_000);
});

describe("A4, A10 y A11: reproducible", () => {
  it.each([["sin colección", false], ["con una colección válida", true]])("%s, dos generaciones son idénticas y --check detecta una edición sin escribir", async (_, conColeccion) => {
    const r = rutas(conColeccion ? valida : undefined);
    expect(await ejecutar([], r)).toBe(0);
    const primera = readFileSync(r.informe);
    expect(await ejecutar([], r)).toBe(0);
    expect(readFileSync(r.informe).equals(primera)).toBe(true);
    expect(await ejecutar(["--check"], r)).toBe(0);
    // Git para Windows puede descargarlo con CRLF.
    writeFileSync(r.informe, primera.toString().replace(/\n/g, "\r\n"));
    expect(await ejecutar(["--check"], r)).toBe(0);

    const editado = primera.toString().replace("347", "423");
    writeFileSync(r.informe, editado);
    const antes = readdirSync(carpeta).sort();
    expect(await ejecutar(["--check"], r)).toBe(1);
    expect(mensajes()).toMatch(/desde la línea \d+/);
    expect(readFileSync(r.informe, "utf8")).toBe(editado);
    expect(readdirSync(carpeta).sort()).toEqual(antes);
    rmSync(r.informe);
    expect(await ejecutar(["--check"], r)).toBe(1);
    expect(existsSync(r.informe)).toBe(false);
  }, 60_000);

  it("el orden de las claves del archivo no cambia el informe", async () => {
    const alReves = (x: unknown): unknown => (Array.isArray(x) ? x.map(alReves) : x && typeof x === "object" ? Object.fromEntries(Object.entries(x).reverse().map(([k, v]) => [k, alReves(v)])) : x);
    const [a, b] = [await reunirEntradas(rutas(valida)), await reunirEntradas(rutas(alReves(valida)))];
    expect(a.ok && b.ok && redactar(a.datos) === redactar(b.datos)).toBe(true);
  }, 30_000);

  it.each([[["--real"]], [["--check", "--real"]], [["--check", "--check"]], [["x"]]])("rechaza %j", async (args) => {
    await expect(ejecutar(args, rutas())).rejects.toThrow("solo admite --check");
  });
});

it("A12: CI ejecuta las verificaciones de 010, 015 y 016 una sola vez", () => {
  const ci = readFileSync(join(process.cwd(), ".github", "workflows", "ci.yml"), "utf8");
  for (const paso of ["eval:memoria:check", "eval:comparativa:check", "eval:informe:check"]) expect(ci.split(`npm run ${paso}`)).toHaveLength(2);
  expect(ci).not.toContain("--real");
});
