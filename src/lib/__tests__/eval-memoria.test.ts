import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ejecutar, medirMemoria } from "../../../scripts/eval-memoria";
import {
  agregar, clavesDeHallazgos, construirComparativa, MODALIDADES, proporcion, verificarComparativa, type Modalidad, type RunComparado,
} from "../../../scripts/memoria-comparada";
import { evaluate, VERSION_EVALUADOR, type EvalReportActual } from "../evaluate";
import { MEMORIA_VACIA } from "../memoria";
import { runPipeline } from "../pipeline";
import { buildRecurringMonths } from "../recurrente";
import { aplicarRevision, aplicarRevisionConMemoria, type RevisionConMemoria } from "../revision";
import type { ReconciliationResult } from "../types";

// Por defecto usan la función real; cada prueba sustituye solo la llamada que quiere estropear.
vi.mock("../pipeline", async (original) => {
  const real = await original<typeof import("../pipeline")>();
  return { ...real, runPipeline: vi.fn(real.runPipeline) };
});
vi.mock("../revision", async (original) => {
  const real = await original<typeof import("../revision")>();
  return { ...real, aplicarRevision: vi.fn(real.aplicarRevision), aplicarRevisionConMemoria: vi.fn(real.aplicarRevisionConMemoria) };
});
const reales = {
  pipeline: (await vi.importActual<typeof import("../pipeline")>("../pipeline")).runPipeline,
  ...(await vi.importActual<typeof import("../revision")>("../revision")),
};

const PREDETERMINADA = { semillas: [1, 2, 3], meses: 3 };
const DATOS = join(process.cwd(), "src", "data");
const leerDatos = () => Object.fromEntries(readdirSync(DATOS).map((archivo) => [archivo, readFileSync(join(DATOS, archivo), "utf8")]));
const clave = (r: RunComparado) => `${r.brazo} s${r.seed} mes ${r.mes}`;
const de = (runs: RunComparado[], brazo: Modalidad, mes?: number) => agregar(runs.filter((r) => r.brazo === brazo && (!mes || r.mes === mes)));

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "table").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.mocked(runPipeline).mockReset().mockImplementation(reales.pipeline);
  vi.mocked(aplicarRevision).mockReset().mockImplementation(reales.aplicarRevision);
  vi.mocked(aplicarRevisionConMemoria).mockReset().mockImplementation(reales.aplicarRevisionConMemoria);
  MEMORIA_VACIA.alias.length = 0;
});

describe("Medición de las tres modalidades", () => {
  it("A1 y A4: 27 ejecuciones únicas y el mismo estado inicial en el primer mes", async () => {
    const red = vi.spyOn(globalThis, "fetch");
    const runs = await medirMemoria();
    expect(new Set(runs.map(clave)).size).toBe(27);
    for (const brazo of MODALIDADES) expect(runs.filter((r) => r.brazo === brazo)).toHaveLength(9);
    for (const seed of [1, 2, 3]) {
      const primeros = runs.filter((r) => r.seed === seed && r.mes === 1);
      for (const r of primeros) expect(r).toMatchObject({ antes: primeros[0].antes, grupos: primeros[0].grupos, movimientos: primeros[0].movimientos, aliasAlIniciar: 0 });
    }
    expect(verificarComparativa(runs, PREDETERMINADA)).toEqual([]);
    expect(red).not.toHaveBeenCalled();
    for (const [, , opciones] of vi.mocked(runPipeline).mock.calls) expect(Object.keys(opciones ?? {}).filter((k) => k !== "memoria")).toEqual([]);
  });

  it("A2: en el primer mes, la segunda pasada suma tres aciertos y retira nueve alertas falsas", async () => {
    const runs = await medirMemoria();
    const [mensual, inmediata] = [de(runs, "entre-meses", 1), de(runs, "inmediata", 1)];
    expect(inmediata).toMatchObject({ automaticasExtra: 3, alertasRetiradas: 9, falsosPositivosRetirados: 9, verdaderasRetiradas: 0, alertasNuevas: 0, idsInventados: 0 });
    expect(inmediata.aciertos.finales - mensual.aciertos.finales).toBe(3);
    expect(inmediata.aciertos.humanas).toBe(mensual.aciertos.humanas);
    expect(mensual.hallazgosDespues.falsos - inmediata.hallazgosDespues.falsos).toBe(9);
    for (const mes of [2, 3]) expect(de(runs, "inmediata", mes)).toMatchObject({ automaticasExtra: 0, alertasRetiradas: 0 });
  });

  // Medición independiente, hecha fuera de este código. Solo sirve como referencia de regresión.
  it.each([
    ["sin-memoria", { iniciales: 54, porMemoriaPrevia: 0, humanas: 36, segundaPasada: 0, finales: 90 }, 36, 18, 27],
    ["entre-meses", { iniciales: 72, porMemoriaPrevia: 18, humanas: 24, segundaPasada: 0, finales: 96 }, 24, 12, 9],
    ["inmediata", { iniciales: 72, porMemoriaPrevia: 18, humanas: 24, segundaPasada: 3, finales: 99 }, 24, 12, 0],
  ] as const)("coincide con la medición independiente: %s", async (brazo, aciertos, confirmacionesHumanas, gruposAtendidos, falsos) => {
    expect(de(await medirMemoria(), brazo)).toMatchObject({
      esperadas: 99, aciertos, confirmacionesHumanas, gruposAtendidos, falsas: { finales: 0 }, hallazgosDespues: { falsos },
    });
  });

  it("A3 y A4: el orden de las semillas no cambia los resultados y dos ejecuciones son iguales", async () => {
    const ordenar = (runs: RunComparado[]) => Object.fromEntries(runs.map((r) => [clave(r), r]));
    const runs = await medirMemoria();
    expect(ordenar(await medirMemoria({ semillas: [3, 1, 2] }))).toEqual(ordenar(runs));
    const opciones = { ...PREDETERMINADA, fecha: "x" };
    expect(construirComparativa(await medirMemoria(), opciones)).toEqual(construirComparativa(runs, opciones));
  });

  it("A3: un grupo que otra confirmación retiró de la cola no se confirma", async () => {
    const retirar = (r: ReconciliationResult) => ({ ...r, review: [] });
    vi.mocked(aplicarRevision).mockImplementation((...args) => {
      const salida = reales.aplicarRevision(...args);
      return { ...salida, result: retirar(salida.result) };
    });
    vi.mocked(aplicarRevisionConMemoria).mockImplementation(async (...args) => {
      const salida = await reales.aplicarRevisionConMemoria(...args);
      return { ...salida, result: retirar(salida.result) };
    });
    const runs = await medirMemoria({ semillas: [1], meses: 1 });
    for (const r of runs) expect(r).toMatchObject({ grupos: 2, gruposAtendidos: 1, confirmacionesHumanas: 2 });
    expect(aplicarRevisionConMemoria).toHaveBeenCalledTimes(1);
  });

  it("R5: una respuesta negativa cuenta como decisión humana, no como acierto", async () => {
    // Sin una de las facturas de CLIP, la persona responde «ninguna» para uno de los dos depósitos.
    const [ds] = buildRecurringMonths({ seed: 1, meses: 1 });
    const oculto = ds.truth.matches["m1-T04"];
    vi.mocked(runPipeline).mockImplementation(async (cfdis, ...resto) =>
      reales.pipeline(cfdis.filter((f) => !f.content.toUpperCase().includes(ds.uuidByKey[oculto[0]].toUpperCase())), ...resto));
    const runs = await medirMemoria({ semillas: [1], meses: 1 });
    for (const r of runs) {
      expect(r.confirmacionesNegativas).toBe(1);
      expect(r.aciertos.humanas).toBe(r.confirmacionesHumanas - 1);
    }
  });

  it("las claves de hallazgo clasifican igual que evaluate y no juntan referencias desconocidas", async () => {
    const [ds] = buildRecurringMonths({ seed: 1, meses: 1 });
    const result = await runPipeline(ds.cfdiFiles, { ...ds.bankCsv, kind: "csv" });
    const verdad = new Set(ds.truth.findings.map((f) => `${f.code}:${f.ref}`));
    const claves = [...clavesDeHallazgos([...result.findings, ...result.findings], ds)];
    const { tp, fp } = evaluate(result, ds).hallazgos;
    expect([claves.filter((c) => verdad.has(c)).length, claves.filter((c) => !verdad.has(c)).length]).toEqual([tp, fp]);
    const inventados = ["a", "b"].map((cfdiUuid) => ({ ...result.findings[0], cfdiUuid, txnId: undefined }));
    expect(clavesDeHallazgos(inventados, ds).size).toBe(2);
  });
});

describe("A5: detección de regresiones", () => {
  type Cambio = (salida: RevisionConMemoria) => Partial<RevisionConMemoria>;
  /** Estropea la primera confirmación de `inmediata` en la semilla 2: es la que activa la segunda pasada. */
  function estropearPasada(cambio: Cambio) {
    let confirmaciones = 0;
    vi.mocked(aplicarRevisionConMemoria).mockImplementation(async (...args) => {
      const salida = await reales.aplicarRevisionConMemoria(...args);
      return ++confirmaciones === 1 ? { ...salida, ...cambio(salida) } : salida;
    });
    return medirMemoria({ semillas: [2] });
  }
  /** Estropea el resultado inicial de una modalidad y un mes de la semilla 2. */
  function estropearInicial(brazo: Modalidad, mes: number, cambio: (r: ReconciliationResult) => Partial<ReconciliationResult>) {
    let llamadas = 0;
    vi.mocked(runPipeline).mockImplementation(async (...args) => {
      const r = await reales.pipeline(...args);
      return ++llamadas === MODALIDADES.indexOf(brazo) * 3 + mes ? { ...r, ...cambio(r) } : r;
    });
    return medirMemoria({ semillas: [2] });
  }
  const verificar = (runs: RunComparado[]) => verificarComparativa(runs, { semillas: [2], meses: 3 });

  it("pasada fallida", async () => {
    await expect(estropearPasada(() => ({ pasada: "fallida" }))).rejects.toThrow(/^inmediata s2 mes 1: la segunda pasada falló/);
  });

  it("pasada omitida que aporta conciliaciones", async () => {
    await expect(estropearPasada(() => ({ pasada: "omitida" }))).rejects.toThrow(/^inmediata s2 mes 1: una pasada omitida/);
  });

  it("conciliación falsa", async () => {
    const [ds] = buildRecurringMonths({ seed: 2, meses: 3 }).slice(1);
    const ref = (code: string) => ds.truth.findings.find((f) => f.code === code)!.ref;
    const runs = await estropearInicial("entre-meses", 2, (r) => ({
      matches: [...r.matches, {
        ...r.matches[0],
        txnId: ds.txnIdByKey[ref("INGRESO_SIN_CFDI")],
        eventIds: [r.events.find((ev) => ev.sourceUuid === ds.uuidByKey[ref("CFDI_SIN_PAGO")])!.id],
      }],
    }));
    expect(verificar(runs)).toContain("entre-meses s2 mes 2: 1 conciliación(es) falsa(s) en antes");
    expect(de(runs, "entre-meses").autonomaInicial.precision).toMatchObject({ numerador: 24, denominador: 25 });
  });

  it("movimiento duplicado, aunque evaluate no lo vea", async () => {
    const [ds] = buildRecurringMonths({ seed: 2, meses: 1 });
    const r = await reales.pipeline(ds.cfdiFiles, { ...ds.bankCsv, kind: "csv" });
    expect(evaluate({ ...r, matches: [...r.matches, r.matches[0]] }, ds).conciliacion).toEqual(evaluate(r, ds).conciliacion);
    await expect(estropearInicial("sin-memoria", 3, ({ matches }) => ({ matches: [...matches, matches[0]] })))
      .rejects.toThrow(/^sin-memoria s2 mes 3: movimiento\(s\) conciliado\(s\) dos veces/);
  });

  it("evento consumido dos veces", async () => {
    await expect(estropearInicial("entre-meses", 3, (r) => ({
      matches: [...r.matches, { ...r.matches[0], txnId: r.txns.find((t) => !r.matches.some((m) => m.txnId === t.id))!.id }],
    }))).rejects.toThrow(/^entre-meses s2 mes 3: evento\(s\) consumido\(s\) dos veces/);
  });

  it("referencias inventadas en una conciliación y en un hallazgo", async () => {
    await expect(estropearInicial("inmediata", 2, ({ matches: [m, ...resto] }) => ({ matches: [{ ...m, eventIds: ["no-existe"] }, ...resto] })))
      .rejects.toThrow(/^inmediata s2 mes 2: referencia\(s\) inventada\(s\) al iniciar: no-existe/);
    const runs = await estropearInicial("inmediata", 2, (r) => ({ findings: [...r.findings, { ...r.findings[0], cfdiUuid: "no-existe" }] }));
    expect(verificar(runs)).toContain("inmediata s2 mes 2: 1 referencia(s) inventada(s) en antes");
  });

  it("pérdida de un hallazgo verdadero en la segunda pasada", async () => {
    const runs = await estropearPasada(({ result }) => ({ result: { ...result, findings: [] } }));
    const errores = verificar(runs);
    expect(errores).toContain("inmediata s2 mes 1: la segunda pasada retiró 2 hallazgo(s) verdadero(s)");
    // Los falsos positivos se siguen contando aparte.
    expect(runs.find((r) => r.brazo === "inmediata" && r.mes === 1)).toMatchObject({ alertasRetiradas: 5, falsosPositivosRetirados: 3, verdaderasRetiradas: 2 });
  });

  it("alerta falsa nueva", async () => {
    const runs = await estropearPasada(({ result }) => ({
      result: { ...result, findings: [...result.findings, { ...result.findings[0], cfdiUuid: result.cfdis[0].uuid, txnId: undefined }] },
    }));
    expect(verificar(runs)).toContain("inmediata s2 mes 1: la segunda pasada agregó 1 alerta(s) falsa(s)");
  });

  it.each<[string, Cambio, RegExp]>([
    ["ausente", () => ({ atribuciones: {} }), /atribución ausente/],
    ["a un alias que no se acaba de aprender", ({ atribuciones }) => ({
      atribuciones: Object.fromEntries(Object.entries(atribuciones).map(([id, a]) => [id, { ...a, periodo: "2020-01" }])),
    }), /atribución incorrecta/],
    ["a otro alias recién aprendido", ({ atribuciones, aprendidos }) => ({
      atribuciones: Object.fromEntries(Object.entries(atribuciones).map(([id, a]) => [id, aprendidos.find((otro) => otro.rfc !== a.rfc)!])),
    }), /atribución incorrecta/],
  ])("atribución %s", async (_, cambio, mensaje) => {
    const medicion = estropearPasada(cambio);
    await expect(medicion).rejects.toThrow(/^inmediata s2 mes 1: /);
    await expect(medicion).rejects.toThrow(mensaje);
  });

  it("conciliación adicional sin declarar y aprendizaje distinto del control", async () => {
    await expect(estropearPasada(() => ({ automaticasExtra: [], atribuciones: {} }))).rejects.toThrow(/no corresponden a automaticasExtra/);
    await expect(estropearPasada(() => ({ memoria: { version: 1, alias: [] } }))).rejects.toThrow(/cambió lo aprendido/);
  });

  it("grupo que nunca sale de la revisión", async () => {
    vi.mocked(aplicarRevision).mockImplementation((result, ...resto) => {
      const salida = reales.aplicarRevision(result, ...resto);
      return { ...salida, result: { ...salida.result, review: result.review } };
    });
    await expect(medirMemoria({ semillas: [2] })).rejects.toThrow(/^sin-memoria s2 mes 1: sin progreso: el grupo .+ sigue en revisión/);
  });

  it("memoria contaminada entre meses o modalidades por una mutación", async () => {
    vi.mocked(aplicarRevision).mockImplementation((result, itemId, decisiones, memoria, fecha) => {
      const salida = reales.aplicarRevision(result, itemId, decisiones, memoria, fecha);
      MEMORIA_VACIA.alias.push(...salida.aprendidos);
      return salida;
    });
    await expect(medirMemoria({ semillas: [2] })).rejects.toThrow(/^sin-memoria s2 mes 2: la memoria inicial no es la que dejó/);
    MEMORIA_VACIA.alias.length = 0;
    await expect(medirMemoria({ semillas: [2, 3], meses: 1 })).rejects.toThrow(/^entre-meses s2 mes 1: la memoria inicial/);
  });

  it("memoria de otra modalidad o semilla usada por el motor", async () => {
    const [ds] = buildRecurringMonths({ seed: 1, meses: 1 });
    const previa = (await medirAlias(ds)).memoria;
    const filtrar = (llamada: number) => {
      let n = 0;
      vi.mocked(runPipeline).mockImplementation((cfdis, banco, opciones) =>
        reales.pipeline(cfdis, banco, ++n === llamada ? { ...opciones, memoria: previa } : opciones));
    };
    filtrar(7); // inmediata, primer mes
    await expect(medirMemoria({ semillas: [2] })).rejects.toThrow(/^inmediata s2 mes 1: el estado inicial del primer mes difiere/);
    filtrar(2); // sin-memoria, segundo mes
    expect(verificar(await medirMemoria({ semillas: [2] }))).toContain("sin-memoria s2 mes 2: usó o conservó alias");
  });

  async function medirAlias(ds: ReturnType<typeof buildRecurringMonths>[number]) {
    const result = await reales.pipeline(ds.cfdiFiles, { ...ds.bankCsv, kind: "csv" });
    const evento = (n: string) => result.events.find((ev) => ev.sourceUuid === ds.uuidByKey[`m1-F-${n}`])!.id;
    const item = result.review.find((g) => g.txnIds.includes(ds.txnIdByKey["m1-T01"]))!;
    return reales.aplicarRevision(result, item.id, [
      { txnId: ds.txnIdByKey["m1-T01"], eventIds: [evento("A101")] },
      { txnId: ds.txnIdByKey["m1-T02"], eventIds: [evento("A102")] },
    ], MEMORIA_VACIA, "2026-09-28");
  }

  it("entrada modificada por la revisión de control, por la extendida o por el motor", async () => {
    vi.mocked(aplicarRevision).mockImplementation((result, ...resto) => {
      const salida = reales.aplicarRevision(result, ...resto);
      result.trace.push(result.trace[0]);
      return salida;
    });
    await expect(medirMemoria({ semillas: [2] })).rejects.toThrow(/^inmediata s2 mes 1: la revisión de control modificó su entrada/);
    vi.mocked(aplicarRevision).mockImplementation(reales.aplicarRevision);
    vi.mocked(aplicarRevisionConMemoria).mockImplementation(async (result, ...resto) => {
      const salida = await reales.aplicarRevisionConMemoria(result, ...resto);
      result.trace.push(result.trace[0]);
      return salida;
    });
    await expect(medirMemoria({ semillas: [2] })).rejects.toThrow(/^inmediata s2 mes 1: la revisión con segunda pasada modificó su entrada/);
    vi.mocked(runPipeline).mockImplementation(async (cfdis, ...resto) => {
      const r = await reales.pipeline(cfdis, ...resto);
      cfdis.reverse();
      return r;
    });
    await expect(medirMemoria({ semillas: [2] })).rejects.toThrow(/^sin-memoria s2 mes 1: la medición modificó los documentos/);
  });

  it("decisiones de la persona aplicadas de otra forma", async () => {
    await expect(estropearPasada(({ result }) => ({ result: { ...result, txnIdsRevisados: [] } })))
      .rejects.toThrow(/^inmediata s2 mes 1: los movimientos decididos no coinciden/);
    vi.mocked(aplicarRevision).mockImplementation((result, ...resto) => {
      const salida = reales.aplicarRevision(result, ...resto);
      return { ...salida, result: { ...salida.result, matches: salida.result.matches.slice(0, -1) } };
    });
    await expect(medirMemoria({ semillas: [2] })).rejects.toThrow(/^sin-memoria s2 mes 1: las conciliaciones de .+ no corresponden a la decisión/);
  });

  it.each<[string, Modalidad, number, (r: RunComparado) => void]>([
    ["los aciertos por origen no suman", "sin-memoria", 1, (r) => { r.aciertos.humanas++; }],
    ["la revisión perdió hallazgos verdaderos", "entre-meses", 2, (r) => { r.despues.hallazgos.fn++; }],
    ["la segunda pasada falló", "inmediata", 1, (r) => { r.pasadas.fallida++; }],
    ["atribuye efectos a una segunda pasada que no usa", "entre-meses", 1, (r) => { r.automaticasExtra++; }],
    ["el primer mes empezó con alias en memoria", "inmediata", 1, (r) => { r.aliasAlIniciar++; }],
    ["la memoria redujo los aciertos iniciales", "entre-meses", 2, (r) => { r.aciertos.iniciales = 0; }],
    ["la memoria aumentó los grupos", "entre-meses", 3, (r) => { r.grupos = 9; }],
    ["la memoria aumentó las alertas falsas", "inmediata", 2, (r) => { r.antes.hallazgos.fp = 9; }],
    ["la memoria ocultó hallazgos verdaderos", "inmediata", 3, (r) => { r.antes.hallazgos.fn++; }],
    ["los aciertos por memoria previa no explican", "entre-meses", 2, (r) => { r.aciertos.porMemoriaPrevia++; }],
    ["la segunda pasada redujo los aciertos finales", "inmediata", 2, (r) => { r.aciertos.finales = 0; }],
    ["los aciertos de la segunda pasada no explican", "inmediata", 1, (r) => { r.aciertos.segundaPasada++; }],
    ["las alertas falsas retiradas no explican", "inmediata", 1, (r) => { r.falsosPositivosRetirados++; }],
  ])("métricas incoherentes: %s", async (mensaje, brazo, mes, estropear) => {
    const runs = structuredClone(await medirMemoria({ semillas: [2] }));
    expect(verificar(runs)).toEqual([]);
    estropear(runs.find((r) => r.brazo === brazo && r.mes === mes)!);
    expect(verificar(runs)).toContainEqual(expect.stringContaining(`${brazo} s2 mes ${mes}: ${mensaje}`));
  });

  it("ejecución ausente o repetida", async () => {
    const runs = await medirMemoria({ semillas: [2] });
    expect(verificar(runs.slice(1))).toContain("sin-memoria s2 mes 1: falta la ejecución");
    expect(verificar([...runs, runs[0]])).toContain("hay ejecuciones repetidas");
  });
});

describe("R8: agregados", () => {
  it("suma conteos antes de dividir y A6: los orígenes suman el total", async () => {
    const runs = await medirMemoria();
    const { resumen } = construirComparativa(runs, { ...PREDETERMINADA, fecha: "x" });
    for (const fila of [...resumen.porBrazo, ...resumen.porMes]) {
      const { iniciales, humanas, segundaPasada, finales } = fila.aciertos;
      expect(iniciales + humanas + segundaPasada).toBe(finales);
      expect(fila.finalCombinada.cobertura).toEqual(proporcion(finales, fila.esperadas));
      expect(fila.autonomaConSegundaPasada.cobertura.numerador).toBe(iniciales + segundaPasada);
    }
    // A8: la segunda pasada no evita decisiones humanas; eso es de la memoria entre meses.
    const { memoriaEntreMeses, segundaPasada, conjunta } = resumen.contribuciones;
    expect(memoriaEntreMeses.decisionesHumanas.reduccion).toEqual({ numerador: 12, denominador: 36, valor: 12 / 36 });
    expect(memoriaEntreMeses.gruposAtendidos.reduccion).toEqual({ numerador: 6, denominador: 18, valor: 6 / 18 });
    expect(segundaPasada.decisionesHumanas.reduccion).toEqual({ numerador: 0, denominador: 24, valor: 0 });
    expect(segundaPasada).toMatchObject({ aciertosInicialesAdicionales: 0, aciertosFinalesAdicionales: 3 });
    expect(conjunta.aciertosFinalesAdicionales).toBe(memoriaEntreMeses.aciertosFinalesAdicionales + segundaPasada.aciertosFinalesAdicionales);
  });

  it("pondera por conteos, no por ejecuciones, y sin denominador el valor es null", async () => {
    const [run] = await medirMemoria({ semillas: [1], meses: 1 });
    const otra = { ...run, esperadas: 1, aciertos: { iniciales: 0, humanas: 0, segundaPasada: 0, porMemoriaPrevia: 0, finales: 0 } };
    expect(agregar([run, otra]).autonomaInicial.cobertura).toEqual({ numerador: 6, denominador: 12, valor: 0.5 });
    expect(agregar([]).finalCombinada).toEqual({
      precision: { numerador: 0, denominador: 0, valor: null },
      cobertura: { numerador: 0, denominador: 0, valor: null },
    });
  });
});

describe("A7: línea de comandos", () => {
  let carpeta: string;
  let destinos: { historico: string; comparativa: string };
  beforeEach(() => {
    carpeta = mkdtempSync(join(tmpdir(), "mytro-eval-"));
    destinos = { historico: join(carpeta, "historico.json"), comparativa: join(carpeta, "comparativa.json") };
  });
  afterEach(() => rmSync(carpeta, { recursive: true, force: true }));
  const leer = (archivo: string) => JSON.parse(readFileSync(archivo, "utf8"));

  it.each([[["--check"]], [["--comparar", "--check"]]])("%j valida sin escribir", async (args) => {
    const antes = leerDatos();
    expect(await ejecutar(args, { destinos })).toBe(0);
    expect(readdirSync(carpeta)).toEqual([]);
    expect(leerDatos()).toEqual(antes);
  });

  it("--comparar escribe solo la versión 2", async () => {
    const antes = leerDatos();
    expect(await ejecutar(["--comparar"], { destinos })).toBe(0);
    expect(readdirSync(carpeta)).toEqual(["comparativa.json"]);
    const datos = leer(destinos.comparativa);
    expect(Object.keys(datos)).toEqual(["version", "fecha", "generador", "semillas", "meses", "resumen", "runs"]);
    expect(datos).toMatchObject({ version: 2, semillas: [1, 2, 3], meses: 3 });
    expect(datos.runs).toHaveLength(27);
    expect(datos).toEqual(construirComparativa(await medirMemoria(), { ...PREDETERMINADA, fecha: datos.fecha }));
    expect(leerDatos()).toEqual(antes);
  });

  it("sin argumentos conserva el archivo histórico", async () => {
    expect(await ejecutar([], { destinos })).toBe(0);
    expect(readdirSync(carpeta)).toEqual(["historico.json"]);
    const historico = leer(join(DATOS, "eval-memoria.json"));
    const nuevo = leer(destinos.historico);
    // El histórico es del evaluador 1. Una medición nueva reproduce todo lo que trae y solo agrega lo que mide el 2.
    const comoHistorico = (reporte: EvalReportActual) => {
      const { versionEvaluador, movimientosEnRevision, contable, decisiones, ...resto } = reporte;
      expect({ versionEvaluador, decisiones }).toEqual({ versionEvaluador: VERSION_EVALUADOR, decisiones: null });
      expect(contable.correctas).toBe(resto.conciliacion.tp);
      expect(movimientosEnRevision).toBeGreaterThanOrEqual(resto.enRevision);
      return resto;
    };
    for (const run of nuevo.runs) for (const etapa of ["antes", "despues"]) run[etapa] = comoHistorico(run[etapa]);
    expect(nuevo).toEqual({ ...historico, fecha: expect.any(String) });
  });

  it("una regresión devuelve un código distinto de cero y no escribe", async () => {
    vi.mocked(aplicarRevisionConMemoria).mockImplementation(async (...args) => {
      const salida = await reales.aplicarRevisionConMemoria(...args);
      return { ...salida, result: { ...salida.result, findings: [] } };
    });
    expect(await ejecutar(["--comparar"], { destinos })).toBe(1);
    expect(existsSync(destinos.comparativa)).toBe(false);
    expect(console.error).toHaveBeenCalledWith(expect.stringMatching(/^inmediata s1 mes 1: /));
  });

  it("rechaza semillas repetidas, vacías o no enteras y opciones desconocidas", async () => {
    for (const semillas of ["1,1", "", "1,", "1.5", "x"]) await expect(ejecutar(["--check"], { destinos, semillas })).rejects.toThrow(/enteros distintos/);
    await expect(ejecutar(["--compara"], { destinos })).rejects.toThrow(/Opción desconocida/);
    await expect(medirMemoria({ semillas: [1, 1] })).rejects.toThrow(/enteros distintos/);
    expect(readdirSync(carpeta)).toEqual([]);
  });

  it("el archivo se ejecuta como comando y respeta MYTRO_MEMORIA_SEEDS", () => {
    const antes = leerDatos();
    const correr = (semillas: string) => execFileSync(process.execPath, [join("node_modules", "tsx", "dist", "cli.mjs"), "scripts/eval-memoria.ts", "--comparar", "--check"], {
      encoding: "utf8", stdio: "pipe", env: { ...process.env, MYTRO_MEMORIA_SEEDS: semillas },
    });
    expect(correr("7")).toContain("OK: la memoria no provocó conciliaciones falsas en 3 meses");
    expect(() => correr("7,7")).toThrow(/enteros distintos/);
    expect(leerDatos()).toEqual(antes);
  }, 60_000);
});
