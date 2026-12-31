import { describe, expect, it } from "vitest";
import { translateMotivo, translateReason } from "../../i18n/analysis";
import { audit, noRequiereCfdi } from "../audit";
import { evaluate } from "../evaluate";
import { MEMORIA_VACIA, type MemoriaAlias } from "../memoria";
import { parseCfdi } from "../cfdi";
import { mesTruncado } from "./mes-truncado";
import { runPipeline } from "../pipeline";
import { buildContrapartes, buildPaymentEvents, participantes, reconcile, type Resolver } from "../reconcile";
import { assembleDataset, buildSampleDataset, USER_RFC, type SampleDataset } from "../sample";
import { aplicarRevision, validarRevision } from "../revision";
import { buildStressDataset, mulberry32 } from "../stress";
import type { BankTxn, PaymentEvent, ReconciliationResult } from "../types";

const HALCON = { contraparteRfc: "CHA150310AB1", contraparteNombre: "CONSULTORIA HALCON SA DE CV" };
const PUMA = { contraparteRfc: "CPU160420CD2", contraparteNombre: "CONSULTORIA PUMA SA DE CV" };

const factura = (id: string, monto: number, o: Partial<PaymentEvent> = {}): PaymentEvent => ({
  id,
  kind: "PUE",
  direccion: "ingreso",
  monto,
  fecha: "2026-11-10",
  ...HALCON,
  cfdiUuids: [id],
  sourceUuid: id,
  concepto: "Servicio",
  ...o,
});
const abono = (id: string, monto: number, descripcion = "SPEI RECIBIDO CONSULTORIA HALCON", o: Partial<BankTxn> = {}): BankTxn => ({
  id,
  fecha: "2026-11-10",
  descripcion,
  tipo: "abono",
  monto,
  ...o,
});

const ordenadas = (opciones: string[][] = []) => opciones.map((o) => [...o].sort().join("+")).sort();

const rnd = mulberry32(3);
const mezclar = <T>(xs: T[]): T[] => xs.map((x) => ({ x, k: rnd() })).sort((a, b) => a.k - b.k).map(({ x }) => x);

/** Concilia en varios órdenes de entrada, que deben coincidir. Comprueba de paso que ningún evento se reutiliza. */
async function conciliar(events: PaymentEvent[], txns: BankTxn[], resolver?: Resolver, memoria?: MemoriaAlias) {
  const resumir = async (evs: PaymentEvent[], ts: BankTxn[]) => {
    const r = await reconcile(evs, ts, resolver, memoria);
    const usados = r.matches.flatMap((m) => m.eventIds);
    expect(new Set(usados).size).toBe(usados.length);
    expect(new Set(r.matches.map((m) => m.txnId)).size).toBe(r.matches.length);
    expect(r.stats.exactos + r.stats.sumas + r.stats.resueltosIa).toBe(r.matches.length);
    expect(r.stats.aRevision).toBe(r.review.length);
    return {
      conciliadas: Object.fromEntries(r.matches.map((m) => [m.txnId, [...m.eventIds].sort().join("+")])),
      revision: Object.fromEntries(r.review.flatMap((q) => q.txnIds.map((id) => [id, ordenadas(q.opcionesPorTxn?.[id])]))),
      motivos: r.review.map((q) => q.motivo).sort(),
      razones: r.matches.flatMap((m) => m.razones),
    };
  };
  const directo = await resumir(events, txns);
  const ordenes: [PaymentEvent[], BankTxn[]][] = [[[...events].reverse(), [...txns].reverse()], ...Array.from({ length: 6 }, (): [PaymentEvent[], BankTxn[]] => [mezclar(events), mezclar(txns)])];
  for (const [evs, ts] of ordenes) {
    const otro = await resumir(evs, ts);
    expect(otro.conciliadas).toEqual(directo.conciliadas);
    expect(otro.revision).toEqual(directo.revision);
    expect(otro.motivos).toEqual(directo.motivos);
  }
  return directo;
}

const correr = (ds: SampleDataset) => runPipeline(ds.cfdiFiles, { ...ds.bankCsv, kind: "csv" });

/** Claves de la respuesta correcta (F-A158…) que el resultado asigna u ofrece a un movimiento. */
function porClave(result: ReconciliationResult, ds: SampleDataset, movimiento: string) {
  const claves = new Map(Object.entries(ds.uuidByKey).map(([k, u]) => [u, k]));
  const eventos = new Map(result.events.map((e) => [e.id, claves.get(e.sourceUuid)!]));
  const txnId = ds.txnIdByKey[movimiento];
  const nombrar = (ids: string[]) => ids.map((id) => eventos.get(id)!);
  const match = result.matches.find((m) => m.txnId === txnId);
  const item = result.review.find((r) => r.txnIds.includes(txnId));
  return { asignada: match ? ordenadas([nombrar(match.eventIds)])[0] : null, opciones: ordenadas(item?.opcionesPorTxn?.[txnId]?.map(nombrar)) };
}

describe("A1: meses difíciles a escala 5", () => {
  it.each([
    { seed: 18, movimiento: "M093", descartar: "F-A163", suma: "F-A158+F-A159", iniciales: 66, automatica: true },
    { seed: 23, movimiento: "M077", descartar: "F-A102", suma: "F-A149+F-A151+F-A152", iniciales: 68, automatica: true },
    // El banco cortó el nombre a "COMERCIALIZADORA", que comparten dos clientes: decide una persona.
    { seed: 29, movimiento: "M064", descartar: "F-A104", suma: "F-A137+F-A139", iniciales: 68, automatica: false },
  ])("semilla $seed: $movimiento ya no se asigna a $descartar", async ({ seed, movimiento, descartar, suma, iniciales, automatica }) => {
    const ds = buildStressDataset({ seed, escala: 5 });
    const result = await correr(ds);
    const { conciliacion, idsInventados } = evaluate(result, ds);
    const { asignada, opciones } = porClave(result, ds, movimiento);
    expect(ds.truth.matches[movimiento].slice().sort().join("+")).toBe(suma);
    if (automatica) expect(asignada).toBe(suma);
    else {
      expect(asignada).toBeNull();
      expect(opciones).toEqual([descartar, suma].sort());
    }
    expect(conciliacion.fp).toBe(0);
    expect(idsInventados).toBe(0);
    expect(conciliacion.tp).toBeGreaterThanOrEqual(iniciales);
  });

  it("barrido de las semillas 4 a 33: cero falsas y aciertos por semilla", async () => {
    // Las demás semillas tienen 70. En 12, 13, 21 y 30 el banco solo escribió "DISTRIBUIDORA DEL" o
    // "COMERCIALIZADORA" en un depósito de varias facturas: esa suma la confirma una persona.
    const aciertos: Record<number, number> = { 12: 69, 13: 69, 21: 69, 22: 68, 29: 68, 30: 69 };
    const total = { aciertos: 0, esperados: 0, falsas: 0, inventados: 0 };
    for (let seed = 4; seed <= 33; seed++) {
      const ds = buildStressDataset({ seed, escala: 5 });
      const { conciliacion, idsInventados } = evaluate(await correr(ds), ds);
      expect(conciliacion.tp, `semilla ${seed}`).toBe(aciertos[seed] ?? 70);
      total.aciertos += conciliacion.tp;
      total.esperados += conciliacion.tp + conciliacion.fn;
      total.falsas += conciliacion.fp;
      total.inventados += idsInventados;
    }
    expect(total).toEqual({ aciertos: 2092, esperados: 2482, falsas: 0, inventados: 0 });
  }, 60_000);
});

describe("A2: traspasos propios", () => {
  it("no concilia un traspaso propio con una factura del mismo importe", async () => {
    const ds = assembleDataset({
      invoices: [{ key: "F1", folio: "A101", fecha: "2026-11-10", direccion: "ingreso", contraparte: { rfc: HALCON.contraparteRfc, nombre: HALCON.contraparteNombre }, concepto: "Servicio", total: 1000, metodoPago: "PUE", formaPago: "03" }],
      pagos: [],
      txns: [{ key: "T1", fecha: "2026-11-10", descripcion: "TRASPASO PROPIO", tipo: "abono", monto: 1000 }],
      truth: { matches: {}, findings: [{ code: "CFDI_SIN_PAGO", ref: "F1" }] },
      saldoInicial: 0,
      bankName: "traspaso",
    });
    const result = await runPipeline(ds.cfdiFiles, { ...ds.bankCsv, kind: "csv" }, { rfc: ds.rfc });
    expect(result.matches).toEqual([]);
    expect(result.review).toEqual([]);
    expect(result.findings.map((f) => f.code)).toEqual(["CFDI_SIN_PAGO"]);
  });

  it("tampoco lo usa en sumas ni lo envía al resolutor", async () => {
    let llamadas = 0;
    const resolver: Resolver = async () => (llamadas++, []);
    const traspaso = abono("t1", 1000, "TRASPASO ENTRE CUENTAS PROPIAS CONSULTORIA HALCON");
    const suma = await conciliar([factura("e4", 400), factura("e6", 600)], [traspaso], resolver);
    const empate = await conciliar([factura("e1", 1000), factura("e2", 1000)], [traspaso], resolver);
    for (const r of [suma, empate]) expect(r).toMatchObject({ conciliadas: {}, revision: {} });
    expect(llamadas).toBe(0);
  });

  it("un traspaso a cuentas de terceros sí puede pagar una factura", async () => {
    const t = abono("t1", 1000, "TRASPASO ENTRE CUENTAS DE TERCEROS CONSULTORIA HALCON");
    expect((await conciliar([factura("e1", 1000)], [t])).conciliadas).toEqual({ t1: "e1" });
    expect(noRequiereCfdi(t)).toBeNull();
    expect(audit({ rfc: "X", cfdis: [], txns: [t], events: [], matches: [], review: [] }).map((f) => f.code)).toEqual(["INGRESO_SIN_CFDI"]);
  });
});

describe("A3: sumas de una sola contraparte", () => {
  const e4 = factura("e4", 400);
  const e6 = factura("e6", 600);

  it("rechaza la suma de RFC distintos con nombres parecidos", async () => {
    const r = await conciliar([e4, { ...e6, ...PUMA }], [abono("t1", 1000, "SPEI RECIBIDO CONSULTORIA")]);
    expect(r).toMatchObject({ conciliadas: {}, revision: {} });
  });

  it("no junta clientes distintos que comparten el RFC genérico", async () => {
    const generico = "XAXX010101000";
    const r = await conciliar([{ ...e4, contraparteRfc: generico }, { ...e6, ...PUMA, contraparteRfc: generico }], [abono("t1", 1000, "SPEI RECIBIDO CONSULTORIA")]);
    expect(r).toMatchObject({ conciliadas: {}, revision: {} });
  });

  it("acepta la suma del mismo RFC sin rivales", async () => {
    expect((await conciliar([e4, e6], [abono("t1", 1000)])).conciliadas).toEqual({ t1: "e4+e6" });
  });

  it("conserva el empate con una factura individual igualmente respaldada, sin consultar a la IA", async () => {
    const resolver: Resolver = async () => {
      throw new Error("el resolutor no debe recibir sumas");
    };
    const r = await conciliar([e4, e6, factura("e10", 1000)], [abono("t1", 1000)], resolver);
    expect(r).toMatchObject({ conciliadas: {}, revision: { t1: ["e10", "e4+e6"] }, motivos: ["Empate entre una factura individual y una suma de facturas"] });
  });

  it("prefiere la suma con identidad sólida a un par ajeno o con diferencia, y dice por qué", async () => {
    const ajeno = await conciliar([e4, e6, factura("e10", 1000, { ...PUMA })], [abono("t1", 1000)]);
    const conDiferencia = await conciliar([e4, e6, factura("e10", 1005)], [abono("t1", 1000)]);
    expect(ajeno.conciliadas).toEqual({ t1: "e4+e6" });
    expect(ajeno.razones).toContain("se descartaron 1 alternativa(s) con evidencia más débil (nombre completo o folio)");
    expect(conDiferencia.conciliadas).toEqual({ t1: "e4+e6" });
    expect(conDiferencia.razones).toContain("se descartaron 1 alternativa(s) con evidencia más débil (monto exacto)");
  });

  it("el RFC pesa más que el nombre y el folio distingue dentro de un mismo cliente", async () => {
    const rfc = await conciliar([e4, e6, factura("e10", 1000, { ...PUMA })], [abono("t1", 1000, `SPEI CONSULTORIA HALCON ${PUMA.contraparteRfc}`)]);
    const folio = await conciliar([e4, e6, factura("e10", 1000, { folio: "A158" })], [abono("t1", 1000, "SPEI CONSULTORIA HALCON FACT A158")]);
    const referencia = await conciliar([e4, e6, factura("e10", 1000, { folio: "A158" })], [abono("t1", 1000, "SPEI CONSULTORIA HALCON REF 0015890")]);
    expect(rfc.conciliadas).toEqual({ t1: "e10" });
    expect(folio.conciliadas).toEqual({ t1: "e10" });
    expect(referencia.revision).toEqual({ t1: ["e10", "e4+e6"] });
  });

  it("un alias aprendido acredita la identidad de la suma", async () => {
    const memoria: MemoriaAlias = { version: 1, alias: [{ tokens: ["GOMEZ", "LAURA"], rfc: HALCON.contraparteRfc, nombre: HALCON.contraparteNombre, ejemplo: "", periodo: "2026-10", fecha: "2026-10-31" }] };
    const r = await conciliar([e4, e6, factura("e10", 1000, { ...PUMA })], [abono("t1", 1000, "SPEI RECIBIDO LAURA GOMEZ")], undefined, memoria);
    expect(r.conciliadas).toEqual({ t1: "e4+e6" });
  });

  it("una palabra compartida no acredita identidad", async () => {
    const r = await conciliar([e4, e6, factura("e10", 1005, { ...PUMA })], [abono("t1", 1000, "SPEI RECIBIDO CONSULTORIA")]);
    expect(r).toMatchObject({ conciliadas: {}, revision: { t1: ["e10", "e4+e6"] } });
  });
});

describe("Facturas disputadas por varios movimientos", () => {
  const e4 = factura("e4", 400);
  const e6 = factura("e6", 600);

  it("un par sin identidad no le quita una factura a una suma bien identificada", async () => {
    const r = await conciliar([e4, e6], [abono("t1", 400, "DEPOSITO EFECTIVO"), abono("t2", 1000)]);
    expect(r.conciliadas).toEqual({ t2: "e4+e6" });
  });

  it("si cada factura tiene su propio pago, la suma deja de competir", async () => {
    const r = await conciliar([e4, e6, factura("e10", 1000)], [abono("t1", 1000), abono("t2", 400), abono("t3", 600)]);
    expect(r).toMatchObject({ conciliadas: { t1: "e10", t2: "e4", t3: "e6" }, revision: {} });
  });

  it("dos depósitos que solo caben en la misma suma van a revisión", async () => {
    const r = await conciliar([e4, e6], [abono("t1", 1000), abono("t2", 1000)]);
    expect(r).toMatchObject({ conciliadas: {}, revision: { t1: ["e4+e6"], t2: ["e4+e6"] } });
  });

  it("un par y una suma igual de sólidos sobre la misma factura van a revisión", async () => {
    const r = await conciliar([e4, e6], [abono("t1", 400), abono("t2", 1000)]);
    expect(r).toMatchObject({ conciliadas: {}, revision: { t1: ["e4"], t2: ["e4+e6"] } });
  });
});

describe("Búsqueda truncada a 14 candidatas", () => {
  // Potencias de 2: cada suma es única.
  const muchas = (n: number) => Array.from({ length: n }, (_, i) => factura(`e${i}`, 2 ** i));

  it("enumera hasta 14 candidatas y no afirma una suma con 15", async () => {
    expect((await conciliar(muchas(14), [abono("t1", 2 ** 12 + 2 ** 13)])).conciliadas).toEqual({ t1: "e12+e13" });
    expect((await conciliar(muchas(15), [abono("t1", 2 ** 12 + 2 ** 13)])).conciliadas).toEqual({});
  });

  it.each([2, 3, 4])("con 15 candidatas, un par con una suma rival de %i facturas va a revisión", async (n) => {
    const total = muchas(15).slice(-n).reduce((s, e) => s + e.monto, 0);
    const r = await conciliar([...muchas(15), factura("sola", total)], [abono("t1", total)]);
    expect(r).toMatchObject({ conciliadas: {}, revision: { t1: [muchas(15).slice(-n).map((e) => e.id).sort().join("+"), "sola"].sort() }, motivos: ["Hay demasiadas facturas candidatas para asegurar que la opción sea única"] });
  });

  // Escenario de la revisión independiente: A100 + A101 = A102 y relleno de $800, $801…
  const A = [factura("a100", 400, { folio: "A100" }), factura("a101", 600, { folio: "A101" }), factura("a102", 1000, { folio: "A102" })];
  const relleno = (n: number) => Array.from({ length: n }, (_, i) => factura(`r${i}`, 800 + i, { folio: `B${200 + i}` }));

  it.each([14, 15, 16, 30])("con %i candidatas y los tres folios mencionados conserva el empate", async (n) => {
    const r = await conciliar([...A, ...relleno(n - 3)], [abono("t1", 1000, "SPEI RECIBIDO CONSULTORIA HALCON FACT A100 A101 A102")]);
    expect(r).toMatchObject({ conciliadas: {}, revision: { t1: ["a100+a101", "a102"] } });
  });

  it.each([14, 15])("con %i candidatas, el folio de una sola factura sí decide", async (n) => {
    const r = await conciliar([...A, ...relleno(n - 3)], [abono("t1", 1000, "SPEI RECIBIDO CONSULTORIA HALCON FACT A102")]);
    expect(r.conciliadas).toEqual({ t1: "a102" });
  });

  it.each([14, 15])("con %i candidatas, un par no le quita una factura a la suma de otro movimiento", async (n) => {
    const consultados: string[] = [];
    const resolver: Resolver = async (g) => (consultados.push(...g.txns.map((t) => t.id)), []);
    const r = await conciliar([A[0], A[1], ...relleno(n - 2)], [abono("t1", 400), abono("t2", 1000)], resolver);
    expect(r).toMatchObject({ conciliadas: {}, revision: { t1: ["a100"], t2: ["a100+a101"] } });
    expect(consultados).toEqual([]);
  });

  it.each([14, 15])("con %i candidatas, un par ajeno a la suma de otro movimiento se concilia", async (n) => {
    // Con 16 facturas, conciliar r0 y r1 no basta para volver a 14: la suma sigue truncada.
    const extra = n === 15 ? 1 : 0;
    const r = await conciliar([A[0], A[1], ...relleno(n - 2 + extra)], [abono("t1", 800), abono("t2", 1000)]);
    expect(r.conciliadas.t1).toBe("r0");
  });

  it("con 15 candidatas, un par sin ninguna suma rival se concilia", async () => {
    expect((await conciliar([...muchas(15), factura("sola", 5000.5)], [abono("t1", 5000.5)])).conciliadas).toEqual({ t1: "sola" });
  });
});

describe("Identidad de la contraparte", () => {
  const dos = [factura("e4", 400), factura("e6", 600)];
  const conDescripcion = (descripcion: string, events = dos, memoria?: MemoriaAlias, resolver?: Resolver) => conciliar(events, [abono("t1", 1000, descripcion)], resolver, memoria);

  it.each(["SPEI RECIBIDO CONSULTORIA PUMA CPU160420CD2", "SPEI RECIBIDO CONSULTORIA PUMA RFC:CPU-160420-CD2", "SPEI RECIBIDO CONSULTORIA HALCON CPU160420CD2"])(
    "un RFC ajeno impide la suma, el par y el resolutor: %s",
    async (descripcion) => {
      const resolver: Resolver = async () => {
        throw new Error("no debe consultarse");
      };
      expect(await conDescripcion(descripcion, dos, undefined, resolver)).toMatchObject({ conciliadas: {}, revision: {} });
      expect(await conDescripcion(descripcion, [factura("e10", 1000)])).toMatchObject({ conciliadas: {}, revision: {} });
      expect(await conDescripcion(descripcion, [factura("e10", 1000), factura("e11", 1000)], undefined, resolver)).toMatchObject({ conciliadas: {}, revision: {} });
    },
  );

  it.each(["CONSULTORIA PUMA", "CONSULTORIA", "PUMA HALCON", "TRANSPORTES HALCON"])("«%s» no acredita a CONSULTORIA HALCON: decide una persona", async (nombre) => {
    expect(await conDescripcion(`SPEI RECIBIDO ${nombre}`)).toMatchObject({
      conciliadas: {},
      revision: { t1: ["e4+e6"] },
      motivos: ["El nombre en la descripción no basta para confirmar la suma"],
    });
  });

  it.each([
    ["CONSULTORIA HALCON SA DE CV", "CONSULT HALCON"],
    ["CONSULTORIA HALCON SA DE CV", "HALCON PAGO FACTURAS"],
    ["SERVICIOS INTEGRALES DEL BAJIO SC", "SERV INTEGRALES BAJIO"],
    ["TECNOLOGIAS AZTECA SAPI DE CV", "TECNO AZTECA CONCEPTO LICENCIAS NOV"],
    ["COMERCIALIZADORA DEL NORTE SA DE CV", "COMERC NORTE REF 0011873"],
  ])("conserva la abreviatura legítima de %s: «%s»", async (contraparteNombre, banco) => {
    const events = dos.map((e) => ({ ...e, contraparteNombre }));
    expect((await conDescripcion(`SPEI RECIBIDO ${banco}`, events)).conciliadas).toEqual({ t1: "e4+e6" });
  });

  it("un alias confirmado admite el RFC de quien paga, salvo que sea de otra contraparte", async () => {
    const memoria: MemoriaAlias = { version: 1, alias: [{ tokens: ["GOMEZ", "LAURA"], rfc: HALCON.contraparteRfc, nombre: HALCON.contraparteNombre, ejemplo: "", periodo: "2026-10", fecha: "2026-10-31" }] };
    expect((await conDescripcion("SPEI RECIBIDO LAURA GOMEZ GOLA800101AB1", dos, memoria)).conciliadas).toEqual({ t1: "e4+e6" });
    const conPuma = [...dos, factura("p1", 50, { ...PUMA })];
    expect((await conDescripcion(`SPEI RECIBIDO LAURA GOMEZ ${PUMA.contraparteRfc}`, conPuma, memoria)).conciliadas).toEqual({});
  });

  it("el RFC del contribuyente y una clave de rastreo no contradicen a la contraparte", async () => {
    const events = dos.map((e) => ({ ...e, contribuyenteRfc: USER_RFC }));
    expect((await conDescripcion(`SPEI RECIBIDO CONSULTORIA HALCON ${USER_RFC}`, events)).conciliadas).toEqual({ t1: "e4+e6" });
    expect((await conDescripcion("SPEI RECIBIDO CONSULTORIA HALCON REF HSBC123456789")).conciliadas).toEqual({ t1: "e4+e6" });
    const [archivo] = buildSampleDataset().cfdiFiles;
    expect(buildPaymentEvents([parseCfdi(archivo.content, archivo.name)], USER_RFC)[0].contribuyenteRfc).toBe(USER_RFC);
  });
});

describe("003-A: identidad antes de conciliar pares y sumas", () => {
  const FECHA = "2026-11-10";
  const SOLAR = { rfc: "GSO200115MN3", nombre: "GRUPO SOLAR SA DE CV" };
  const PENINSULAR = { rfc: "PEN200115MN3", nombre: "GRUPO SOLAR PENINSULAR SA DE CV" };
  type Cliente = { rfc: string; nombre: string };
  type Folio = [folio: string, cliente: Cliente, total: number, formaPago?: string];

  /** Intenta confirmar con confianza 1 cada par que recibe. */
  const temerario: Resolver = async (g) => g.pairs.map((p) => ({ txnId: p.txnId, eventId: p.eventId, confidence: 1, razon: "seguro" }));

  function mes(facturas: Folio[], descripcion: string) {
    return assembleDataset({
      invoices: facturas.map(([folio, contraparte, total, formaPago = "03"]) => ({ key: folio, folio, fecha: FECHA, direccion: "ingreso", contraparte, concepto: "Servicio", total, metodoPago: "PUE", formaPago })),
      pagos: [],
      txns: [{ key: "T1", fecha: FECHA, descripcion, tipo: "abono", monto: 1000 }],
      truth: { matches: {}, findings: [] },
      saldoInicial: 0,
      bankName: "identidad",
    });
  }

  /** Mismo resultado con las facturas invertidas y con el resolutor temerario; lo devuelve por folio. */
  async function correrMes(facturas: Folio[], descripcion: string, memoria?: MemoriaAlias) {
    const variantes = [];
    for (const orden of [facturas, [...facturas].reverse()])
      for (const resolver of [undefined, temerario]) {
        const ds = mes(orden, descripcion);
        const result = await runPipeline(ds.cfdiFiles, { ...ds.bankCsv, kind: "csv" }, { rfc: USER_RFC, resolver, memoria });
        const { stats } = await reconcile(result.events, result.txns, resolver, memoria, buildContrapartes(result.cfdis, USER_RFC));
        const folios = (ids: string[]) => ids.map((id) => result.events.find((e) => e.id === id)!.folio!).sort().join("+");
        expect(stats.resueltosIa).toBe(0);
        expect(stats.aRevision).toBe(result.review.length);
        expect(result.resumen).toMatchObject({ conciliados: result.matches.length, porRevisar: result.review.length });
        variantes.push({
          result,
          resumen: {
            conciliadas: result.matches.map((m) => folios(m.eventIds)),
            opciones: result.review.flatMap((r) => r.txnIds.flatMap((id) => r.opcionesPorTxn![id].map(folios))).sort(),
            motivos: result.review.map((r) => r.motivo),
            alertas: result.findings.map((f) => f.code).sort(),
          },
        });
      }
    for (const v of variantes) expect(v.resumen).toEqual(variantes[0].resumen);
    return { ...variantes[0].resumen, result: variantes[0].result };
  }

  const OTRA = "La descripción nombra a otra contraparte; confirma a quién corresponde el pago";
  const NO_COINCIDE = "El nombre en la descripción no coincide con el de la factura; confirma quién hizo el pago";
  const SOLO_MONTO = "Solo coinciden el monto y la fecha; confirma quién hizo el pago";

  it.each<{ caso: string; facturas: Folio[]; opcion: string }>([
    { caso: "suma", facturas: [["A100", SOLAR, 400], ["A101", SOLAR, 600], ["A102", PENINSULAR, 1750]], opcion: "A100+A101" },
    { caso: "par", facturas: [["A100", SOLAR, 1000], ["A102", PENINSULAR, 1750]], opcion: "A100" },
  ])("A1: GRUPO SOLAR no recibe en $caso el pago de GRUPO SOLAR PENINSULAR", async ({ facturas, opcion }) => {
    for (const banco of ["GRUPO SOLAR PENINSULAR", "GRUPO SOLAR PENINSULAR SA DE CV", "GRUPO SOLAR PENIN"])
      expect(await correrMes(facturas, `SPEI RECIBIDO ${banco}`)).toMatchObject({ conciliadas: [], opciones: [opcion], motivos: [OTRA], alertas: ["CFDI_SIN_PAGO"] });
  });

  it("A1: tampoco una factura ajena cuando el nombre corto es el del banco", async () => {
    const r = await correrMes([["A100", SOLAR, 1750], ["A102", PENINSULAR, 1000]], "SPEI RECIBIDO GRUPO SOLAR");
    expect(r).toMatchObject({ conciliadas: [], opciones: ["A102"], motivos: [OTRA] });
  });

  it("A2: con importes compatibles solo PENINSULAR recibe la asignación", async () => {
    const suma = await correrMes([["A100", SOLAR, 400], ["A101", SOLAR, 600], ["A102", PENINSULAR, 1000]], "SPEI RECIBIDO GRUPO SOLAR PENINSULAR");
    const par = await correrMes([["A100", SOLAR, 1000], ["A102", PENINSULAR, 1000]], "SPEI RECIBIDO GRUPO SOLAR PENINSULAR");
    expect(suma.conciliadas).toEqual(["A102"]);
    expect(par.conciliadas).toEqual(["A102"]);
  });

  it("A2: el RFC explícito confirma al cliente corto", async () => {
    const descripcion = `SPEI RECIBIDO GRUPO SOLAR ${SOLAR.rfc}`;
    expect((await correrMes([["A100", SOLAR, 1000], ["A102", PENINSULAR, 1750]], descripcion)).conciliadas).toEqual(["A100"]);
    expect((await correrMes([["A100", SOLAR, 400], ["A101", SOLAR, 600], ["A102", PENINSULAR, 1750]], descripcion)).conciliadas).toEqual(["A100+A101"]);
  });

  it.each(["GRUPO SOLAR", "GRUPO SOLAR PAGO FACTURAS", "GRUPO SOLAR CONCEPTO OBRA PENINSULAR", "GRUPO SOLAR PENINSULAR FACT A100"])("A2: «%s» sigue acreditando al cliente corto", async (banco) => {
    expect((await correrMes([["A100", SOLAR, 1000], ["A102", PENINSULAR, 1750]], `SPEI RECIBIDO ${banco}`)).conciliadas).toEqual(["A100"]);
  });

  it.each(["REF 006789", "REF 9910099", "TRANSF 006789", ""])("A3: «%s» no dice quién pagó: decide una persona", async (texto) => {
    const { result, ...r } = await correrMes([["A100", SOLAR, 1000]], `SPEI RECIBIDO ${texto}`.trim());
    expect(r).toEqual({ conciliadas: [], opciones: ["A100"], motivos: [SOLO_MONTO], alertas: [] });
    const [item] = result.review;
    expect(item.eventIds).toHaveLength(1);
    expect(result.trace.map((t) => t.detail).join(" ")).toContain("0 grupo(s) empatado(s) → 0 resuelto(s) por IA, 1 a revisión humana");

    // "Ninguna" es válida: no aprende nada y devuelve las alertas a su lugar.
    const ninguna = [{ txnId: item.txnIds[0], eventIds: [] }];
    expect(validarRevision(result, item.id, ninguna)).toBeNull();
    const rechazada = aplicarRevision(result, item.id, ninguna, MEMORIA_VACIA, FECHA);
    expect(rechazada.memoria).toEqual(MEMORIA_VACIA);
    expect(rechazada.result.review).toEqual([]);
    expect(rechazada.result.findings.map((f) => f.code).sort()).toEqual(["CFDI_SIN_PAGO", "INGRESO_SIN_CFDI"]);
    // Y la persona puede confirmar la factura.
    expect(aplicarRevision(result, item.id, [{ txnId: item.txnIds[0], eventIds: item.eventIds }], MEMORIA_VACIA, FECHA).result.matches).toHaveLength(1);
  });

  it.each(["FACT A100", "FACT 100", "FACTA100", "FAC-A100"])("A3: el folio explícito «%s» conserva la asignación", async (texto) => {
    expect((await correrMes([["A100", SOLAR, 1000]], `SPEI RECIBIDO ${texto}`)).conciliadas).toEqual(["A100"]);
  });

  it("A3: la serie separada del folio también cuenta, y el año de un folio compuesto no", async () => {
    const con = (folio: string, serie?: string) => [factura("e1", 1000, { folio, serie })];
    expect((await conciliar(con("100", "A"), [abono("t1", 1000, "SPEI RECIBIDO FACT A100")])).conciliadas).toEqual({ t1: "e1" });
    expect((await conciliar(con("100", "A"), [abono("t1", 1000, "SPEI RECIBIDO FACT B100")])).conciliadas).toEqual({});
    expect((await conciliar(con("2026-0015"), [abono("t1", 1000, "SPEI RECIBIDO NOV 2026")])).conciliadas).toEqual({});
    expect((await conciliar(con("2026-0015"), [abono("t1", 1000, "SPEI RECIBIDO FACT 2026-0015")])).conciliadas).toEqual({ t1: "e1" });
  });

  it("A3: las palabras del banco no son una pista del nombre", async () => {
    const e = (contraparteNombre: string) => [factura("e1", 1000, { contraparteNombre })];
    expect((await conciliar(e("PAGOS DIGITALES SA DE CV"), [abono("t1", 1000, "DEP PAGOS 7765432")], temerario)).conciliadas).toEqual({});
    expect((await conciliar(e("TRANSPORTES OLMECA SA DE CV"), [abono("t1", 1000, "ABONO TRANSF 7765432")], temerario)).conciliadas).toEqual({});
  });

  it("A3: dos abonos anónimos no se reparten una factura por la confianza del modelo", async () => {
    const r = await conciliar([factura("e1", 1000)], [abono("t1", 1000, "SPEI RECIBIDO REF 006789"), abono("t2", 1000, "SPEI RECIBIDO REF 006790")], temerario);
    expect(r).toMatchObject({ conciliadas: {}, revision: { t1: ["e1"], t2: ["e1"] } });
  });

  it("A3: un alias confirmado es respaldo suficiente, también con RFC genérico", async () => {
    for (const rfc of [SOLAR.rfc, "XEXX010101000"]) {
      const memoria: MemoriaAlias = { version: 1, alias: [{ tokens: ["GOMEZ", "LAURA"], rfc, nombre: "CLIENTE", ejemplo: "", periodo: "2026-10", fecha: "2026-10-31" }] };
      const r = await conciliar([factura("e1", 1000, { contraparteRfc: rfc, contraparteNombre: SOLAR.nombre })], [abono("t1", 1000, "SPEI RECIBIDO LAURA GOMEZ")], undefined, memoria);
      expect(r.conciliadas).toEqual({ t1: "e1" });
    }
  });

  it("A3: un abono identificado conserva su factura frente a uno anónimo", async () => {
    const r = await conciliar([factura("e1", 1000)], [abono("t1", 1000, "SPEI RECIBIDO REF 006789"), abono("t2", 1000)]);
    expect(r).toMatchObject({ conciliadas: { t2: "e1" }, revision: {} });
  });

  it("A4: un RFC ajeno deja el abono sin candidato y con alerta; el del contribuyente no estorba", async () => {
    const ajeno = await correrMes([["A100", SOLAR, 1000]], "SPEI RECIBIDO GRUPO SOLAR CPU160420CD2");
    expect(ajeno).toMatchObject({ conciliadas: [], opciones: [], alertas: ["CFDI_SIN_PAGO", "INGRESO_SIN_CFDI"] });
    expect((await correrMes([["A100", SOLAR, 1000]], `SPEI RECIBIDO GRUPO SOLAR ${USER_RFC}`)).conciliadas).toEqual(["A100"]);
  });

  describe("complemento R1: giro compartido con una empresa desconocida", () => {
    const CLIENTE = { rfc: HALCON.contraparteRfc, nombre: HALCON.contraparteNombre };
    const par: Folio[] = [["A100", CLIENTE, 1000]];

    it.each(["CONSULTORIA PUMA", "PUMA CONSULTORIA", "CONSULT PUMA REF 0011873", "CONSULTORIA Y ASESORIA PUMA", "CONSULTORIA PU", "TRANSPORTES HALCON"])("«%s» no confirma una factura de CONSULTORIA HALCON", async (banco) => {
      expect(await correrMes(par, `SPEI RECIBIDO ${banco}`)).toMatchObject({ conciliadas: [], opciones: ["A100"], motivos: [NO_COINCIDE], alertas: [] });
    });

    it.each(["CONSULTORIA HALCON", "CONSULT HALCON", "CONSULTORIA HAL", "HALCON", "HALCON LICENCIAS", "CONSULTORIA", "CONSULTORIA PAGO FACTURAS", "CONSULTORIA REF 0011873", "CONSULTORIA CONCEPTO LICENCIAS NOV", "CONSULTORIA HONORARIOS", "CONSULTORIA PUMA FACT A100"])(
      "«%s» no contradice a CONSULTORIA HALCON",
      async (banco) => {
        expect((await correrMes(par, `SPEI RECIBIDO ${banco}`)).conciliadas).toEqual(["A100"]);
      },
    );

    it.each([
      ["SERVICIOS INTEGRALES DEL BAJIO SC", "SPEI RECIBIDO SERV INTEGRALES BAJIO"],
      ["TECNOLOGIAS AZTECA SAPI DE CV", "SPEI RECIBIDO TECNO AZTECA CONCEPTO SOPORTE OCT"],
      ["COMERCIALIZADORA DEL NORTE SA DE CV", "ABONO TRANSF COMERC NORTE"],
      ["DISTRIBUIDORA DEL PACIFICO SA DE CV", "SPEI RECIBIDO DISTRIBUIDORA DEL"],
    ])("conserva %s en «%s»", async (nombre, descripcion) => {
      expect((await correrMes([["A100", { ...CLIENTE, nombre }, 1000]], descripcion)).conciliadas).toEqual(["A100"]);
    });

    it("separa las palabras que la terminal de tarjeta pega", async () => {
      const cargo = (descripcion: string) => [abono("t1", 1000, `COMPRA TDC ${descripcion}`, { tipo: "cargo" })];
      const gasto = (contraparteNombre: string) => [factura("e1", 1000, { direccion: "egreso", contraparteNombre })];
      for (const [nombre, banco] of [["SERVICIOS DIGITALES LAGUNA SA DE CV", "SERVICLAGUN*MX"], ["SERVICIOS DIGITALES INDIGO SA DE CV", "SERVICINDIGO*MX"], ["CLOUD SERVICIOS DIGITALES SA DE CV", "CLOUDSERV*MX"], ["PUBLICIDAD JADE SC", "PUBLICJADE"], ["CONSULTORIA HALCON SC", "CONSULTORES HALCON"]])
        expect((await conciliar(gasto(nombre), cargo(banco), temerario)).conciliadas, banco).toEqual({ t1: "e1" });
      expect(await conciliar(gasto("SERVICIOS DIGITALES LAGUNA SA DE CV"), cargo("SERVICPUMA*MX"), temerario)).toMatchObject({ conciliadas: {}, revision: { t1: ["e1"] }, motivos: [NO_COINCIDE] });
    });

    it("el resolutor no elige entre dos facturas cuyo nombre contradice la descripción", async () => {
      const r = await conciliar([factura("e1", 1000), factura("e2", 1000)], [abono("t1", 1000, "SPEI RECIBIDO CONSULTORIA PUMA")], temerario);
      expect(r).toMatchObject({ conciliadas: {}, revision: { t1: ["e1", "e2"] } });
    });
  });

  describe("complemento R2: referencias y folios", () => {
    it.each(["REF 100", "REFERENCIA 100", "100", "SUCURSAL 100", "PAGO FACTURAS REF 100"])("«%s» no acredita el folio A100", async (texto) => {
      expect(await correrMes([["A100", SOLAR, 1000]], `SPEI RECIBIDO ${texto}`)).toMatchObject({ conciliadas: [], opciones: ["A100"], motivos: [SOLO_MONTO] });
    });

    it("«FACT A999 REF 100» tampoco, y además cita otro folio", async () => {
      expect(await correrMes([["A100", SOLAR, 1000]], "SPEI RECIBIDO FACT A999 REF 100")).toMatchObject({ conciliadas: [], opciones: ["A100"], motivos: [expect.stringContaining("cita un folio que no es")] });
    });

    it.each(["FACT 100", "FACT A100", "FACTA100", "FACT100", "FAC-A100", "FAC 100", "FOLIO 100", "FACTURA NO 100", "FACTURAS 099 Y 100", "A100"])("«%s» sí lo acredita", async (texto) => {
      expect((await correrMes([["A100", SOLAR, 1000]], `SPEI RECIBIDO ${texto}`)).conciliadas).toEqual(["A100"]);
    });

    it.each(["REF 100", "REFERENCIA 100"])("«%s» no anula la contradicción de identidad", async (texto) => {
      const descripcion = `SPEI RECIBIDO GRUPO SOLAR PENINSULAR ${texto}`;
      expect(await correrMes([["A100", SOLAR, 1000], ["A102", PENINSULAR, 1750]], descripcion)).toMatchObject({ conciliadas: [], opciones: ["A100"], motivos: [OTRA] });
      expect(await correrMes([["A100", SOLAR, 400], ["A101", SOLAR, 600], ["A102", PENINSULAR, 1750]], descripcion)).toMatchObject({ conciliadas: [], opciones: ["A100+A101"], motivos: [OTRA] });
    });

    it("un folio que es solo un número tampoco se acredita con una referencia", async () => {
      expect((await correrMes([["100", SOLAR, 1000]], "SPEI RECIBIDO REF 100")).conciliadas).toEqual([]);
      expect((await correrMes([["100", SOLAR, 1000]], "SPEI RECIBIDO FACT 100")).conciliadas).toEqual(["100"]);
    });

    it("la referencia no desempata entre un par y una suma del mismo cliente", async () => {
      const r = await correrMes([["A100", SOLAR, 1000], ["A101", SOLAR, 400], ["A102", SOLAR, 600]], "SPEI RECIBIDO GRUPO SOLAR REF 100");
      expect(r).toMatchObject({ conciliadas: [], opciones: ["A100", "A101+A102"] });
    });
  });

  describe("complemento R3: nombres truncados", () => {
    const LARGA = { rfc: "GSP200115MN3", nombre: "GRUPO SOLAR PENINSULAR DEL SURESTE SA DE CV" };

    it.each(["PEN", "PE", "P", "PEN REF 0011873"])("«GRUPO SOLAR %s» puede ser la otra contraparte", async (corte) => {
      for (const otra of [PENINSULAR, LARGA]) {
        const descripcion = `SPEI RECIBIDO GRUPO SOLAR ${corte}`;
        expect(await correrMes([["A100", SOLAR, 1000], ["A102", otra, 1750]], descripcion)).toMatchObject({ conciliadas: [], opciones: ["A100"], motivos: [OTRA] });
        expect(await correrMes([["A100", SOLAR, 400], ["A101", SOLAR, 600], ["A102", otra, 1750]], descripcion)).toMatchObject({ conciliadas: [], opciones: ["A100+A101"], motivos: [OTRA] });
      }
    });

    it("el prefijo tampoco es evidencia a favor de la otra", async () => {
      expect((await correrMes([["A100", SOLAR, 1750], ["A102", PENINSULAR, 1000]], "SPEI RECIBIDO GRUPO SOLAR PEN")).conciliadas).toEqual([]);
      expect((await correrMes([["A100", SOLAR, 1000], ["A102", PENINSULAR, 1000]], "SPEI RECIBIDO GRUPO SOLAR PEN")).conciliadas).toEqual([]);
    });

    it.each(["GRUPO SOLAR PEN", "GRUPO SOLAR PAGO", "GRUPO SOLAR LIC"])("«%s» sigue acreditando a GRUPO SOLAR si no hay otra compatible", async (banco) => {
      const otra = banco.endsWith("PEN") ? { rfc: PENINSULAR.rfc, nombre: "GRUPO SOLAR OCCIDENTE SA DE CV" } : PENINSULAR;
      expect((await correrMes([["A100", SOLAR, 1000], ["A102", otra, 1750]], `SPEI RECIBIDO ${banco}`)).conciliadas).toEqual(["A100"]);
    });
  });

  describe("complemento R4: contrapartes conocidas solo por CFDI en efectivo", () => {
    it.each<{ caso: string; propias: Folio[]; opcion: string }>([
      { caso: "par", propias: [["A100", SOLAR, 1000]], opcion: "A100" },
      { caso: "suma", propias: [["A100", SOLAR, 400], ["A101", SOLAR, 600]], opcion: "A100+A101" },
    ])("PENINSULAR en efectivo impide confirmar a GRUPO SOLAR ($caso)", async ({ propias, opcion }) => {
      for (const total of [1750, 1000])
        for (const banco of ["GRUPO SOLAR PENINSULAR", "GRUPO SOLAR PEN"]) {
          const { result, ...r } = await correrMes([...propias, ["A102", PENINSULAR, total, "01"]], `SPEI RECIBIDO ${banco}`);
          expect(r).toMatchObject({ conciliadas: [], opciones: [opcion], motivos: [OTRA] });
          // Se conoce su nombre, pero su factura no se espera en el banco.
          expect(result.cfdis.some((c) => c.folio === "A102")).toBe(true);
          expect(result.events.some((e) => e.folio === "A102")).toBe(false);
        }
    });

    it("una factura en efectivo no completa una suma ni es candidata", async () => {
      expect(await correrMes([["A100", SOLAR, 400], ["A101", SOLAR, 600, "01"]], "SPEI RECIBIDO GRUPO SOLAR")).toMatchObject({ conciliadas: [], opciones: [], alertas: ["CFDI_SIN_PAGO", "INGRESO_SIN_CFDI"] });
    });

    it("reconcile funciona igual sin la lista de contrapartes", async () => {
      expect((await conciliar([factura("e1", 1000)], [abono("t1", 1000)])).conciliadas).toEqual({ t1: "e1" });
    });

    it("la lista sale de los CFDI del contribuyente, sin él mismo ni facturas de terceros", async () => {
      const { result } = await correrMes([["A100", SOLAR, 1000], ["A102", PENINSULAR, 1750, "01"]], "SPEI RECIBIDO GRUPO SOLAR");
      const [cfdi] = result.cfdis;
      const tercero = { ...cfdi, emisor: { rfc: "AAA010101AAA", nombre: "UNO" }, receptor: { rfc: "BBB010101AAA", nombre: "DOS" } };
      const propio = { ...cfdi, receptor: cfdi.emisor };
      expect(buildContrapartes([...result.cfdis, tercero, propio], USER_RFC).map((c) => c.rfc).sort()).toEqual([SOLAR.rfc, PENINSULAR.rfc].sort());
    });
  });

  it("los motivos nuevos tienen traducción", () => {
    for (const motivo of [OTRA, SOLO_MONTO, NO_COINCIDE]) expect(translateMotivo(motivo, "en")).not.toBe(motivo);
  });
});

describe("003-B: todas las facturas que participan en una suma", () => {
  const VALIDAS = ["A100", "A101", "A102", "A103"];
  const serieB = (n: number) => Array.from({ length: n }, (_, i) => `B${200 + i}`);

  it.each([
    { candidatas: 14, alertas: serieB(10) },
    { candidatas: 15, alertas: serieB(11) },
    { candidatas: 16, alertas: serieB(12) },
    { candidatas: 30, alertas: serieB(26) },
  ])("A1 y A2: con $candidatas candidatas la revisión tiene las cuatro facturas y ninguna alerta prematura", async ({ candidatas, alertas }) => {
    for (const invertir of [false, true]) {
      const { result, txn, folios, sinPago } = await mesTruncado({ candidatas, invertir });
      expect(result.matches).toEqual([]);
      expect(result.review).toHaveLength(1);
      const [item] = result.review;
      expect(folios(item.eventIds)).toEqual(VALIDAS);
      expect(sinPago()).toEqual(alertas);
      expect(result.findings.some((f) => f.code === "INGRESO_SIN_CFDI")).toBe(false);
      if (candidatas <= 14) {
        expect(item.busquedasTruncadas).toBeUndefined();
        expect(item.opcionesPorTxn![txn("T1")].map(folios).sort()).toEqual([["A100", "A101"], ["A102", "A103"]]);
      } else {
        expect(item.busquedasTruncadas!.map((b) => ({ ...b, eventIds: folios(b.eventIds) }))).toEqual([{ txnId: txn("T1"), contraparte: "GSO200115MN3", eventIds: VALIDAS }]);
        expect(item.opcionesPorTxn![txn("T1")].length).toBeLessThanOrEqual(10);
      }
    }
  });

  it.each([14, 15])("A2: con %i candidatas, dos abonos idénticos conservan ambas alternativas", async (candidatas) => {
    const { result, folios, sinPago } = await mesTruncado({ candidatas, abonos: [{ key: "T1" }, { key: "T2" }] });
    expect(result.matches).toEqual([]);
    expect(result.review.flatMap((r) => r.txnIds)).toHaveLength(2);
    for (const item of result.review) expect(folios(item.eventIds)).toEqual(VALIDAS);
    expect(sinPago()).toEqual(serieB(candidatas - 4));
  });

  it("A2: el resolutor no consume una factura omitida de la muestra", async () => {
    const importes: Record<string, number> = { A100: 400, A101: 600, A102: 300, A103: 700 };
    for (const [folio, monto] of Object.entries(importes)) {
      const consultas: string[] = [];
      const resolver: Resolver = async (g) => (consultas.push(...g.txns.map((t) => t.id)), g.pairs.map((p) => ({ txnId: p.txnId, eventId: p.eventId, confidence: 1, razon: "seguro" })));
      const { result, txn, ids, folios } = await mesTruncado({ candidatas: 15, abonos: [{ key: "T1" }, { key: "T2", monto }], resolver });
      expect(consultas).toEqual([]);
      expect(result.matches).toEqual([]);
      expect(folios(result.review.find((r) => r.txnIds.includes(txn("T1")))!.eventIds)).toEqual(VALIDAS);
      expect(result.review.find((r) => r.txnIds.includes(txn("T2")))!.eventIds.slice().sort()).toEqual(ids(...(folio === "A103" ? ["A100", "A102", "A103"] : [folio])).sort());
    }
  });

  it("un movimiento combina una lista exhaustiva de un cliente y una muestra de otro", async () => {
    const CONSULTORES = "SPEI RECIBIDO CONSULTORIA HALCON CONSULTORIA PUMA";
    const relleno = Array.from({ length: 13 }, (_, i) => factura(`r${i}`, 800 + i));
    const events = [factura("h4", 400), factura("h6", 600), ...relleno, factura("p3", 300, { ...PUMA }), factura("p7", 700, { ...PUMA }), factura("p9", 900, { ...PUMA })];
    const { review } = await reconcile(events, [abono("t1", 1000, CONSULTORES)]);
    expect(review).toHaveLength(1);
    expect([...review[0].eventIds].sort()).toEqual(["h4", "h6", "p3", "p7"]);
    expect(ordenadas(review[0].opcionesPorTxn!.t1)).toEqual(["h4+h6", "p3+p7"]);
    expect(review[0].busquedasTruncadas).toEqual([{ txnId: "t1", contraparte: HALCON.contraparteRfc, eventIds: ["h4", "h6"] }]);
  });

  it("incluye el par autorizado junto a los miembros de sumas omitidas", async () => {
    const relleno = Array.from({ length: 12 }, (_, i) => factura(`r${i}`, 800 + i));
    const { review } = await reconcile([factura("e4", 400), factura("e6", 600), factura("e3", 300), factura("e7", 700), factura("sola", 1005), ...relleno], [abono("t1", 1000)]);
    expect([...review[0].eventIds].sort()).toEqual(["e3", "e4", "e6", "e7", "sola"]);
    expect(review[0].opcionesPorTxn!.t1).toContainEqual(["sola"]);
    // El par se autoriza en las opciones; no forma parte de ninguna suma.
    expect([...review[0].busquedasTruncadas![0].eventIds].sort()).toEqual(["e3", "e4", "e6", "e7"]);
  });

  it("tras una decisión de la IA, la revisión no retiene facturas sin alternativa", async () => {
    // t1 puede pagar e1 o e2; t2, e2 o e3 (por la diferencia de importe). La IA asigna e2 a t2 por el concepto.
    const events = [factura("e1", 1000), factura("e2", 1010, { concepto: "Licencias" }), factura("e3", 1020)];
    const txns = [abono("t1", 1003), abono("t2", 1016, "SPEI RECIBIDO CONSULTORIA HALCON LICENCIAS")];
    const { matches, review } = await reconcile(events, txns, async () => [{ txnId: "t2", eventId: "e2", confidence: 1, razon: "x" }]);
    expect(matches.map((m) => [m.txnId, m.eventIds])).toEqual([["t2", ["e2"]]]);
    for (const item of review) expect([...item.eventIds].sort()).toEqual([...new Set(Object.values(item.opcionesPorTxn!).flat(2))].sort());
  });

  it("A4: con muchas facturas guarda los ids elegibles y una muestra de 10 sumas como máximo", async () => {
    // 40 facturas de $100 con folio citado: hay 91,390 sumas de cuatro.
    const events = Array.from({ length: 40 }, (_, i) => factura(`e${i}`, 100, { folio: `A${100 + i}` }));
    const { review } = await reconcile(events, [abono("t1", 400, `SPEI CONSULTORIA HALCON FACT ${events.slice(0, 14).map((e) => e.folio).join(" ")}`)]);
    expect(review[0].opcionesPorTxn!.t1).toHaveLength(10);
    expect(review[0].busquedasTruncadas![0].eventIds).toHaveLength(40);
    expect(review[0].eventIds).toHaveLength(40);
  });

  it("participantes coincide con la enumeración completa, también con importes repetidos y a un centavo", () => {
    const azar = mulberry32(11);
    const entero = (n: number) => Math.floor(azar() * n);
    for (let caso = 0; caso < 400; caso++) {
      // Importes pequeños para que abunden las repeticiones y las sumas casuales.
      const rango = [6, 40, 300][caso % 3];
      const events = Array.from({ length: 3 + entero(9) }, (_, i) => factura(`e${i}`, (1 + entero(rango)) / 100));
      const objetivo = 2 + entero(rango * 3);
      const esperado = new Set<string>();
      for (let mask = 1; mask < 1 << events.length; mask++) {
        const elegidas = events.filter((_, i) => mask & (1 << i));
        const suma = elegidas.reduce((s, e) => s + Math.round(e.monto * 100), 0);
        if (elegidas.length >= 2 && elegidas.length <= 4 && Math.abs(suma - objetivo) <= 1) elegidas.forEach((e) => esperado.add(e.id));
      }
      expect([...participantes(events, objetivo / 100)].sort(), `caso ${caso}`).toEqual([...esperado].sort());
    }
  });

  it("calcula la participación de un cliente con 300 facturas sin enumerar combinaciones", async () => {
    const events = Array.from({ length: 300 }, (_, i) => factura(`e${i}`, 1000 + ((i * 7919) % 50000) * 1.37));
    const txns = Array.from({ length: 30 }, (_, i) => abono(`t${i}`, 90000 + i * 1234.56));
    const t0 = performance.now();
    await reconcile(events, txns);
    expect(performance.now() - t0).toBeLessThan(10_000);
  }, 30_000);
});

describe("A4: muestra de noviembre y textos", () => {
  it("mantiene once aciertos, una suma y un grupo en revisión", async () => {
    const ds = buildSampleDataset();
    const result = await correr(ds);
    const { conciliacion, enRevision } = evaluate(result, ds);
    expect(conciliacion).toMatchObject({ tp: 11, fp: 0 });
    expect(result.matches.filter((m) => m.method === "suma")).toHaveLength(1);
    expect(enRevision).toBe(1);
    const [item] = result.review;
    for (const id of item.txnIds) expect(ordenadas(item.opcionesPorTxn?.[id])).toEqual([...item.eventIds].sort());
  });

  it("los motivos y razones nuevos tienen traducción", () => {
    for (const motivo of ["Empate entre una factura individual y una suma de facturas", "Otro movimiento también puede pagar estas facturas", "Hay demasiadas facturas candidatas para asegurar que la opción sea única", "El nombre en la descripción no basta para confirmar la suma"])
      expect(translateMotivo(motivo, "en")).not.toBe(motivo);
    expect(translateReason("se descartaron 2 alternativa(s) con evidencia más débil (RFC o alias, monto exacto)", "en")).toBe("2 alternative(s) with weaker evidence discarded (RFC or alias, exact amount)");
  });
});
