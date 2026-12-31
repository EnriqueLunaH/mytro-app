import { afterEach, describe, expect, it, vi } from "vitest";
import { translateReason, translateStep, translateTraceDetail } from "../../i18n/analysis";
import { decisionesDelOraculo, evaluate } from "../evaluate";
import { MEMORIA_VACIA, type MemoriaAlias } from "../memoria";
import { runPipeline } from "../pipeline";
import { reconcile } from "../reconcile";
import { buildRecurringMonths } from "../recurrente";
import { aplicarRevision, aplicarRevisionConMemoria, type DecisionHumana } from "../revision";
import { assembleDataset, USER_RFC, type InvoiceSpec, type SampleDataset } from "../sample";
import type { ReconciliationResult, ReviewItem } from "../types";

// Usa la función real; algunas pruebas la hacen fallar.
vi.mock("../reconcile", async (original) => {
  const real = await original<typeof import("../reconcile")>();
  return { ...real, reconcile: vi.fn(real.reconcile) };
});
afterEach(() => vi.mocked(reconcile).mockClear());

const FECHA = "2026-09-28";
const PASO = "Segunda pasada tras la revisión";

/** Aplica la misma decisión con y sin segunda pasada y comprueba lo que debe cumplirse siempre. */
async function comparar(result: ReconciliationResult, itemId: string, decisiones: DecisionHumana[], memoria = MEMORIA_VACIA) {
  const copia = structuredClone({ result, memoria });
  const ordinaria = aplicarRevision(result, itemId, decisiones, memoria, FECHA);
  const extendida = await aplicarRevisionConMemoria(result, itemId, decisiones, memoria, FECHA);
  expect({ result, memoria }).toEqual(copia);

  // A8: la diferencia entre ambas es exactamente automaticasExtra, y cada una se atribuye a lo recién aprendido.
  const { automaticasExtra, atribuciones } = extendida;
  expect(extendida.result.matches).toEqual([...ordinaria.result.matches, ...automaticasExtra]);
  expect(extendida.result.review).toEqual(ordinaria.result.review);
  expect(extendida.result.txnIdsRevisados).toEqual(ordinaria.result.txnIdsRevisados);
  expect(Object.keys(atribuciones).sort()).toEqual(automaticasExtra.map((m) => m.txnId).sort());
  for (const m of automaticasExtra) {
    expect(extendida.aprendidos).toContainEqual(atribuciones[m.txnId]);
    expect(m.razones).toContain(`contraparte reconocida por un alias aprendido (${atribuciones[m.txnId].tokens.join(" ")})`);
    expect(m.method).not.toBe("humano");
  }
  // La pasada no enseña nada.
  expect({ memoria: extendida.memoria, aprendidos: extendida.aprendidos }).toEqual({ memoria: ordinaria.memoria, aprendidos: ordinaria.aprendidos });
  const { matches, trace } = extendida.result;
  expect(new Set(matches.map((m) => m.txnId)).size).toBe(matches.length);
  expect(new Set(matches.flatMap((m) => m.eventIds)).size).toBe(matches.flatMap((m) => m.eventIds).length);
  // Conserva la traza de la persona y no consume tokens.
  expect(trace.slice(0, ordinaria.result.trace.length)).toEqual(ordinaria.result.trace);
  expect(trace.slice(result.trace.length).some((t) => t.llm)).toBe(false);
  if (!automaticasExtra.length && extendida.pasada !== "fallida") expect(extendida.result).toEqual(ordinaria.result);
  return { ordinaria, extendida };
}

const conciliar = (ds: SampleDataset) => runPipeline(ds.cfdiFiles, { ...ds.bankCsv, kind: "csv" }, { rfc: USER_RFC });
const grupoDe = (result: ReconciliationResult, txnId: string) => result.review.find((item) => item.txnIds.includes(txnId))!;

describe.each([1, 2, 3])("A1: primer mes recurrente, semilla %i", (seed) => {
  const [ds] = buildRecurringMonths({ seed, meses: 1 });
  const txn = (n: number) => ds.txnIdByKey[`m1-T0${n}`];

  it("confirmar a Laura y Halcón resuelve además el pago doble y deja CLIP en revisión", async () => {
    const result = await conciliar(ds);
    const item = grupoDe(result, txn(1));
    const { ordinaria, extendida } = await comparar(result, item.id, decisionesDelOraculo(item, result, ds));
    const evento = (folio: string) => result.events.find((e) => e.sourceUuid === ds.uuidByKey[`m1-F-${folio}`])!;
    const suma = evento("A103").monto + evento("A104").monto;
    expect(result.txns.find((t) => t.id === txn(3))!.monto).toBeCloseTo(suma, 2);
    expect(suma).toBeCloseTo({ 1: 13224, 2: 13572, 3: 14384 }[seed]!, 2);

    expect(evaluate(ordinaria.result, ds)).toMatchObject({ conciliacion: { tp: 8, fp: 0 }, hallazgos: { fp: 3 }, enRevision: 1 });
    expect(evaluate(extendida.result, ds)).toMatchObject({ conciliacion: { tp: 9, fp: 0 }, hallazgos: { fp: 0, fn: 0 }, enRevision: 1, idsInventados: 0 });

    expect(extendida.pasada).toBe("completa");
    expect(extendida.automaticasExtra).toHaveLength(1);
    const [extra] = extendida.automaticasExtra;
    expect(extra).toMatchObject({ txnId: txn(3), method: "suma" });
    expect([...extra.eventIds].sort()).toEqual([evento("A103").id, evento("A104").id].sort());
    expect(extendida.atribuciones[txn(3)]).toMatchObject({ tokens: ["DIAZ", "GOMEZ", "LAURA"], rfc: "CMA150310AB1" });

    const [clip] = extendida.result.review;
    expect([...clip.txnIds].sort()).toEqual([txn(4), txn(5)].sort());
    expect(clip).toEqual(grupoDe(result, txn(4)));
    expect(extendida.result.resumen).toMatchObject({ conciliados: 9, porRevisar: 1, hallazgos: extendida.result.findings.length });
  });

  it("no usa ningún resolutor y deja una traza traducible con las referencias", async () => {
    const result = await conciliar(ds);
    vi.mocked(reconcile).mockClear();
    const red = vi.spyOn(globalThis, "fetch");
    const item = grupoDe(result, txn(1));
    const { result: nuevo } = await aplicarRevisionConMemoria(result, item.id, decisionesDelOraculo(item, result, ds), MEMORIA_VACIA, FECHA);
    expect(reconcile).toHaveBeenCalledTimes(1);
    expect(vi.mocked(reconcile).mock.calls[0][2]).toBeUndefined();
    expect(red).not.toHaveBeenCalled();
    red.mockRestore();

    const entrada = nuevo.trace.at(-1)!;
    expect(entrada).toMatchObject({ agent: "Conciliador", step: PASO, status: "ok" });
    expect(entrada.detail).toContain(txn(3));
    expect(entrada.detail).toMatch(/A10[34] \+ A10[34]/);
    expect(translateStep(entrada.step, "en")).not.toBe(entrada.step);
    expect(translateTraceDetail(entrada.detail, "en")).toMatch(/^1 more movement\(s\) matched .*txn-\d+ → A10/);
    for (const razon of nuevo.matches.at(-1)!.razones) expect(translateReason(razon, "en")).not.toBe(razon);
  });

  it("confirmar CLIP enseña alias en conflicto y no resuelve nada más", async () => {
    const result = await conciliar(ds);
    const item = grupoDe(result, txn(4));
    const { extendida } = await comparar(result, item.id, decisionesDelOraculo(item, result, ds));
    expect(extendida.aprendidos).toHaveLength(2);
    expect(extendida.automaticasExtra).toEqual([]);
  });

  it("en cualquier orden, el mes completo termina sin conciliaciones falsas y sin repetir la pasada", async () => {
    for (const invertir of [false, true]) {
      let result = await conciliar(ds);
      let memoria: MemoriaAlias = MEMORIA_VACIA;
      let extras = 0;
      while (result.review.length) {
        const item = result.review.at(invertir ? -1 : 0)!;
        const salida = await aplicarRevisionConMemoria(result, item.id, decisionesDelOraculo(item, result, ds), memoria, FECHA);
        ({ result, memoria } = salida);
        extras += salida.automaticasExtra.length;
      }
      expect(extras).toBe(1);
      expect(evaluate(result, ds)).toMatchObject({ conciliacion: { tp: 11, fp: 0, fn: 0 }, hallazgos: { fp: 0, fn: 0 } });
      expect(new Set(result.txnIdsRevisados).size).toBe(4);
    }
  });
});

// ---------------------------------------------------------------------------
// Casos adversariales. Laura paga por MAYA y Halcón por ALTIPLANO; el empate de $1,000 (A101 y A102) se
// confirma en todos los casos. T es el pago de $1,200 que solo el alias de Laura puede explicar.
// ---------------------------------------------------------------------------

const MAYA = { rfc: "CMA150310AB1", nombre: "CONSULTORIA MAYA SC" };
const ALTIPLANO = { rfc: "GAL180622KM3", nombre: "GRUPO ALTIPLANO SA DE CV" };
const GOLFO = { rfc: "SGO160101SG1", nombre: "SOLUCIONES DEL GOLFO SA DE CV" };
const PUBLICO = "XAXX010101000";
const LAURA = "SPEI RECIBIDO LAURA GOMEZ DIAZ";
const HALCON = "ABONO TRANSF TESORERIA CORPORATIVA HALCON";
const DIA = "2026-09-10";

type Factura = [folio: string, total: number, contraparte?: typeof MAYA, fecha?: string];
type Movimiento = [key: string, monto: number, descripcion?: string, tipo?: "abono" | "cargo"];
const PAR: Factura[] = [["A103", 700], ["A104", 500]];
const T: Movimiento = ["T", 1200];

async function escenario({ facturas = PAR, movimientos = [T], maya = MAYA, invertir = false }: { facturas?: Factura[]; movimientos?: Movimiento[]; maya?: typeof MAYA; invertir?: boolean }) {
  const invoices = ([["A101", 1000, maya], ["A102", 1000, ALTIPLANO], ...facturas] as Factura[]).map(([folio, total, contraparte = maya, fecha = DIA]): InvoiceSpec => ({
    key: folio, folio, fecha, direccion: "ingreso", contraparte, concepto: "Servicio", total, metodoPago: "PUE", formaPago: "03",
  }));
  const txns = ([["L", 1000, LAURA], ["H", 1000, HALCON], ...movimientos] as Movimiento[]).map(([key, monto, descripcion = LAURA, tipo = "abono"]) => ({ key, fecha: DIA, descripcion, tipo, monto }));
  if (invertir) {
    invoices.reverse();
    txns.reverse();
  }
  const ds = assembleDataset({ invoices, pagos: [], txns, truth: { matches: {}, findings: [] }, saldoInicial: 0, bankName: "reproceso" });
  const result = await conciliar(ds);
  const txn = (key: string) => ds.txnIdByKey[key];
  const ids = (...folios: string[]) => folios.map((f) => result.events.find((e) => e.folio === f)!.id);
  /** Confirma el empate de Laura y Halcón sobre `r` y devuelve qué resolvió la pasada, por folios. */
  const confirmar = async (r = result, memoria = MEMORIA_VACIA) => {
    const item = grupoDe(r, txn("L"));
    const decisiones = item.txnIds.map((txnId) => ({ txnId, eventIds: ids(txnId === txn("L") ? "A101" : "A102") }));
    const { extendida } = await comparar(r, item.id, decisiones, memoria);
    const extra = Object.fromEntries(extendida.automaticasExtra.map((m) => [
      Object.keys(ds.txnIdByKey).find((k) => ds.txnIdByKey[k] === m.txnId),
      m.eventIds.map((id) => result.events.find((e) => e.id === id)!.folio).sort(),
    ]));
    return { ...extendida, extra };
  };
  return { result, txn, ids, confirmar };
}
const resuelto = { T: ["A103", "A104"] };

describe("Segunda pasada: controles positivos", () => {
  it.each([false, true])("resuelve la suma que solo explica el alias nuevo (orden invertido: %s)", async (invertir) => {
    const { confirmar } = await escenario({ invertir });
    expect((await confirmar()).extra).toEqual(resuelto);
  });

  it("resuelve una factura individual antigua que no alcanzaba a proponerse", async () => {
    const { result, txn, confirmar } = await escenario({ facturas: [["A103", 1200, MAYA, "2026-07-01"]] });
    expect(grupoDe(result, txn("T"))).toBeUndefined();
    expect((await confirmar()).extra).toEqual({ T: ["A103"] });
  });

  it("resuelve varios movimientos independientes en la misma pasada", async () => {
    const { confirmar } = await escenario({ facturas: [...PAR, ["A105", 900], ["A106", 1300]], movimientos: [T, ["U", 2200]] });
    expect((await confirmar()).extra).toEqual({ ...resuelto, U: ["A105", "A106"] });
    expect(reconcile).toHaveBeenCalledTimes(2); // el mes y una sola pasada
  });

  it("acepta un centavo de diferencia y rechaza dos", async () => {
    for (const [monto, esperado] of [[1200.01, resuelto], [1199.99, resuelto], [1200.02, {}], [1199.98, {}]] as const) {
      const { confirmar } = await escenario({ movimientos: [["T", monto]] });
      expect((await confirmar()).extra, String(monto)).toEqual(esperado);
    }
    // Reciente y con dos centavos de más: el alias la haría candidata, pero no cuadra.
    const reciente = await escenario({ facturas: [["A103", 1200]], movimientos: [["T", 1200.02]] });
    expect(await reciente.confirmar()).toMatchObject({ extra: {}, pasada: "completa" });
    for (const [monto, esperado] of [[1200.01, { T: ["A103"] }], [1200.02, {}]] as const) {
      const { confirmar } = await escenario({ facturas: [["A103", 1200, MAYA, "2026-07-01"]], movimientos: [["T", monto]] });
      const { extra, pasada } = await confirmar();
      expect({ extra, pasada }, `individual ${monto}`).toEqual({ extra: esperado, pasada: "completa" });
    }
  });
});

describe("A4: la segunda pasada no asigna", () => {
  const casos: [string, Parameters<typeof escenario>[0]][] = [
    ["una factura ya consumida por otro movimiento", { movimientos: [T, ["C", 500, "SPEI RECIBIDO CONSULTORIA MAYA"]] }],
    ["una factura reservada por otro grupo", { movimientos: [T, ["C", 500, "DEPOSITO 7788990"]] }],
    ["dos movimientos que compiten por las mismas facturas", { movimientos: [T, ["U", 1200]] }],
    ["dos movimientos que compiten por una factura individual", { facturas: [["A103", 1200, MAYA, "2026-07-01"]], movimientos: [T, ["U", 1200]] }],
    ["dos combinaciones igualmente plausibles", { facturas: [...PAR, ["A105", 800], ["A106", 400]] }],
    ["dos combinaciones que difieren en un centavo", { facturas: [...PAR, ["A105", 800.01], ["A106", 400]] }],
    ["una búsqueda truncada", { facturas: [...PAR, ...Array.from({ length: 15 }, (_, i): Factura => [`A${200 + i}`, 3000 + i])], movimientos: [T] }],
    ["una descripción que cita otro folio", { movimientos: [["T", 1200, `${LAURA} FACTURA 987`]] }],
    ["una descripción que también nombra a otro cliente", { movimientos: [["T", 1200, `${LAURA} ALTIPLANO`]] }],
    ["una descripción que trae el RFC de otro cliente", { movimientos: [["T", 1200, `${LAURA} ${GOLFO.rfc}`]], facturas: [...PAR, ["A109", 5000, GOLFO]] }],
    ["un cargo", { movimientos: [["T", 1200, LAURA, "cargo"]] }],
    ["un pagador que en este mismo reporte pagó por otro cliente", { facturas: [...PAR, ["A109", 5000, GOLFO]], movimientos: [T, ["C", 5000, `${LAURA} SOLUCIONES DEL GOLFO`]] }],
    ["un RFC genérico, que no identifica a un cliente", { maya: { rfc: PUBLICO, nombre: "CLIENTE MOSTRADOR" }, facturas: [["A103", 1200, { rfc: PUBLICO, nombre: "OTRO COMPRADOR" }, "2026-07-01"]] }],
  ];
  it.each(casos)("%s", async (_, datos) => {
    for (const invertir of [false, true]) {
      const { confirmar } = await escenario({ ...datos, invertir });
      const salida = await confirmar();
      expect(salida).toMatchObject({ extra: {}, pasada: "completa" });
      expect(salida.aprendidos).toHaveLength(2);
    }
  });

  it("un movimiento que una persona dejó sin factura, aunque el alias ahora lo explique", async () => {
    const { result, txn, ids, confirmar } = await escenario({ facturas: [["A103", 1200]] });
    const item = grupoDe(result, txn("T"));
    const { extendida: previa } = await comparar(result, item.id, [{ txnId: txn("T"), eventIds: [] }]);
    expect(previa.pasada).toBe("omitida");
    expect(previa.result.txnIdsRevisados).toEqual([txn("T")]);
    const { extra, result: final } = await confirmar(previa.result);
    expect(extra).toEqual({});
    expect(final.txnIdsRevisados).toEqual([txn("T"), ...grupoDe(result, txn("L")).txnIds]);
    expect(final.matches.some((m) => m.eventIds.includes(ids("A103")[0]))).toBe(false);
    // Control: lo que lo impide es la decisión registrada, no los datos.
    expect((await confirmar({ ...previa.result, txnIdsRevisados: [] })).extra).toEqual({ T: ["A103"] });
  });

  it("un movimiento ya decidido o en otro grupo sigue compitiendo como rival", async () => {
    const { result, txn, ids, confirmar } = await escenario({ facturas: [...PAR, ["A109", 5000, GOLFO]], movimientos: [T, ["U", 1200]] });
    expect((await confirmar({ ...result, txnIdsRevisados: [txn("U")] })).extra).toEqual({});
    const otro: ReviewItem = { id: "otro", motivo: "", txnIds: [txn("U")], eventIds: ids("A109"), opcionesPorTxn: { [txn("U")]: [ids("A109")] } };
    expect((await confirmar({ ...result, review: [...result.review, otro] })).extra).toEqual({});
  });

  it("un movimiento que espera en otro grupo, aunque las facturas que explica el alias estén libres", async () => {
    const { result, txn, ids, confirmar } = await escenario({ facturas: [...PAR, ["A109", 5000, GOLFO]] });
    const otro: ReviewItem = { id: "otro", motivo: "", txnIds: [txn("T")], eventIds: ids("A109"), opcionesPorTxn: { [txn("T")]: [ids("A109")] } };
    expect((await confirmar({ ...result, review: [...result.review, otro] })).extra).toEqual({});
  });

  it("nada por descarte: lo que elegiría un movimiento ya decidido no deja a otro sin rivales", async () => {
    // R cita la A109, pero una persona ya lo dejó sin factura.
    const R = (monto: number): Movimiento => ["R", monto, `${LAURA} FACTURA A109`];
    const rechazar = ({ result, txn }: Awaited<ReturnType<typeof escenario>>) => ({ ...result, matches: result.matches.filter((m) => m.txnId !== txn("R")), txnIdsRevisados: [txn("R")] });
    // T también puede pagar la A109. Reservarla para R convertiría a la suma en su única opción.
    const empate = await escenario({ facturas: [...PAR, ["A109", 1200]], movimientos: [T, R(1200)] });
    expect((await empate.confirmar(rechazar(empate))).extra).toEqual({});
    // Aquí la A109 no cuadra con T, pero la suma de T también la puede pagar R.
    const desplazada = await escenario({ facturas: [...PAR, ["A109", 1199.99]], movimientos: [["T", 1200.01], R(1200)] });
    expect((await desplazada.confirmar(rechazar(desplazada))).extra).toEqual({});
  });

  it("una factura reservada por cualquiera de los campos de otro grupo", async () => {
    const { result, txn, ids, confirmar } = await escenario({ facturas: [...PAR, ["A109", 5000, GOLFO]], movimientos: [T, ["C", 77, "DEPOSITO 7788990"]] });
    const c = txn("C");
    const [reservada] = ids("A104");
    const base: ReviewItem = { id: "otro", motivo: "", txnIds: [c], eventIds: ids("A109"), opcionesPorTxn: { [c]: [ids("A109")] } };
    const con = (campos: Partial<ReviewItem>) => confirmar({ ...result, review: [...result.review, { ...base, ...campos }] });
    expect((await con({})).extra).toEqual(resuelto);
    const desplazada = { txnId: c, contraparte: GOLFO.rfc, preferidas: ids("A109"), porFolio: false, opciones: [ids("A109")] };
    for (const [nombre, campos] of Object.entries({
      eventIds: { eventIds: [...ids("A109"), reservada] },
      opcionesPorTxn: { opcionesPorTxn: { [c]: [ids("A109"), [reservada]] } },
      busquedasTruncadas: { busquedasTruncadas: [{ txnId: c, contraparte: MAYA.rfc, eventIds: [reservada] }] },
      "desplazadas.opciones": { desplazadas: [{ ...desplazada, opciones: [[reservada]] }] },
      "desplazadas.eventIds": { desplazadas: [{ ...desplazada, eventIds: [reservada] }] },
      "desplazadas.preferidas": { desplazadas: [{ ...desplazada, preferidas: [...ids("A109"), reservada] }] },
    } satisfies Record<string, Partial<ReviewItem>>)) expect((await con(campos)).extra, nombre).toEqual({});
  });

  const alias = (rfc: string, tokens = ["DIAZ", "GOMEZ", "LAURA"]) => ({ tokens, rfc, nombre: "CLIENTE", ejemplo: LAURA, periodo: "2026-08", fecha: "2026-08-28" });

  it("con un alias repetido, en conflicto o anterior", async () => {
    const { result, txn, confirmar } = await escenario({});
    // Repetido: ya se conocía a Laura; Halcón es nuevo, pero no explica a T.
    const repetido = await confirmar(result, { version: 1, alias: [alias(MAYA.rfc)] });
    expect(repetido.aprendidos.map((a) => a.rfc)).toEqual([ALTIPLANO.rfc]);
    expect(repetido.extra).toEqual({});
    // En conflicto con lo que ya había, aunque las palabras no sean las mismas.
    for (const tokens of [["DIAZ", "GOMEZ", "LAURA"], ["LAURA"]]) expect((await confirmar(result, { version: 1, alias: [alias(GOLFO.rfc, tokens)] })).extra).toEqual({});
    // Un alias anterior que ya apuntaba a la misma contraparte: T no depende de lo recién aprendido.
    expect((await confirmar(result, { version: 1, alias: [alias(MAYA.rfc, ["LAURA"])] })).extra).toEqual({});
    expect(result.matches.some((m) => m.txnId === txn("T"))).toBe(false);
  });

  it("si la confirmación no enseña nada, y entonces ni siquiera la ejecuta", async () => {
    const { result, txn } = await escenario({});
    const item = grupoDe(result, txn("L"));
    vi.mocked(reconcile).mockClear();
    const { extendida } = await comparar(result, item.id, item.txnIds.map((txnId) => ({ txnId, eventIds: [] })));
    expect(extendida).toMatchObject({ aprendidos: [], automaticasExtra: [], atribuciones: {}, pasada: "omitida" });
    const conocida = { version: 1 as const, alias: [alias(MAYA.rfc), alias(ALTIPLANO.rfc, ["CORPORATIVA", "HALCON", "TESORERIA"])] };
    const decisiones = item.txnIds.map((txnId) => ({ txnId, eventIds: [result.events.find((e) => e.folio === (txnId === txn("L") ? "A101" : "A102"))!.id] }));
    expect((await comparar(result, item.id, decisiones, conocida)).extendida.pasada).toBe("omitida");
    expect(reconcile).not.toHaveBeenCalled();
  });
});

describe("Errores", () => {
  it("una decisión inválida se sigue rechazando", async () => {
    const { result } = await escenario({});
    await expect(aplicarRevisionConMemoria(result, result.review[0].id, [], MEMORIA_VACIA, FECHA)).rejects.toThrow("FALTAN_MOVIMIENTOS");
  });

  it.each(["una excepción", "un resultado incoherente"])("R5: ante %s conserva la revisión y el aprendizaje, y avisa", async (caso) => {
    const { result, txn, ids, confirmar } = await escenario({});
    const ordinaria = aplicarRevision(result, grupoDe(result, txn("L")).id, grupoDe(result, txn("L")).txnIds.map((txnId) => ({ txnId, eventIds: ids(txnId === txn("L") ? "A101" : "A102") })), MEMORIA_VACIA, FECHA);
    if (caso === "una excepción") vi.mocked(reconcile).mockRejectedValueOnce(new Error("dato privado"));
    else
      vi.mocked(reconcile).mockImplementationOnce(async (...args) => {
        const real = await vi.importActual<typeof import("../reconcile")>("../reconcile");
        const salida = await real.reconcile(...args);
        // La misma asignación dos veces: no debe quedar ni una de ellas.
        return { ...salida, matches: [...salida.matches, ...salida.matches] };
      });
    const salida = await confirmar();
    expect(salida).toMatchObject({ pasada: "fallida", automaticasExtra: [], atribuciones: {} });
    expect(salida.aprendidos).toHaveLength(2);
    expect(salida.result).toEqual({ ...ordinaria.result, trace: [...ordinaria.result.trace, salida.result.trace.at(-1)] });
    const aviso = salida.result.trace.at(-1)!;
    expect(aviso).toMatchObject({ step: PASO, status: "aviso" });
    expect(aviso.detail).not.toContain("privado");
    expect(translateTraceDetail(aviso.detail, "en")).toMatch(/^The second pass could not be completed/);
  });
});
