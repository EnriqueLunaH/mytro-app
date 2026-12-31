// Confirmar y aprender son decisiones distintas: qué evidencia pone en duda un alias y qué cambia al autorizarlo.

import { beforeAll, describe, expect, it } from "vitest";
import { translateStep, translateTraceDetail } from "@/i18n/analysis";
import { advertida, anticiparAprendizaje, MAX_INDEPENDIENTES, type PropuestaAlias } from "../aprendizaje";
import { evaluate } from "../evaluate";
import { MEMORIA_VACIA, respaldadaPorAlias, rfcPorAlias, type MemoriaAlias } from "../memoria";
import { runPipeline } from "../pipeline";
import { buildRecurringMonths } from "../recurrente";
import { aplicarRevision, aplicarRevisionConMemoria, validarRevision, type DecisionHumana } from "../revision";
import type { BankTxn, Cfdi, Match, PaymentEvent, ReconciliationResult, ReviewItem } from "../types";

const FECHA = "2026-09-28";
const congelar = <T>(valor: T): T => {
  if (valor && typeof valor === "object") Object.values(valor).forEach(congelar);
  return Object.freeze(valor);
};
const resumen = (ps: PropuestaAlias[]) => ps.map((p) => [p.decisiones.map((d) => d.txnId).join("+"), p.evidencia]);

// Reporte mínimo, ajeno a los datasets: TA y TB empatan entre la factura de Alfa y la de Beta.
const factura = (id: string, rfc: string, nombre: string, monto: number, fecha = "2026-03-02"): PaymentEvent => ({
  id, kind: "PUE", direccion: "ingreso", monto, fecha, contraparteRfc: rfc, contraparteNombre: nombre, cfdiUuids: [id], sourceUuid: id, folio: id, concepto: `Trabajo ${id}`,
});
const alfa = (id: string, monto: number, fecha?: string) => factura(id, "ALF010101AA1", "Alfa Norte", monto, fecha);
const beta = (id: string, monto: number, fecha?: string) => factura(id, "BET010101BB2", "Beta Sur", monto, fecha);
const gama = (id: string, monto: number, fecha?: string) => factura(id, "GAM010101CC3", "Gama Este", monto, fecha);
const abono = (id: string, descripcion: string, monto: number, fecha = "2026-03-05"): BankTxn => ({ id, descripcion, monto, fecha, tipo: "abono" });

const PAGADOR = "SPEI RECIBIDO RAMIRO OCHOA";
const grupo: ReviewItem = { id: "g", motivo: "Empate", txnIds: ["TA", "TB"], eventIds: ["A1", "B1"], opcionesPorTxn: { TA: [["A1"], ["B1"]], TB: [["A1"], ["B1"]] } };
function reporte({ txns = [], events = [], matches = [], ...otros }: Partial<ReconciliationResult> = {}, propio = PAGADOR): ReconciliationResult {
  return {
    rfcContribuyente: "YOO010101YY9", periodo: "2026-03", cfdis: [], review: [grupo], findings: [], trace: [], matches,
    txns: [abono("TA", propio, 700), abono("TB", "ABONO TRANSF VIVEROS QUETZAL", 700), ...txns],
    events: [alfa("A1", 700), beta("B1", 700), ...events],
    resumen: { cfdis: 0, movimientos: 0, conciliados: 0, porRevisar: 1, hallazgos: 0, montoConciliado: 0, montoSinSoporte: 0, llmDisponible: false },
    ...otros,
  };
}
/** TA paga a Beta y TB a Alfa. */
const CRUZADAS: DecisionHumana[] = [{ txnId: "TA", eventIds: ["B1"] }, { txnId: "TB", eventIds: ["A1"] }];
const DERECHAS: DecisionHumana[] = [{ txnId: "TA", eventIds: ["A1"] }, { txnId: "TB", eventIds: ["B1"] }];
const anticipar = (r: ReconciliationResult, decisiones = CRUZADAS, memoria: MemoriaAlias = MEMORIA_VACIA) => anticiparAprendizaje(r, "g", decisiones, memoria, FECHA);
const evidencias = (r: ReconciliationResult, decisiones = CRUZADAS, memoria?: MemoriaAlias) => anticipar(r, decisiones, memoria).map((p) => p.evidencia);
const NADA = ["sin-contradiccion", "sin-contradiccion"];
const AMBAS = ["contradiccion-directa", "asignacion-competidora"];
/** Otro pago del mismo pagador que solo explican, sumadas, dos facturas de Alfa. */
const doble = (descripcion = PAGADOR) => ({ txns: [abono("T9", descripcion, 1100, "2026-03-20")], events: [alfa("A2", 500), alfa("A3", 600)] });

describe("Regla de evidencia", () => {
  it("un pago independiente del mismo pagador contradice el alias directo y el que usa la factura disputada", () => {
    const [directa, competidora] = anticipar(reporte(doble()));
    expect(directa).toMatchObject({
      alias: { rfc: "BET010101BB2", tokens: ["OCHOA", "RAMIRO"] }, evidencia: "contradiccion-directa",
      duda: { disputado: "TA", movimiento: "T9", eventIds: ["A2", "A3"], contraparte: "Alfa Norte", disputadas: ["A1"] },
    });
    expect(competidora).toMatchObject({ alias: { rfc: "ALF010101AA1" }, evidencia: "asignacion-competidora", duda: { disputado: "TA", movimiento: "T9" } });
  });

  it("la respuesta que esa evidencia respalda no se advierte, ni la del otro movimiento", () => {
    expect(evidencias(reporte(doble()), DERECHAS)).toEqual(NADA);
  });

  it("detecta la asignación competidora aunque el movimiento disputado se deje sin factura", () => {
    expect(evidencias(reporte(doble()), [{ txnId: "TA", eventIds: [] }, CRUZADAS[1]])).toEqual(["asignacion-competidora"]);
    expect(evidencias(reporte(doble()), [CRUZADAS[0], { txnId: "TB", eventIds: [] }])).toEqual(["contradiccion-directa"]);
  });

  it("vale como evidencia una conciliación existente, salvo la que se apoyó en un alias", () => {
    const match = (razones: string[], method: Match["method"] = "suma"): Match => ({ txnId: "T9", eventIds: ["A2", "A3"], method, confidence: 0.9, diferencia: 0, razones });
    expect(evidencias(reporte({ ...doble(), matches: [match(["contraparte reconocida en la descripción"])] }))).toEqual(AMBAS);
    expect(evidencias(reporte({ ...doble(), matches: [match(["contraparte reconocida por un alias aprendido (OCHOA RAMIRO)"])] }))).toEqual(NADA);
    expect(respaldadaPorAlias(match(["contraparte reconocida por un alias aprendido (OCHOA)"], "humano"))).toBe(false);
  });

  it.each<[string, Partial<ReconciliationResult>]>([
    ["no hay otro movimiento", {}],
    ["cuadra el importe, pero paga otra persona", doble("SPEI RECIBIDO MARCELA ORTIZ")],
    ["falta una de las palabras del pagador", doble("SPEI RECIBIDO RAMIRO")],
    ["el importe no cuadra", { ...doble(), events: [alfa("A2", 500), alfa("A3", 601)] }],
    ["hay dos sumas posibles", { ...doble(), events: [...doble().events, alfa("A4", 800), alfa("A5", 300)] }],
    ["hay dos facturas con ese importe", { ...doble(), events: [alfa("A2", 1100), alfa("A3", 1100)] }],
    ["otra contraparte tiene demasiadas facturas para descartar una suma", {
      ...doble(), events: [alfa("A2", 1100), gama("C1", 480), gama("C2", 620), ...Array.from({ length: 14 }, (_, i) => gama(`C${i + 3}`, 5000 + i * 37))],
    }],
    ["la única factura no cuadra al centavo", { ...doble(), events: [alfa("A2", 1100.4)] }],
    ["la descripción cita otra factura", { ...doble(`${PAGADOR} FACT 987`), events: [{ ...alfa("A2", 1100), folio: "A123" }] }],
    ["otro movimiento también puede pagarlas en una suma", { ...doble(), txns: [...doble().txns!, abono("T8", "DEPOSITO", 890, "2026-03-08")], events: [...doble().events, alfa("A4", 390)] }],
    ["es un traspaso entre cuentas propias", doble(`TRASPASO ENTRE CUENTAS PROPIAS ${PAGADOR}`)],
    ["una persona lo repartió entre dos contrapartes", {
      ...doble(), events: [alfa("A2", 500), gama("C1", 600)], matches: [{ txnId: "T9", eventIds: ["A2", "C1"], method: "humano" as const, confidence: 1, diferencia: 0, razones: [] }],
    }],
    ["otra contraparte también lo explica", { ...doble(), events: [...doble().events, gama("C1", 1100)] }],
    ["otro movimiento también puede pagar esas facturas", { ...doble(), txns: [...doble().txns!, abono("T8", "DEPOSITO", 500, "2026-03-08")] }],
    ["las facturas son posteriores al pago", { ...doble(), events: [alfa("A2", 500, "2026-04-20"), alfa("A3", 600, "2026-04-20")] }],
    ["la dirección no corresponde", { ...doble(), txns: [{ ...doble().txns![0], tipo: "cargo" as const }] }],
    ["las facturas ya se usaron", { ...doble(), txns: [...doble().txns!, abono("T8", "ALFA NORTE", 500)], matches: [{ txnId: "T8", eventIds: ["A2"], method: "exacto" as const, confidence: 1, diferencia: 0, razones: [] }] }],
    ["la descripción nombra a otra contraparte", { ...doble(`${PAGADOR} GAMA ESTE`), events: [...doble().events, gama("C1", 90)] }],
    ["una persona ya lo dejó sin factura", { ...doble(), txnIdsRevisados: ["T9"] }],
    ["el pagador es de una contraparte que el grupo no ofrecía", { ...doble(), events: [gama("C2", 500), gama("C3", 600)] }],
  ])("sin evidencia suficiente si %s", (_, extra) => {
    expect(evidencias(reporte(extra))).toEqual(NADA);
  });

  it("una palabra genérica no identifica a nadie, aunque se repita", () => {
    expect(evidencias(reporte(doble("SPEI RECIBIDO SERVICIOS"), "SPEI RECIBIDO SERVICIOS"))).toEqual(NADA);
  });

  it("con una sola palabra en común exige que no haya otras", () => {
    expect(evidencias(reporte(doble("DEPOSITO OCHOA"), "DEPOSITO OCHOA"))).toEqual(AMBAS);
    expect(evidencias(reporte(doble("DEPOSITO OCHOA LUCIA"), "DEPOSITO OCHOA"))).toEqual(NADA);
  });

  it("no usa los movimientos del propio grupo ni la memoria como evidencia", () => {
    const enGrupo = reporte(doble());
    enGrupo.review = [{ ...grupo, txnIds: ["TA", "TB", "T9"], eventIds: ["A1", "B1", "A2", "A3"], opcionesPorTxn: { ...grupo.opcionesPorTxn, T9: [["A2", "A3"]] } }];
    expect(evidencias(enGrupo, [...CRUZADAS, { txnId: "T9", eventIds: [] }])).toEqual(NADA);
    const ajena: MemoriaAlias = { version: 1, alias: [{ tokens: ["MARCELA", "ORTIZ"], rfc: "ALF010101AA1", nombre: "Alfa", ejemplo: "", periodo: "2026-02", fecha: FECHA }] };
    expect(evidencias(reporte(doble("SPEI MARCELA ORTIZ")), CRUZADAS, ajena)).toEqual(NADA);
  });

  it("si el pagador tiene evidencia de los dos clientes, no hay contradicción", () => {
    const r = reporte({ txns: [...doble().txns, abono("T7", PAGADOR, 900)], events: [...doble().events, beta("B2", 900)] });
    expect(evidencias(r, [CRUZADAS[0], { txnId: "TB", eventIds: [] }])).toEqual(["sin-contradiccion"]);
    expect(evidencias(r, DERECHAS)).toEqual(NADA);
  });

  it("no advierte la asignación competidora si su propio pagador la respalda", () => {
    const r = reporte({ txns: [...doble().txns, abono("T7", "ABONO TRANSF VIVEROS QUETZAL", 930)], events: [...doble().events, alfa("A7", 930)] });
    expect(evidencias(r)).toEqual(["contradiccion-directa", "sin-contradiccion"]);
  });

  it("basta una sola factura si es la única explicación posible", () => {
    expect(evidencias(reporte({ ...doble(), events: [alfa("A2", 1100)] }))).toEqual(AMBAS);
  });

  it("no depende del orden, no modifica nada y solo cambia de huella si cambia la decisión, el contexto o la evidencia", () => {
    const r = congelar(reporte(doble()));
    const base = anticipar(r);
    const alReves = { ...r, txns: [...r.txns].reverse(), events: [...r.events].reverse() };
    expect(anticipar(alReves)).toEqual(base);
    expect(anticiparAprendizaje(r, "g", CRUZADAS, MEMORIA_VACIA, "2026-10-01").map((p) => p.huella)).toEqual(base.map((p) => p.huella));
    const otras = [
      ...anticiparAprendizaje(r, "g", CRUZADAS, MEMORIA_VACIA, FECHA, "otro"),
      ...anticipar(reporte()),
      ...anticipar(r, DERECHAS),
      ...anticipar({ ...r, periodo: "2026-04" }),
      ...anticipar({ ...r, rfcContribuyente: "OTR010101ZZ1" }),
    ].map((p) => p.huella);
    for (const { huella } of base) expect(otras).not.toContain(huella);
    expect(anticiparAprendizaje(r, "no-existe", CRUZADAS, MEMORIA_VACIA, FECHA)).toEqual([]);
  });

  it("analiza un máximo de movimientos del mismo pagador, empezando por los más cercanos en fecha", () => {
    const relleno = (n: number, fecha: string) => Array.from({ length: n }, (_, i) => abono(`R${i}`, PAGADOR, 3, fecha));
    const con = (n: number, fecha: string) => evidencias(reporte({ ...doble(), txns: [...relleno(n, fecha), ...doble().txns] }));
    expect(con(MAX_INDEPENDIENTES - 1, "2026-03-05")).toEqual(AMBAS);
    expect(con(MAX_INDEPENDIENTES, "2026-03-05")).toEqual(NADA);
    expect(con(MAX_INDEPENDIENTES, "2026-06-05")).toEqual(AMBAS);
  });

  it("elegir otra factura de la misma contraparte cambia la huella", () => {
    const r = reporte({ ...doble(), events: [...doble().events, beta("B9", 700)] });
    r.review = [{ ...grupo, eventIds: ["A1", "B1", "B9"], opcionesPorTxn: { TA: [["A1"], ["B1"], ["B9"]], TB: [["A1"], ["B1"], ["B9"]] } }];
    const [una, otra] = ["B1", "B9"].map((id) => anticipar(r, [{ txnId: "TA", eventIds: [id] }, { txnId: "TB", eventIds: [] }])[0]);
    expect(una.alias).toEqual(otra.alias);
    expect(una.duda).toEqual(otra.duda);
    expect(una.huella).not.toBe(otra.huella);
  });

  it("no analiza lo que no se aprendería: nombre reconocido, alias ya conocido o ninguna factura", () => {
    const conocida: MemoriaAlias = { version: 1, alias: anticipar(reporte()).map((p) => p.alias) };
    expect(anticipar(reporte(doble()), CRUZADAS, conocida)).toEqual([]);
    expect(anticipar(reporte(doble()), CRUZADAS.map((d) => ({ ...d, eventIds: [] })))).toEqual([]);
    expect(anticipar(reporte({}, "SPEI BETA SUR")).map((p) => p.alias.rfc)).toEqual(["ALF010101AA1"]);
  });
});

describe("Confirmar sin aprender", () => {
  const seeds = [1, 2, 3];
  const meses = new Map(seeds.map((seed) => [seed, buildRecurringMonths({ seed, meses: 1 })[0]]));
  const iniciales = new Map<number, ReconciliationResult>();
  beforeAll(async () => {
    for (const [seed, ds] of meses) iniciales.set(seed, await runPipeline(ds.cfdiFiles, { ...ds.bankCsv, kind: "csv" }));
  });
  /** Laura y Halcón respondidos con las facturas indicadas ("A101", "A102" o nada). */
  function caso(seed: number, laura: string | null, halcon: string | null) {
    const ds = meses.get(seed)!;
    const result = iniciales.get(seed)!;
    const evento = (folio: string | null) => (folio ? [result.events.find((e) => e.sourceUuid === ds.uuidByKey[`m1-F-${folio}`])!.id] : []);
    const [T01, T02, T03] = [1, 2, 3].map((n) => ds.txnIdByKey[`m1-T0${n}`]);
    const item = result.review.find((g) => g.txnIds.includes(T01))!;
    const decisiones = [{ txnId: T01, eventIds: evento(laura) }, { txnId: T02, eventIds: evento(halcon) }];
    expect(validarRevision(result, item.id, decisiones)).toBeNull();
    const propuestas = anticiparAprendizaje(result, item.id, decisiones, MEMORIA_VACIA, FECHA);
    const aplicar = (autorizaciones?: string[]) => aplicarRevisionConMemoria(result, item.id, decisiones, MEMORIA_VACIA, FECHA, autorizaciones && { autorizaciones });
    return { ds, result, item, decisiones, propuestas, aplicar, T01, T02, T03 };
  }

  it.each(seeds)("semilla %i: la respuesta correcta no se advierte y da lo mismo que antes", async (seed) => {
    const { ds, propuestas, aplicar } = caso(seed, "A101", "A102");
    expect(propuestas.map((p) => p.evidencia)).toEqual(NADA);
    const salida = await aplicar([]);
    expect(salida).toEqual(await aplicar());
    expect(evaluate(salida.result, ds)).toMatchObject({ conciliacion: { tp: 9, fp: 0 }, hallazgos: { fp: 0 } });
  });

  it.each(seeds)("semilla %i: el intercambio se advierte en ambos y sin autorizar no se aprende ni se reutiliza", async (seed) => {
    const { propuestas, aplicar, T01, T02, T03 } = caso(seed, "A102", "A101");
    expect(resumen(propuestas)).toEqual([[T01, "contradiccion-directa"], [T02, "asignacion-competidora"]]);
    expect(propuestas.every((p) => p.duda!.movimiento === T03)).toBe(true);

    const historica = await aplicar();
    const prudente = await aplicar([]);
    expect(prudente.memoria).toBe(MEMORIA_VACIA);
    expect(prudente).toMatchObject({ aprendidos: [], automaticasExtra: [], noAprendidos: propuestas });
    // La decisión humana y los hallazgos son los mismos: solo cambia lo que se recuerda.
    expect(prudente.result.matches).toEqual(historica.result.matches);
    expect(prudente.result.matches.filter((m) => m.method === "humano").map((m) => m.txnId).sort()).toEqual([T01, T02].sort());
    expect(prudente.result.txnIdsRevisados).toEqual(historica.result.txnIdsRevisados);
    expect(prudente.result.findings).toEqual(historica.result.findings);

    const autorizada = await aplicar(propuestas.map((p) => p.huella));
    expect(autorizada).toEqual(historica);
  });

  it("cada alias del grupo se decide por separado, sin perder los anteriores", () => {
    const { result, item, decisiones, propuestas } = caso(1, "A102", "A101");
    const previa: MemoriaAlias = { version: 1, alias: [{ tokens: ["NORTE"], rfc: "SGO160101SG1", nombre: "N", ejemplo: "NORTE", periodo: "2026-08", fecha: FECHA }] };
    for (const [autorizada, vetada] of [propuestas, [...propuestas].reverse()]) {
      const salida = aplicarRevision(result, item.id, decisiones, previa, FECHA, { autorizaciones: [autorizada.huella] });
      expect(salida.memoria.alias).toEqual([...previa.alias, autorizada.alias]);
      expect(salida.noAprendidos.map((p) => p.alias)).toEqual([vetada.alias]);
    }
  });

  it("una autorización de otra selección u otro contexto no sirve", () => {
    const { result, item, decisiones, propuestas } = caso(1, "A102", "A101");
    const soloLaura = caso(1, "A102", null).propuestas.map((p) => p.huella);
    const ajenas = [...caso(1, "A101", "A102").propuestas.map((p) => p.huella), "", "x"];
    expect(aplicarRevision(result, item.id, decisiones, MEMORIA_VACIA, FECHA, { autorizaciones: ajenas }).aprendidos).toEqual([]);
    const enOtro = { autorizaciones: propuestas.map((p) => p.huella), contexto: "otro" };
    expect(aplicarRevision(result, item.id, decisiones, MEMORIA_VACIA, FECHA, enOtro).aprendidos).toEqual([]);
    // La de Laura sí corresponde: su movimiento, su factura y su evidencia no cambiaron.
    expect(aplicarRevision(result, item.id, decisiones, MEMORIA_VACIA, FECHA, { autorizaciones: soloLaura }).aprendidos).toEqual([propuestas[0].alias]);
  });

  it("autorizar no salta el conflicto entre alias", () => {
    const { result, item, decisiones, propuestas, T01 } = caso(1, "A102", "A101");
    const contraria: MemoriaAlias = { version: 1, alias: [{ ...propuestas[0].alias, rfc: propuestas[1].alias.rfc }] };
    const huellas = anticiparAprendizaje(result, item.id, decisiones, contraria, FECHA).map((p) => p.huella);
    const { memoria } = aplicarRevision(result, item.id, decisiones, contraria, FECHA, { autorizaciones: huellas });
    expect(memoria.alias.length).toBeGreaterThan(1);
    expect(rfcPorAlias(memoria, result.txns.find((t) => t.id === T01)!.descripcion)).toBeNull();
  });

  it("dos movimientos que enseñan el mismo alias se deciden juntos", () => {
    const r = reporte({ ...doble(), events: [...doble().events, beta("B9", 700)] });
    r.txns[1].descripcion = PAGADOR;
    r.cfdis = r.events.map((ev) => ({ uuid: ev.sourceUuid, folio: ev.folio, tipo: "I", fecha: ev.fecha, total: ev.monto, emisor: { rfc: r.rfcContribuyente, nombre: "Yo" }, receptor: { rfc: ev.contraparteRfc, nombre: ev.contraparteNombre }, conceptos: [], pagos: [] }) as unknown as Cfdi);
    r.review = [{ ...grupo, eventIds: ["A1", "B1", "B9"], opcionesPorTxn: { TA: [["A1"], ["B1"], ["B9"]], TB: [["A1"], ["B1"], ["B9"]] } }];
    const decisiones = [{ txnId: "TA", eventIds: ["B1"] }, { txnId: "TB", eventIds: ["B9"] }];
    const propuestas = anticipar(r, decisiones);
    expect(resumen(propuestas)).toEqual([["TA+TB", "contradiccion-directa"]]);
    expect(aplicarRevision(r, "g", decisiones, MEMORIA_VACIA, FECHA, { autorizaciones: [] }).aprendidos).toEqual([]);
    expect(aplicarRevision(r, "g", decisiones, MEMORIA_VACIA, FECHA, { autorizaciones: [propuestas[0].huella] }).aprendidos).toHaveLength(1);
  });

  it("la traza lo cuenta en ambos idiomas y no aparece si no hubo advertencias", async () => {
    const paso = (r: ReconciliationResult) => r.trace.find((t) => t.step === "Confirmar sin recordar");
    expect(paso((await caso(1, "A101", "A102").aplicar([])).result)).toBeUndefined();
    const { step, detail } = paso((await caso(1, "A102", "A101").aplicar([])).result)!;
    expect(detail).toMatch(/^2 alias/);
    expect(translateStep(step, "en")).toBe("Confirm without remembering");
    expect(translateTraceDetail(detail, "en")).toMatch(/^2 alias\(es\) with contradicting evidence/);
  });

  it("`advertida` distingue los tres códigos", () => {
    expect(caso(1, "A102", "A101").propuestas.map(advertida)).toEqual([true, true]);
    expect(caso(1, "A101", "A102").propuestas.map(advertida)).toEqual([false, false]);
  });
});
