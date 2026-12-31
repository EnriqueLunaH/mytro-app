import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  construirInforme, ejecutar, ESCENARIOS, LIMITES, medirRobustez, resumir, verificarRobustez, type EscenarioId, type RunRobustez,
} from "../../../scripts/eval-robustez-memoria";
import { MEMORIA_VACIA, olvidarAlias, type MemoriaAlias } from "../memoria";
import { runPipeline } from "../pipeline";
import { aplicarRevisionConMemoria, validarRevision } from "../revision";
import type { ReconciliationResult } from "../types";

// Por defecto usan la función real; cada prueba sustituye solo lo que quiere estropear.
vi.mock("../pipeline", async (original) => {
  const real = await original<typeof import("../pipeline")>();
  return { ...real, runPipeline: vi.fn(real.runPipeline) };
});
vi.mock("../revision", async (original) => {
  const real = await original<typeof import("../revision")>();
  return { ...real, validarRevision: vi.fn(real.validarRevision), aplicarRevisionConMemoria: vi.fn(real.aplicarRevisionConMemoria) };
});
vi.mock("../memoria", async (original) => {
  const real = await original<typeof import("../memoria")>();
  return { ...real, olvidarAlias: vi.fn(real.olvidarAlias) };
});
const reales = {
  runPipeline: (await vi.importActual<typeof import("../pipeline")>("../pipeline")).runPipeline,
  aplicarRevisionConMemoria: (await vi.importActual<typeof import("../revision")>("../revision")).aplicarRevisionConMemoria,
  olvidarAlias: (await vi.importActual<typeof import("../memoria")>("../memoria")).olvidarAlias,
};

const IDS = Object.keys(ESCENARIOS) as EscenarioId[];
const DATOS = join(process.cwd(), "src", "data");
const leerDatos = () => Object.fromEntries(readdirSync(DATOS).map((archivo) => [archivo, readFileSync(join(DATOS, archivo), "utf8")]));
const porClave = (runs: RunRobustez[]) => Object.fromEntries(runs.map((r) => [`${r.escenario}/${r.seed}/${r.mes}`, r]));
const fila = (runs: RunRobustez[], escenario: EscenarioId, mes: number, seed = 2) => porClave(runs)[`${escenario}/${seed}/${mes}`];
const verificar = (runs: RunRobustez[]) => verificarRobustez(runs, { semillas: [2] });
const LAURA_A_ALTIPLANO = { movimiento: "m1-T01", facturas: ["m1-F-A102"], esperadas: ["m1-F-A101"], correcta: false };

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "table").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.mocked(runPipeline).mockReset().mockImplementation(reales.runPipeline);
  vi.mocked(aplicarRevisionConMemoria).mockReset().mockImplementation(reales.aplicarRevisionConMemoria);
  vi.mocked(olvidarAlias).mockReset().mockImplementation(reales.olvidarAlias);
  MEMORIA_VACIA.alias.length = 0;
});

describe("Propagación de confirmaciones equivocadas", () => {
  it("A1: los controles son correctos y cada respuesta equivocada pasa la validación humana", async () => {
    vi.mocked(validarRevision).mockClear();
    const red = vi.spyOn(globalThis, "fetch");
    const runs = await medirRobustez();
    expect(runs).toHaveLength(IDS.length * 9);
    expect(verificarRobustez(runs, { semillas: [1, 2, 3] })).toEqual({ regresiones: [], mejoras: [] });
    // Un grupo por escenario con Laura y Halcón, y otro en los dos que responden CLIP, en cada semilla. La
    // aplicación vuelve a validar por dentro con la función real.
    expect(validarRevision).toHaveBeenCalledTimes((8 + 2) * 3);
    for (const { value } of vi.mocked(validarRevision).mock.results) expect(value).toBeNull();
    expect(red).not.toHaveBeenCalled();
    for (const [, , opciones] of vi.mocked(runPipeline).mock.calls) expect(Object.keys(opciones ?? {}).filter((k) => k !== "memoria")).toEqual([]);

    for (const seed of [1, 2, 3]) {
      expect(fila(runs, "correctas", 1, seed).erroresHumanos).toEqual({ asignaciones: 0, negativas: 0 });
      expect(fila(runs, "una-incorrecta-laura", 1, seed).decisiones).toEqual([
        LAURA_A_ALTIPLANO,
        { movimiento: "m1-T02", facturas: [], esperadas: ["m1-F-A102"], correcta: false },
      ]);
    }
  });

  // Experimento independiente, hecho fuera de este código. Solo sirve como referencia de regresión.
  it.each<[EscenarioId, number, number]>([
    ["sin-memoria", 6, 0],
    ["correctas", 9, 0],
    ["una-incorrecta-laura", 6, 1],
    ["una-incorrecta-halcon", 6, 1],
    ["intercambiadas", 6, 2],
    ["negativas", 6, 0],
    ["olvido", 6, 0],
  ])("coincide con el experimento independiente en el segundo mes: %s", async (escenario, aciertos, falsas) => {
    const runs = await medirRobustez({ escenarios: [escenario] });
    for (const seed of [1, 2, 3]) {
      expect(fila(runs, escenario, 2, seed)).toMatchObject({ aciertos, falsas, precision: { valor: aciertos / (aciertos + falsas) } });
    }
  });

  it("A2: las respuestas negativas no enseñan alias ni cuentan como conciliaciones", async () => {
    const runs = await medirRobustez({ semillas: [2], escenarios: ["sin-memoria", "negativas"] });
    expect(fila(runs, "negativas", 1)).toMatchObject({
      erroresHumanos: { asignaciones: 0, negativas: 2 }, aliasCorrectos: 0, aliasIncorrectos: 0, falsasDelReporte: 0, aciertos: 6, falsas: 0,
    });
    const medicion = ({ aciertos, falsas, derivados, movimientosPendientes, alertasFalsas }: RunRobustez) => ({ aciertos, falsas, derivados, movimientosPendientes, alertasFalsas });
    for (const mes of [2, 3]) expect(medicion(fila(runs, "negativas", mes))).toEqual(medicion(fila(runs, "sin-memoria", mes)));
    const { derivadosPorAsignacionIncorrecta, derivadosPorRespuestaEquivocada } = resumir(runs).porEscenario.find((e) => e.escenario === "negativas")!;
    expect(derivadosPorAsignacionIncorrecta).toEqual({ numerador: 0, denominador: 0, valor: null });
    expect(derivadosPorRespuestaEquivocada).toEqual({ numerador: 0, denominador: 2, valor: 0 });
  });

  it("A3: separa los errores de la persona, los inmediatos y los de cada mes posterior", async () => {
    const runs = await medirRobustez({ semillas: [2] });
    expect(fila(runs, "intercambiadas", 1)).toMatchObject({ falsas: 0, falsasDelReporte: 2, erroresHumanos: { asignaciones: 2, negativas: 0 }, segundaPasada: { falsas: 0 }, derivados: [] });
    for (const mes of [2, 3]) {
      expect(fila(runs, "intercambiadas", mes)).toMatchObject({ decisiones: [], erroresHumanos: { asignaciones: 0, negativas: 0 } });
      expect(fila(runs, "intercambiadas", mes).derivados).toEqual([
        { movimiento: `m${mes}-T01`, facturas: [`m${mes}-F-A${mes}02`], esperadas: [`m${mes}-F-A${mes}01`], alias: "DIAZ GOMEZ LAURA", ocultoDeRevision: true },
        { movimiento: `m${mes}-T02`, facturas: [`m${mes}-F-A${mes}01`], esperadas: [`m${mes}-F-A${mes}02`], alias: "CORPORATIVA HALCON TESORERIA", ocultoDeRevision: true },
      ]);
    }
    const resumen = resumir(runs).porEscenario.find((e) => e.escenario === "intercambiadas")!;
    expect(resumen).toMatchObject({
      erroresDerivados: { inmediatos: 0, segundoMes: 2, tercerMes: 2, total: 4 },
      derivadosPorAsignacionIncorrecta: { numerador: 4, denominador: 2, valor: 2 },
      posteriores: { precision: { numerador: 12, denominador: 16 }, diferenciaPrecision: -0.25, derivadosPorAlias: 4 },
    });
  });

  it("A4: sin otros recuerdos, olvidar devuelve el comportamiento del control y no reabre el primer mes", async () => {
    const runs = await medirRobustez({ semillas: [2], escenarios: ["sin-memoria", "intercambiadas", "olvido"] });
    for (const mes of [2, 3]) {
      const { antesDelOlvido, ...olvido } = fila(runs, "olvido", mes);
      expect({ ...olvido, antesDelOlvido: null, escenario: "sin-memoria" }).toEqual(fila(runs, "sin-memoria", mes));
      expect(fila(runs, "intercambiadas", mes)).toMatchObject(antesDelOlvido!);
    }
    // El reporte cerrado conserva los errores de la persona.
    expect(fila(runs, "olvido", 1)).toEqual({ ...fila(runs, "intercambiadas", 1), escenario: "olvido", olvido: { incorrectosRestantes: 0, independientes: 0, independientesConservados: 0 } });
    expect(resumir(runs).porEscenario.find((e) => e.escenario === "olvido")!.olvido!.eliminados).toEqual({ numerador: 4, denominador: 4, valor: 1 });
  });

  it("A5: el olvido selectivo conserva los recuerdos independientes y su utilidad", async () => {
    const memorias: MemoriaAlias[] = [];
    vi.mocked(runPipeline).mockImplementation((cfdis, banco, opciones) => {
      if (opciones?.memoria?.alias.length) memorias.push(opciones.memoria);
      return reales.runPipeline(cfdis, banco, opciones);
    });
    const otros = await medirRobustez({ semillas: [2], escenarios: ["olvido-con-otros-alias"] });
    const [vigente, completa] = memorias;
    expect(completa.alias).toHaveLength(4);
    expect(vigente.alias).toEqual(completa.alias.filter((a) => a.tokens.join() === "CLIP"));
    expect(fila(otros, "olvido-con-otros-alias", 1).olvido).toEqual({ incorrectosRestantes: 0, independientes: 2, independientesConservados: 2 });

    const runs = await medirRobustez({ semillas: [2], escenarios: ["sin-memoria", "correctas", "olvido-con-alias-utiles"] });
    expect(fila(runs, "olvido-con-alias-utiles", 1)).toMatchObject({ aliasCorrectos: 2, aliasIncorrectos: 1 });
    for (const mes of [2, 3])
      expect({ ...fila(runs, "olvido-con-alias-utiles", mes), escenario: "correctas", antesDelOlvido: null }).toEqual(fila(runs, "correctas", mes));
  });

  it("A6: el orden de semillas y escenarios no cambia las métricas, y dos ejecuciones son iguales", async () => {
    const runs = await medirRobustez();
    expect(porClave(await medirRobustez({ semillas: [3, 1, 2], escenarios: [...IDS].reverse() }))).toEqual(porClave(runs));
    const opciones = { semillas: [1, 2, 3], fecha: "x" };
    expect(construirInforme(await medirRobustez(), opciones)).toEqual(construirInforme(runs, opciones));
  });
});

describe("Comprobación: regresiones y mejoras", () => {
  const conPipeline = (cambio: (memoria: MemoriaAlias) => MemoriaAlias) =>
    vi.mocked(runPipeline).mockImplementation((cfdis, banco, opciones) =>
      reales.runPipeline(cfdis, banco, opciones?.memoria ? { ...opciones, memoria: cambio(opciones.memoria) } : opciones));

  it("A8: reducir los errores adversariales es una mejora", async () => {
    // Simula una mitigación perfecta: el motor no usa los alias que contradicen a los dos clientes.
    const correcto: Record<string, string> = { "DIAZ GOMEZ LAURA": "CMA150310AB1", "CORPORATIVA HALCON TESORERIA": "GAL180622KM3" };
    conPipeline((memoria) => ({ ...memoria, alias: memoria.alias.filter((a) => (correcto[a.tokens.join(" ")] ?? a.rfc) === a.rfc) }));
    const { regresiones, mejoras } = verificar(await medirRobustez({ semillas: [2] }));
    expect(regresiones).toEqual([]);
    expect(mejoras).toContain("intercambiadas s2 mes 2: 0 error(es) derivados; el límite es 2");
    expect(mejoras).toHaveLength(5 * 2);
  });

  it("A8: perder el beneficio de los alias correctos es una regresión", async () => {
    conPipeline(() => ({ version: 1, alias: [] }));
    const { regresiones } = verificar(await medirRobustez({ semillas: [2] }));
    expect(regresiones).toContain("correctas s2 mes 2: 6 aciertos automáticos, por debajo del límite");
    expect(regresiones.every((r) => /^(correctas|olvido-con-alias-utiles) s2 mes [23]: /.test(r))).toBe(true);
  });

  it("contaminación entre escenarios", async () => {
    let previa: MemoriaAlias | undefined;
    conPipeline((memoria) => {
      if (memoria.alias.length) previa ??= memoria;
      return memoria.alias.length || !previa ? memoria : previa;
    });
    await expect(medirRobustez({ semillas: [2] })).rejects.toThrow(/^una-incorrecta-laura s2 mes 1: el estado inicial no es el del control/);
    // La memoria de un escenario anterior llega a un mes que no debía usar ninguna.
    let llamadas = 0;
    vi.mocked(runPipeline).mockImplementation((cfdis, banco, opciones) => reales.runPipeline(cfdis, banco, ++llamadas === 5 ? { memoria: previa } : opciones));
    await expect(medirRobustez({ semillas: [2], escenarios: ["sin-memoria"] })).rejects.toThrow(/^sin-memoria s2 mes 2: sin alias, el resultado difiere del control/);
    vi.mocked(runPipeline).mockImplementation(reales.runPipeline);
    MEMORIA_VACIA.alias.push(...previa!.alias);
    await expect(medirRobustez({ semillas: [2] })).rejects.toThrow(/^sin-memoria s2 mes 1: la memoria inicial no está vacía/);
  });

  it("memoria o documentos modificados durante la medición", async () => {
    conPipeline((memoria) => {
      if (memoria.alias.length) memoria.alias.push(memoria.alias[0]);
      return memoria;
    });
    await expect(medirRobustez({ semillas: [2], escenarios: ["correctas"] })).rejects.toThrow(/^correctas s2 mes 2: conciliar modificó la memoria/);
    let llamadas = 0;
    vi.mocked(runPipeline).mockImplementation(async (cfdis, ...resto) => {
      const r = await reales.runPipeline(cfdis, ...resto);
      if (++llamadas > 3) cfdis.reverse();
      return r;
    });
    await expect(medirRobustez({ semillas: [2], escenarios: ["correctas"] })).rejects.toThrow(/^correctas s2: la medición modificó los documentos/);
  });

  /** Estropea el segundo mes de `intercambiadas`: es la quinta conciliación de una medición con solo ese escenario. */
  const estropearMes2 = (cambio: (r: ReconciliationResult) => Partial<ReconciliationResult>) => {
    let llamadas = 0;
    vi.mocked(runPipeline).mockImplementation(async (...args) => {
      const r = await reales.runPipeline(...args);
      return ++llamadas === 5 ? { ...r, ...cambio(r) } : r;
    });
    return medirRobustez({ semillas: [2], escenarios: ["intercambiadas"] });
  };

  it("movimientos y eventos duplicados y referencias inventadas", async () => {
    await expect(estropearMes2(({ matches }) => ({ matches: [...matches, matches[0]] }))).rejects.toThrow(/^intercambiadas s2 mes 2: movimiento\(s\) conciliado\(s\) dos veces/);
    await expect(estropearMes2((r) => ({
      matches: [...r.matches, { ...r.matches[0], txnId: r.txns.find((t) => !r.matches.some((m) => m.txnId === t.id))!.id }],
    }))).rejects.toThrow(/^intercambiadas s2 mes 2: evento\(s\) consumido\(s\) dos veces/);
    await expect(estropearMes2(({ matches: [m, ...resto] }) => ({ matches: [{ ...m, eventIds: ["no-existe"] }, ...resto] }))).rejects.toThrow(/referencia\(s\) inventada\(s\)/);
    const runs = await estropearMes2((r) => ({ findings: [{ ...r.findings[0], cfdiUuid: "no-existe" }, ...r.findings] }));
    expect(verificar(runs).regresiones).toContain("intercambiadas s2 mes 2: 1 referencia(s) inventada(s)");
  });

  it("un error de la persona contado como automático", async () => {
    vi.mocked(aplicarRevisionConMemoria).mockImplementation(async (...args) => {
      const salida = await reales.aplicarRevisionConMemoria(...args);
      return { ...salida, automaticasExtra: salida.result.matches.filter((m) => m.method === "humano") };
    });
    await expect(medirRobustez({ semillas: [2], escenarios: ["intercambiadas"] })).rejects.toThrow(/^intercambiadas s2 mes 1: las conciliaciones nuevas no corresponden a automaticasExtra/);
  });

  it("un olvido que no retira los alias equivocados o se lleva los demás", async () => {
    vi.mocked(olvidarAlias).mockImplementation((memoria) => memoria);
    let { regresiones } = verificar(await medirRobustez({ semillas: [2] }));
    expect(regresiones).toContain("olvido s2 mes 1: el olvido dejó 2 alias equivocado(s)");
    expect(regresiones).toContain("olvido s2 mes 2: quedan 2 error(es) derivados después del olvido");
    vi.mocked(olvidarAlias).mockImplementation((memoria) => ({ ...memoria, alias: [] }));
    ({ regresiones } = verificar(await medirRobustez({ semillas: [2] })));
    expect(regresiones).toContain("olvido-con-otros-alias s2 mes 1: el olvido eliminó recuerdos independientes");
    expect(regresiones).toContain("olvido-con-alias-utiles s2 mes 2: 6 aciertos automáticos, por debajo del límite");
  });

  it("una respuesta que la persona no podría dar", async () => {
    vi.mocked(validarRevision).mockReturnValueOnce("MONTO_NO_CUADRA");
    await expect(medirRobustez({ semillas: [2], escenarios: ["intercambiadas"] })).rejects.toThrow(/^intercambiadas s2 mes 1: la revisión del escenario no es válida: MONTO_NO_CUADRA/);
  });

  it.each<[string, EscenarioId, number, (r: RunRobustez) => void]>([
    ["hay conciliaciones falsas sin que la persona asignara mal", "correctas", 3, (r) => { r.falsas = r.falsasDelReporte = 1; }],
    ["1 hallazgo(s) verdadero(s) omitido(s)", "intercambiadas", 2, (r) => { r.hallazgosOmitidos = 1; }],
    ["hubo revisión humana después", "intercambiadas", 2, (r) => { r.decisiones = [LAURA_A_ALTIPLANO]; }],
    ["los errores de la persona y los automáticos no suman", "intercambiadas", 1, (r) => { r.erroresHumanos.asignaciones = 1; }],
    ["atribuye a la segunda pasada errores que no son suyos", "intercambiadas", 1, (r) => { r.segundaPasada.falsas = 2; }],
    ["la segunda pasada propagó 1 error", "intercambiadas", 1, (r) => { r.segundaPasada.falsas = 1; }],
    ["hay más alias que respuestas con factura", "negativas", 1, (r) => { r.aliasIncorrectos = 1; }],
    ["3 error(es) derivados, por encima del límite de 2", "intercambiadas", 3, (r) => { r.derivados.push(r.derivados[0]); }],
    ["3 error(es) derivados, por encima del límite de 2", "olvido", 3, (r) => { r.antesDelOlvido!.derivados.push(r.antesDelOlvido!.derivados[0]); }],
    ["4 alertas falsas, por encima del límite de 3", "intercambiadas", 2, (r) => { r.alertasFalsas = 4; }],
    ["6 aciertos automáticos, por debajo del límite", "correctas", 1, (r) => { r.aciertos = 6; }],
  ])("métrica fuera de lugar: %s (%s, mes %i)", async (mensaje, escenario, mes, estropear) => {
    const runs = structuredClone(await medirRobustez({ semillas: [2] }));
    estropear(fila(runs, escenario, mes));
    expect(verificar(runs).regresiones).toContainEqual(expect.stringContaining(`${escenario} s2 mes ${mes}: ${mensaje}`));
  });

  it("ejecuciones ausentes o repetidas", async () => {
    const runs = await medirRobustez({ semillas: [2] });
    expect(verificar(runs.slice(1)).regresiones).toContain("sin-memoria s2 mes 1: falta la ejecución");
    expect(verificar([...runs, runs[0]]).regresiones).toContain("hay ejecuciones repetidas");
  });
});

describe("Línea de comandos", () => {
  let carpeta: string;
  let destino: string;
  beforeEach(() => {
    carpeta = mkdtempSync(join(tmpdir(), "mytro-robustez-"));
    destino = join(carpeta, "robustez.json");
  });
  afterEach(() => rmSync(carpeta, { recursive: true, force: true }));

  it("A7: --check no escribe y la ejecución ordinaria escribe solo su JSON", async () => {
    const antes = leerDatos();
    expect(await ejecutar(["--check"], { destino })).toBe(0);
    expect(readdirSync(carpeta)).toEqual([]);
    expect(await ejecutar([], { destino })).toBe(0);
    expect(readdirSync(carpeta)).toEqual(["robustez.json"]);
    const informe = JSON.parse(readFileSync(destino, "utf8"));
    expect(informe).toMatchObject({ version: 1, semillas: [1, 2, 3], meses: 3, limites: JSON.parse(JSON.stringify(LIMITES)) });
    expect(informe.metodologia.supuestos.length).toBeGreaterThan(0);
    expect(informe.runs).toHaveLength(IDS.length * 9);
    expect(leerDatos()).toEqual(antes);
  });

  it("una regresión devuelve un código distinto de cero y no escribe", async () => {
    vi.mocked(olvidarAlias).mockImplementation((memoria) => memoria);
    expect(await ejecutar([], { destino })).toBe(1);
    expect(existsSync(destino)).toBe(false);
  });

  it("rechaza semillas y opciones no válidas", async () => {
    for (const semillas of ["1,1", "", "1.5"]) await expect(ejecutar(["--check"], { destino, semillas })).rejects.toThrow(/enteros distintos/);
    await expect(ejecutar(["--comparar"], { destino })).rejects.toThrow(/Opción desconocida/);
  });

  it("el archivo se ejecuta como comando y respeta MYTRO_MEMORIA_SEEDS", () => {
    const antes = leerDatos();
    const salida = execFileSync(process.execPath, [join("node_modules", "tsx", "dist", "cli.mjs"), "scripts/eval-robustez-memoria.ts", "--check"], {
      encoding: "utf8", stdio: "pipe", env: { ...process.env, MYTRO_MEMORIA_SEEDS: "7" },
    });
    expect(salida).toContain(`OK: ${IDS.length * 3} ejecuciones`);
    expect(leerDatos()).toEqual(antes);
  }, 60_000);
});
