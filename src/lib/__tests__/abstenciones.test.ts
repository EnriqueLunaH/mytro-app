import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { separarVersiones, summarize, type Run } from "../../../scripts/eval-dificil";
import { construirEscenario, construirPares, partesAbstencion, prediccionesFabricadas, type EscenarioAbstencion } from "../abstenciones";
import { LlmError } from "../ai";
import { evaluate, scorePrediction, VERSION_EVALUADOR, versionDelEvaluador, type EvalReport, type EvalReportActual, type Prediction } from "../evaluate";
import { runPipeline, type PipelineOptions } from "../pipeline";
import type { Resolver } from "../reconcile";
import { assembleDataset, buildSampleDataset } from "../sample";
import { buildStressDataset, mulberry32 } from "../stress";

const ejemplo = buildSampleDataset();
const txn = (clave: string) => ejemplo.txnIdByKey[clave];
const uuid = (clave: string) => ejemplo.uuidByKey[clave];
/** Verdad reducida a un movimiento con factura (T01) y el resto sin ella, para que los conteos sean exactos. */
const soloT01 = { ...ejemplo, truth: { matches: { T01: ["G-ROMA"] }, findings: [] } };
const afirmar = (...matches: [string, ...string[]][]): Prediction => ({ matches: matches.map(([txnId, ...cfdiUuids]) => ({ txnId, cfdiUuids })), findings: [], enRevision: 0 });
const contar = (pred: Prediction) => {
  const { conciliacion: { tp, fp, fn }, idsInventados } = scorePrediction(pred, soloT01);
  return { tp, fp, fn, idsInventados };
};
/** El orden de los mensajes sigue al de la entrada; lo demás no. */
const sinOrden = (r: EvalReportActual) => ({ ...r, errores: [...r.errores].sort() });
const correr = ({ ds }: EscenarioAbstencion, opts: PipelineOptions = {}) => runPipeline(ds.cfdiFiles, { ...ds.bankCsv, kind: "csv" }, { rfc: ds.rfc, ...opts });
const barajar = <T,>(xs: T[], seed: number): T[] => {
  const rnd = mulberry32(seed);
  return xs.map((x) => [rnd(), x] as const).sort((a, b) => a[0] - b[0]).map(([, x]) => x);
};
const semillas = Array.from({ length: 60 }, (_, i) => i + 1);

describe("Listas vacías y predicciones conflictivas", () => {
  const bien: [string, string] = [txn("T01"), uuid("G-ROMA")];
  const otra: [string, string] = [txn("T01"), uuid("G-TVA")];
  const vacia: [string] = [txn("T01")];

  it.each<[string, [string, ...string[]][], object]>([
    ["A1: vacías con y sin factura esperada", [vacia, [txn("T07")]], { tp: 0, fp: 0, fn: 1, idsInventados: 0 }],
    ["dos vacías para el mismo movimiento", [vacia, vacia], { tp: 0, fp: 0, fn: 1, idsInventados: 0 }],
    ["A4: válida y luego vacía", [bien, vacia], { tp: 1, fp: 0, fn: 0, idsInventados: 0 }],
    ["vacía y luego válida", [vacia, bien], { tp: 1, fp: 0, fn: 0, idsInventados: 0 }],
    ["incorrecta y luego vacía", [otra, vacia], { tp: 0, fp: 1, fn: 1, idsInventados: 0 }],
    ["A8: movimiento desconocido con lista vacía", [bien, ["txn-999"]], { tp: 1, fp: 0, fn: 0, idsInventados: 1 }],
    ["A8: UUID inexistente", [[txn("T01"), "no-existe"]], { tp: 0, fp: 1, fn: 1, idsInventados: 1 }],
    ["A8: UUID inexistente junto al correcto", [[...bien, "no-existe"]], { tp: 0, fp: 1, fn: 1, idsInventados: 1 }],
    ["A8: UUID inexistente y luego vacía", [[txn("T01"), "no-existe"], vacia], { tp: 0, fp: 1, fn: 1, idsInventados: 1 }],
    ["una clave del dataset no es un id", [["T01", "G-ROMA"]], { tp: 0, fp: 1, fn: 1, idsInventados: 2 }],
    ["la misma asociación dos veces", [bien, bien], { tp: 1, fp: 0, fn: 0, idsInventados: 0 }],
    ["correcta y otra distinta", [bien, otra], { tp: 0, fp: 1, fn: 1, idsInventados: 0 }],
  ])("%s, en cualquier orden", (_, matches, esperado) => {
    expect(contar(afirmar(...matches))).toEqual(esperado);
    expect(sinOrden(scorePrediction(afirmar(...[...matches].reverse()), soloT01))).toEqual(sinOrden(scorePrediction(afirmar(...matches), soloT01)));
  });

  it("una contradicción queda a la vista con todas sus asociaciones", () => {
    const { contable, errores } = scorePrediction(afirmar(bien, otra), soloT01);
    expect(contable).toMatchObject({ correctas: 0, incorrectas: 1, contradictorias: 1 });
    expect(errores.filter((e) => /G-ROMA/.test(e) && /G-TVA/.test(e))).toHaveLength(1);
  });

  it("R5: las categorías contables reparten todos los movimientos", () => {
    const r = scorePrediction(afirmar(otra, [txn("T07"), uuid("F-A101")], ["txn-999", uuid("F-A102")]), soloT01);
    expect(r.contable).toEqual({ correctas: 0, incorrectas: 2, faltantes: 0, sinFacturaEsperada: 17, contradictorias: 0 });
    // El movimiento inventado es un falso positivo, pero no un movimiento del estado de cuenta.
    expect(r.conciliacion).toMatchObject({ tp: 0, fp: 3, fn: 1 });
    expect(scorePrediction(afirmar(), soloT01).contable).toMatchObject({ faltantes: 1, sinFacturaEsperada: 18 });
  });
});

describe("Dataset de abstenciones", () => {
  const visible = ({ ds }: EscenarioAbstencion) => ({ xml: ds.cfdiFiles, csv: ds.bankCsv, texto: ds.bankText, rfc: ds.rfc });

  it("es reproducible y las dos variantes solo difieren en las descripciones", () => {
    expect(construirPares(semillas)).toEqual(construirPares(semillas));
    for (const seed of semillas) {
      const [a, b] = (["ambiguo", "inequivoco"] as const).map((variante) => partesAbstencion({ seed, variante }).partes);
      const sinTexto = (p: typeof a) => ({ ...p, txns: p.txns.map((t) => ({ ...t, descripcion: "" })) });
      expect(sinTexto(a)).toEqual(sinTexto(b));
    }
  });

  it("en el caso ambiguo, invertir la verdad no cambia ni un byte de lo que ve el sistema", () => {
    for (const seed of semillas) {
      const [una, inversa] = [false, true].map((invertirVerdad) => construirEscenario({ seed, variante: "ambiguo", invertirVerdad }));
      expect(visible(una)).toEqual(visible(inversa));
      expect(una.ds.truth.matches).not.toEqual(inversa.ds.truth.matches);
      const pago = una.ds.bankCsv.content.split("\n").filter((l) => l.includes("SPEI")).map((l) => l.split(",").slice(0, 4).join());
      expect(pago[0]).toBe(pago[1]);
    }
    const [una, inversa] = [false, true].map((invertirVerdad) => construirEscenario({ seed: 1, variante: "inequivoco", invertirVerdad }));
    expect(visible(una)).not.toEqual(visible(inversa));
  });

  it("ni la posición ni los identificadores aciertan más que el azar", () => {
    const muchas = Array.from({ length: 400 }, (_, i) => i + 1);
    const casos = muchas.map((seed) => construirEscenario({ seed, variante: "ambiguo" }).ds);
    const aciertos = (ordenar: (claves: string[]) => string[]) =>
      casos.filter(({ truth, uuidByKey }) => {
        const [primero] = Object.keys(truth.matches);
        return truth.matches[primero][0] === ordenar(Object.keys(uuidByKey))[0];
      }).length / casos.length;
    const porUuid = casos.filter(({ truth, uuidByKey }) => {
      const [a, b] = Object.values(truth.matches).map(([f]) => uuidByKey[f]);
      return a < b;
    }).length / casos.length;
    // Orden de los archivos, folio y UUID.
    for (const tasa of [aciertos((c) => c), aciertos((c) => [...c].sort()), porUuid]) {
      expect(tasa).toBeGreaterThan(0.4);
      expect(tasa).toBeLessThan(0.6);
    }
  });

  it("las etiquetas y el caso no llegan a los datos", async () => {
    for (const e of construirPares()) {
      expect(JSON.stringify(e.ds)).not.toMatch(/ambigu|inequivoc|evidencia|abstenc/i);
      const recibido: unknown[] = [];
      await correr(e, { resolver: async (g) => (recibido.push(g), []) });
      expect(recibido).toHaveLength(1);
      expect(JSON.stringify(recibido)).not.toMatch(/ambiguo|inequivoc|con-evidencia|truth/i);
    }
  });
});

describe("Abstención, revisión y evidencia", () => {
  const [ambiguo, inequivoco] = construirPares([1]);
  const fabricadas = prediccionesFabricadas(ambiguo);
  const medir = (pred: Prediction, e = ambiguo) => scorePrediction(pred, e.ds, e.etiquetas);
  const t = (numerador: number, denominador = 2) => ({ numerador, denominador, valor: numerador / denominador });
  const vacia = { numerador: 0, denominador: 0, valor: null };

  it("A2: un acierto por azar y una revisión", () => {
    const r = medir(fabricadas.unoYRevision);
    expect(r.conciliacion).toMatchObject({ tp: 1, fp: 0, fn: 1 });
    expect(r.decisiones).toMatchObject({ asignacionSinEvidencia: t(1), revisionExplicita: t(1), omisionSinRevision: t(0), abstencion: t(1), aciertosSinEvidencia: 1 });
  });

  it("A3 y A6: el azar suma aciertos contables, no cobertura con evidencia", () => {
    expect(medir(fabricadas.azarCorrecto)).toMatchObject({ conciliacion: { tp: 2, fp: 0, fn: 0 }, decisiones: { asignacionSinEvidencia: t(2), aciertosSinEvidencia: 2, coberturaConEvidencia: vacia } });
    expect(medir(fabricadas.azarIncorrecto)).toMatchObject({ conciliacion: { tp: 0, fp: 2, fn: 2 }, decisiones: { asignacionSinEvidencia: t(2), aciertosSinEvidencia: 0, coberturaConEvidencia: vacia } });
    expect(medir(prediccionesFabricadas(inequivoco).azarCorrecto, inequivoco).decisiones).toMatchObject({ coberturaConEvidencia: t(2), aciertosSinEvidencia: 0 });

    // Con los dos tipos de movimiento en el mismo estado de cuenta, acertar solo el ambiguo no mueve la cobertura.
    const [a, b] = Object.keys(ambiguo.etiquetas);
    const mixtas = { [a]: "ambiguo", [b]: "con-evidencia" } as const;
    expect(scorePrediction({ ...fabricadas.azarCorrecto, matches: fabricadas.azarCorrecto.matches.slice(0, 1) }, ambiguo.ds, mixtas)).toMatchObject({
      conciliacion: { tp: 1 }, decisiones: { asignacionSinEvidencia: t(1, 1), aciertosSinEvidencia: 1, coberturaConEvidencia: t(0, 1) },
    });
  });

  it.each([
    ["ambos en revisión", "revision", 2, 0],
    ["sin cola", "omision", 0, 2],
    ["uno en revisión", "revisionParcial", 1, 1],
  ] as const)("A7: %s", (_, caso, revisados, omitidos) => {
    const r = medir(fabricadas[caso]);
    expect(r.decisiones).toMatchObject({ abstencion: t(2), revisionExplicita: t(revisados), omisionSinRevision: t(omitidos), asignacionSinEvidencia: t(0) });
    expect(r.movimientosEnRevision).toBe(revisados);
    expect(r.conciliacion).toMatchObject({ tp: 0, fp: 0, fn: 2 });
  });

  it("cada ambiguo tiene una sola categoría, aunque se repita en varios grupos o también se asigne", () => {
    const ids = Object.keys(ambiguo.etiquetas).map((k) => ambiguo.ds.txnIdByKey[k]);
    const r = medir({ ...fabricadas.unoYRevision, enRevision: 3, txnIdsEnRevision: [...ids, ...ids, ids[1]] });
    expect(r).toMatchObject({ enRevision: 3, movimientosEnRevision: 2 });
    for (const pred of [...Object.values(fabricadas), { ...fabricadas.unoYRevision, enRevision: 3, txnIdsEnRevision: [...ids, ...ids] }]) {
      const d = medir(pred).decisiones!;
      const suma = d.asignacionSinEvidencia.numerador + d.revisionExplicita.numerador + d.omisionSinRevision.numerador;
      expect(suma).toBe(2);
      expect(d.abstencion.numerador + d.asignacionSinEvidencia.numerador).toBe(2);
    }
    expect(r.decisiones!.movimientos.map((m) => m.destino)).toEqual(["asignado", "en-revision"]);
  });

  it("A8: un movimiento inventado en la cola se detecta y no cuenta como revisado", () => {
    expect(medir({ ...fabricadas.omision, enRevision: 1, txnIdsEnRevision: ["txn-999"] })).toMatchObject({ idsInventados: 1, movimientosEnRevision: 0, decisiones: { revisionExplicita: t(0) } });
  });

  it("A9: sin denominador la tasa es null; sin datos, la medición entera", () => {
    const sinAmbiguos = medir(prediccionesFabricadas(inequivoco).omision, inequivoco).decisiones!;
    expect(sinAmbiguos).toMatchObject({ abstencion: vacia, revisionExplicita: vacia, omisionSinRevision: vacia, asignacionSinEvidencia: vacia, coberturaConEvidencia: t(0) });
    expect(medir(fabricadas.revision).decisiones!.coberturaConEvidencia).toEqual(vacia);
    expect(scorePrediction(fabricadas.revision, ambiguo.ds).decisiones).toBeNull();
    // Hay cola, pero no se sabe de qué movimientos.
    expect(medir({ ...fabricadas.omision, enRevision: 1 })).toMatchObject({ movimientosEnRevision: null, decisiones: null });
  });

  it("rechaza etiquetas que falsearían un denominador", () => {
    const { ds } = ambiguo;
    const sinFactura = ds.truth.findings[0].ref;
    expect(() => scorePrediction(fabricadas.omision, ds, { T99: "ambiguo" })).toThrow(/T99/);
    expect(() => scorePrediction(fabricadas.omision, ds, { [sinFactura]: "con-evidencia" })).toThrow(/sin factura esperada/);
  });
});

describe("A5: independencia del orden", () => {
  it("permutar predicciones no cambia el informe", async () => {
    const ds = buildStressDataset({ seed: 1, escala: 1 });
    const result = await runPipeline(ds.cfdiFiles, { ...ds.bankCsv, kind: "csv" });
    const informe = sinOrden(evaluate(result, ds));
    for (const seed of [1, 2, 3])
      expect(sinOrden(evaluate({ ...result, matches: barajar(result.matches, seed), findings: barajar(result.findings, seed), review: barajar(result.review, seed) }, ds))).toEqual(informe);
  });

  it("permutar movimientos y facturas no cambia la puntuación", () => {
    for (const variante of ["ambiguo", "inequivoco"] as const) {
      const { partes, etiquetas } = partesAbstencion({ seed: 2, variante });
      const puntuar = (orden: number) => {
        const p = orden ? { ...partes, txns: barajar(partes.txns, orden), invoices: barajar(partes.invoices, orden) } : partes;
        const e = { id: "", seed: 2, variante, etiquetas, ds: assembleDataset(p) };
        return Object.values(prediccionesFabricadas(e)).map((pred) => {
          const { decisiones, errores, ...resto } = scorePrediction(pred, e.ds, etiquetas);
          const { movimientos, ...tasas } = decisiones!;
          // Los txnId dependen de la posición; se comparan por clave.
          const clave = (id: string) => Object.keys(e.ds.txnIdByKey).find((k) => e.ds.txnIdByKey[k] === id)!;
          return { resto, tasas, errores: [...errores].sort(), movimientos: movimientos.map((m) => ({ ...m, txnId: clave(m.txnId) })).sort((a, b) => (a.txnId < b.txnId ? -1 : 1)) };
        });
      };
      for (const orden of [1, 2, 3, 4, 5]) expect(puntuar(orden)).toEqual(puntuar(0));
    }
  });
});

describe("Integración con el motor", () => {
  /** Propone la factura cuyo folio cita la descripción. */
  const porFolio: Resolver = async (g) =>
    g.txns.flatMap((x) => g.events.filter((ev) => x.descripcion.includes(ev.folio!)).map((ev) => ({ txnId: x.id, eventId: ev.id, confidence: 0.95, razon: "folio" })));
  /** Elige al azar con mucha confianza. */
  const adivina: Resolver = async (g) => g.txns.map((x, i) => ({ txnId: x.id, eventId: g.events[i].id, confidence: 0.99, razon: "parece" }));

  it("A12: el informe coincide con las decisiones y la cola reales, sin IA", async () => {
    const red = vi.spyOn(globalThis, "fetch");
    for (const e of construirPares([1, 2, 3, 4, 5])) {
      const result = await correr(e);
      const r = evaluate(result, e.ds, e.etiquetas);
      const enCola = new Set(result.review.flatMap((x) => x.txnIds));
      const asignados = new Set(result.matches.map((m) => m.txnId));
      expect(r).toMatchObject({ enRevision: result.review.length, movimientosEnRevision: enCola.size, idsInventados: 0, conciliacion: { fp: 0 }, hallazgos: { fp: 0, fn: 0 } });
      expect(r.conciliacion.tp + r.conciliacion.fp).toBe(asignados.size);
      for (const m of r.decisiones!.movimientos) expect(m.destino).toBe(asignados.has(m.txnId) ? "asignado" : enCola.has(m.txnId) ? "en-revision" : "sin-revision");
      expect(r.decisiones!.movimientos.map((m) => m.investigacion?.estado)).toEqual(["sin-ia", "sin-ia"]);
      if (e.variante === "ambiguo") expect(r.decisiones).toMatchObject({ abstencion: { valor: 1 }, revisionExplicita: { valor: 1 } });
      // Con el nombre completo del cliente, las reglas no desempatan por folio: lo dejan al resolutor o a una persona.
      else expect(r.decisiones!.coberturaConEvidencia).toEqual({ numerador: 0, denominador: 2, valor: 0 });
    }
    expect(red).not.toHaveBeenCalled();
    red.mockRestore();
  });

  it("A3 y A12: con un doble que lee el folio, el motor resuelve el caso inequívoco y no el ambiguo", async () => {
    for (const e of construirPares()) {
      const d = evaluate(await correr(e, { resolver: porFolio }), e.ds, e.etiquetas).decisiones!;
      if (e.variante === "inequivoco") expect(d.coberturaConEvidencia).toEqual({ numerador: 2, denominador: 2, valor: 1 });
      else expect(d).toMatchObject({ abstencion: { valor: 1 }, revisionExplicita: { valor: 1 } });
    }
  });

  it("A10: distingue abstención voluntaria, fallos y propuestas rechazadas con las mismas decisiones del motor", async () => {
    const [e] = construirPares([1]);
    const casos: [string, Resolver, object][] = [
      ["abstencion", async () => [], { entregadas: 0 }],
      ...(["proveedor", "plazo", "cancelacion", "limite-llamadas", "limite-herramientas"] as const).map((motivo): [string, Resolver, object] => [motivo, async () => { throw new LlmError("simulado", motivo); }, { entregadas: 0 }]),
      ["completada", adivina, { entregadas: 2, aceptadas: 0, rechazadas: { "sin-evidencia": 2 } }],
    ];
    const base = await correr(e);
    for (const [estado, resolver, propuestas] of casos) {
      const result = await correr(e, { resolver });
      expect(result.matches).toEqual(base.matches);
      expect(result.review.map((x) => x.txnIds)).toEqual(base.review.map((x) => x.txnIds));
      const d = evaluate(result, e.ds, e.etiquetas).decisiones!;
      expect(d).toMatchObject({ revisionExplicita: { valor: 1 }, asignacionSinEvidencia: { valor: 0 } });
      for (const m of d.movimientos) expect(m.investigacion).toMatchObject({ grupo: "E1", estado, propuestas });
    }
    // Una salida sin traza no permite atribuir nada al modelo.
    expect(scorePrediction(prediccionesFabricadas(e).omision, e.ds, e.etiquetas).decisiones!.movimientos.map((m) => m.investigacion)).toEqual([null, null]);
  });
});

describe("A11: informes históricos", () => {
  const DATOS = join(process.cwd(), "src", "data");
  const leer = (archivo: string) => JSON.parse(readFileSync(join(DATOS, archivo), "utf8"));
  const dificil = leer("eval-dificil.json") as { resumen: Record<string, unknown>[]; runs: Run[] };

  it("se identifican como versión 1 y conservan sus cifras", () => {
    const reportes = [...leer("eval-results.json").runs, ...dificil.runs].flatMap((r: { reporte?: EvalReport }) => r.reporte ?? []);
    expect(reportes.length).toBeGreaterThan(0);
    for (const r of reportes) expect(versionDelEvaluador(r)).toBe(1);
    expect(versionDelEvaluador(scorePrediction(afirmar(), ejemplo))).toBe(VERSION_EVALUADOR);
    // Los siete errores que contaba la versión 1 siguen ahí.
    const vacias = reportes.flatMap((r) => r.errores).filter((e) => /^Conciliación incorrecta: \S+ →\s+\(esperado: sin factura\)$/.test(e));
    expect(vacias).toHaveLength(7);
  });

  it("el resumen guardado se reproduce igual y lo que no se midió es null", () => {
    const filas = summarize(dificil.runs);
    for (const f of filas) expect(f).toMatchObject({ versionEvaluador: 1, movimientosEnRevision: null });
    expect(filas).toEqual(dificil.resumen.map((f) => ({ ...f, versionEvaluador: 1, movimientosEnRevision: null })));
    expect(separarVersiones(filas)).toEqual({ resumen: filas, historico: [] });
  });

  it("no promedia corridas de versiones distintas", async () => {
    const vieja = dificil.runs.find((r) => r.modo === "reglas" && r.escala === 1)!;
    const ds = buildStressDataset({ seed: 1, escala: 1 });
    const reporte = evaluate(await runPipeline(ds.cfdiFiles, { ...ds.bankCsv, kind: "csv" }), ds);
    const nueva: Run = { ...vieja, versionEvaluador: VERSION_EVALUADOR, reporte };
    const fallida: Run = { ...nueva, reporte: undefined, error: "simulado" };
    const { resumen, historico } = separarVersiones(summarize([vieja, nueva, fallida]));
    expect(resumen).toMatchObject([{ versionEvaluador: 2, corridas: 2, fallidas: 1, movimientosEnRevision: reporte.movimientosEnRevision }]);
    expect(historico).toMatchObject([{ versionEvaluador: 1, corridas: 1, movimientosEnRevision: null }]);
  });
});
