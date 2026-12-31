import { describe, expect, it } from "vitest";
import { translateMotivo, translateTraceDetail } from "../../i18n/analysis";
import { contradiccionesDe, contrastarPar, verificarDecisiones } from "../evidencia";
import { runPipeline } from "../pipeline";
import { reconcile, type AmbiguousGroup, type Resolver, type ResolverDecision } from "../reconcile";
import { validarRevision } from "../revision";
import { assembleDataset, buildSampleDataset, USER_RFC } from "../sample";
import { buildStressDataset } from "../stress";
import type { BankTxn, PaymentEvent } from "../types";
import { porFolio } from "./mes-truncado";

const FECHA = "2026-11-16";
const FORO = { rfc: "FOR200115MN3", nombre: "FORO ORIGEN SA DE CV" };
const SOLAR = { rfc: "GSO200115MN3", nombre: "GRUPO SOLAR SA DE CV" };
const PENINSULAR = { rfc: "PEN200115MN3", nombre: "GRUPO SOLAR PENINSULAR SA DE CV" };
const SIN_EVIDENCIA = "Empate entre candidatos; la descripción no trae evidencia que distinga la propuesta de la IA";
const OTRA = "La descripción nombra a otra contraparte; confirma a quién corresponde el pago";

interface Factura {
  folio: string;
  total?: number;
  concepto?: string;
  cliente?: { rfc: string; nombre: string };
  fecha?: string;
}
type Abono = { key: string; descripcion: string; monto?: number; fecha?: string };
interface Opciones {
  resolver?: Resolver;
  invertirFacturas?: boolean;
  invertirAbonos?: boolean;
}

async function mes(facturas: Factura[], abonos: Abono[], { resolver, invertirFacturas, invertirAbonos }: Opciones = {}) {
  const orden = <T,>(xs: T[], invertir?: boolean) => (invertir ? [...xs].reverse() : xs);
  const ds = assembleDataset({
    invoices: orden(facturas, invertirFacturas).map(({ folio, total = 1000, concepto = "Servicio", cliente = SOLAR, fecha = FECHA }) => ({ key: folio, folio, fecha, direccion: "ingreso", contraparte: cliente, concepto, total, metodoPago: "PUE", formaPago: "03" })),
    pagos: [],
    txns: orden(abonos, invertirAbonos).map(({ key, descripcion, monto = 1000, fecha = FECHA }) => ({ key, fecha, descripcion, tipo: "abono", monto })),
    truth: { matches: {}, findings: [] },
    saldoInicial: 0,
    bankName: "evidencia",
  });
  const result = await runPipeline(ds.cfdiFiles, { ...ds.bankCsv, kind: "csv" }, { rfc: USER_RFC, resolver });
  const { stats } = await reconcile(result.events, result.txns, resolver);
  return { result, stats, t: ds.txnIdByKey, ...porFolio(result) };
}

const ORDENES = [false, true].flatMap((invertirFacturas) => [false, true].map((invertirAbonos) => ({ invertirFacturas, invertirAbonos })));

/** Reparte las facturas entre los movimientos con el desplazamiento dado y confianza 1. */
const permuta = (desplazamiento: number, invertir = false, razon = "seguro"): Resolver => async (g) => {
  const eventos = g.events.map((e) => e.id).sort();
  const decisiones = g.txns.map((t) => t.id).sort().slice(0, eventos.length).map((txnId, i) => ({ txnId, eventId: eventos[(i + desplazamiento) % eventos.length], confidence: 1, razon }));
  return invertir ? decisiones.reverse() : decisiones;
};

// Grupos armados a mano para el verificador.
const evento = (id: string, o: Partial<PaymentEvent> = {}): PaymentEvent => ({
  id, kind: "PUE", direccion: "ingreso", monto: 1000, fecha: FECHA, contraparteRfc: SOLAR.rfc, contraparteNombre: SOLAR.nombre, cfdiUuids: [id], sourceUuid: id, concepto: "", ...o,
});
const abono = (id: string, descripcion: string): BankTxn => ({ id, fecha: FECHA, descripcion, tipo: "abono", monto: 1000 });
const grupo = (txns: BankTxn[], events: PaymentEvent[], permitido: (t: string, e: string) => boolean = () => true): AmbiguousGroup => ({
  txns,
  events,
  pairs: txns.flatMap((t) => events.filter((e) => permitido(t.id, e.id)).map((e) => ({ txnId: t.id, eventId: e.id, score: 1, diferencia: 0, razones: [] }))),
});
const decision = (txnId: string, eventId: string, confidence = 1): ResolverDecision => ({ txnId, eventId, confidence, razon: "seguro" });
const pares = (ds: { txnId: string; eventId: string }[]) => ds.map((d) => `${d.txnId}>${d.eventId}`).sort();

describe("A1: empate de Foro Origen", () => {
  const facturas = ["V-705", "V-706"].map((folio): Factura => ({ folio, total: 8537.6, concepto: "Operación de pantalla", cliente: FORO }));
  const abonos = ["T1", "T2"].map((key): Abono => ({ key, monto: 8537.6, descripcion: "SPEI RECIBIDO FORO ORIGEN OPERACIÓN DE PANTALLA" }));

  it("ninguna permutación con confianza 1 se acepta, tampoco con una razón que inventa folios", async () => {
    for (const orden of ORDENES)
      for (const desplazamiento of [0, 1])
        for (const invertir of [false, true])
          for (const razon of ["seguro", "La descripción cita V-705 y V-706"]) {
            const { result, stats, t, ids } = await mes(facturas, abonos, { ...orden, resolver: permuta(desplazamiento, invertir, razon) });
            expect(result.matches).toEqual([]);
            expect(stats).toMatchObject({ resueltosIa: 0, rechazadasIa: 2, aRevision: 1, grupos: 1 });
            expect(result.review).toHaveLength(1);
            const [item] = result.review;
            expect([...item.txnIds].sort()).toEqual([t.T1, t.T2].sort());
            expect([...item.eventIds].sort()).toEqual(ids("V-705", "V-706").sort());
            expect(item.motivo).toBe(SIN_EVIDENCIA);
            expect(item.sugerencias).toHaveLength(2);
            expect(item.sugerencias!.every((s) => s.sinEvidencia)).toBe(true);
            expect(result.findings).toEqual([]);
          }
  });
});

describe("A2: muestra de noviembre", () => {
  const ds = buildSampleDataset();
  const correr = async (invertir: boolean, confidence = 0.9) => {
    const resolver: Resolver = async (g) => {
      const id = (folio: string) => g.events.find((e) => e.folio === folio)!.id;
      const [a, b] = invertir ? ["A105", "A106"] : ["A106", "A105"];
      return [{ txnId: ds.txnIdByKey.T09, eventId: id(a), confidence, razon: "LICENCIAS NOV" }, { txnId: ds.txnIdByKey.T10, eventId: id(b), confidence, razon: "SOPORTE OCT" }];
    };
    const result = await runPipeline(ds.cfdiFiles, { ...ds.bankCsv, kind: "csv" }, { resolver });
    return { result, ...porFolio(result) };
  };

  it("acepta la asignación que respalda el concepto y rechaza la invertida", async () => {
    // Los dos límites válidos de confianza y el del criterio.
    for (const confianza of [0.75, 0.9, 1]) {
      const { result, ids } = await correr(false, confianza);
      const ia = result.matches.filter((m) => m.method === "llm");
      expect(Object.fromEntries(ia.map((m) => [m.txnId, m.eventIds]))).toEqual({ [ds.txnIdByKey.T09]: ids("A106"), [ds.txnIdByKey.T10]: ids("A105") });
      expect(result.review).toEqual([]);
    }
    const { result, ids } = await correr(true);
    expect(result.matches.filter((m) => m.method === "llm")).toEqual([]);
    expect(result.review).toHaveLength(1);
    expect(result.review[0].motivo).toBe(SIN_EVIDENCIA);
    expect([...result.review[0].eventIds].sort()).toEqual(ids("A105", "A106").sort());
  });

  it("la traza y el motivo distinguen aceptadas de rechazadas en ambos idiomas", async () => {
    const detalle = async (invertir: boolean) => (await correr(invertir)).result.trace.find((x) => x.agent === "Resolutor IA")!.detail;
    expect(await detalle(false)).toBe("2 decisión(es) aceptada(s) con confianza ≥ 75 % y evidencia en los datos, 0 rechazada(s)");
    expect(await detalle(true)).toBe("0 decisión(es) aceptada(s) con confianza ≥ 75 % y evidencia en los datos, 2 rechazada(s)");
    expect(translateTraceDetail(await detalle(true), "en")).toBe("0 decision(s) accepted with confidence ≥ 75% and evidence in the data, 2 rejected");
    expect(translateMotivo(SIN_EVIDENCIA, "en")).toBe("Tie between candidates; the description has no evidence that sets the AI's proposal apart");
    expect(translateMotivo(SIN_EVIDENCIA, "es")).toBe(SIN_EVIDENCIA);
  });
});

describe("A3: validación de las propuestas", () => {
  const events = [evento("lic", { concepto: "Licencias" }), evento("sop", { concepto: "Soporte" })];
  const g = grupo([abono("t1", "SPEI RECIBIDO LICENCIAS"), abono("t2", "SPEI RECIBIDO SOPORTE")], events);

  it("descarta IDs ajenos y confianza insuficiente, no finita o fuera de rango, y conserva la propuesta válida", () => {
    const malas = [decision("zz", "lic"), decision("t1", "zz"), ...[0.7499, 1.0001, 1.7, -1, NaN, Infinity, -Infinity].map((c) => decision("t1", "lic", c))];
    const { aceptadas, rechazadas } = verificarDecisiones(g, [...malas, decision("t2", "sop")]);
    expect(pares(aceptadas)).toEqual(["t2>sop"]);
    expect(rechazadas.map((r) => r.motivo).sort()).toEqual([...Array(7).fill("confianza"), "par-ajeno", "par-ajeno"]);
    for (const c of [0.75, 1]) expect(pares(verificarDecisiones(g, [decision("t1", "lic", c)]).aceptadas)).toEqual(["t1>lic"]);
  });

  it("respeta lo que ya está asignado y lo que solo puede confirmar una persona", () => {
    const ocupado = verificarDecisiones(g, [decision("t1", "lic"), decision("t2", "sop")], { disponible: (d) => d.eventId !== "lic" });
    expect(pares(ocupado.aceptadas)).toEqual(["t2>sop"]);
    expect(ocupado.rechazadas).toMatchObject([{ motivo: "no-disponible" }]);
    expect(verificarDecisiones(g, [decision("t1", "lic")], { objetado: () => true }).rechazadas).toMatchObject([{ motivo: "objetado" }]);
  });

  it("de dos propuestas incompatibles queda la respaldada, sin importar la confianza ni el orden", () => {
    const propuestas = [decision("t1", "sop", 1), decision("t1", "lic", 0.8), decision("t2", "lic", 1)];
    for (const orden of [propuestas, [...propuestas].reverse()]) {
      const { aceptadas, rechazadas } = verificarDecisiones(g, orden);
      expect(pares(aceptadas)).toEqual(["t1>lic"]);
      expect(rechazadas.map((r) => r.motivo)).toEqual(["sin-evidencia", "sin-evidencia"]);
    }
  });

  it("no acepta por descarte ni cuenta dos veces la misma propuesta", () => {
    const conAnonimo = grupo([abono("t1", "SPEI RECIBIDO LICENCIAS"), abono("t2", "SPEI RECIBIDO")], events);
    const { aceptadas, rechazadas } = verificarDecisiones(conAnonimo, [decision("t1", "lic"), decision("t1", "lic", 0.9), decision("t2", "sop")]);
    expect(pares(aceptadas)).toEqual(["t1>lic"]);
    expect(rechazadas.map((r) => [r.decision.txnId, r.motivo]).sort()).toEqual([["t1", "no-disponible"], ["t2", "sin-evidencia"]]);
  });

  it("en el motor, un grupo sin evidencia no afecta a otro respaldado y una confianza inválida no llega a la cola", async () => {
    const otros = [evento("x1", { monto: 500 }), evento("x2", { monto: 500 })];
    const txns = [...g.txns, { ...abono("t3", "SPEI RECIBIDO GRUPO SOLAR"), monto: 500 }];
    const resolver: Resolver = async (gr) =>
      gr.txns.some((t) => t.id === "t3") ? [decision("t3", "x1"), decision("t3", "x2", NaN), decision("t3", "x2", 1.7)] : [decision("t1", "lic"), decision("t2", "sop")];
    const r = await reconcile([...events, ...otros], txns, resolver);
    expect(pares(r.matches.map((m) => ({ txnId: m.txnId, eventId: m.eventIds[0] })))).toEqual(["t1>lic", "t2>sop"]);
    expect(r.stats).toMatchObject({ resueltosIa: 2, rechazadasIa: 3, aRevision: 1 });
    expect(r.review[0]).toMatchObject({ txnIds: ["t3"], motivo: SIN_EVIDENCIA });
    expect(r.review[0].sugerencias).toEqual([{ txnId: "t3", eventId: "x1", confianza: 1, razon: "seguro", sinEvidencia: true }]);
  });

  it("conserva el motivo cuando la confianza no alcanza o el proveedor falla", async () => {
    const motivo = async (resolver: Resolver) => (await reconcile(events, g.txns, resolver)).review[0].motivo;
    expect(await motivo(async () => [decision("t1", "lic", 0.5)])).toBe("Empate entre candidatos; la IA no alcanzó la confianza mínima");
    expect(await motivo(async () => { throw new Error("timeout"); })).toBe("Empate entre candidatos; el resolutor IA falló (timeout)");
  });
});

describe("A4: empates anónimos", () => {
  const anonimo = (n: number) => Array.from({ length: n }, (_, i): Abono => ({ key: `T${i + 1}`, descripcion: `SPEI RECIBIDO REF 00678${9 - i}` }));

  it.each([1, 2, 3])("%i abono(s) sin nombre y dos facturas del mismo cliente: decide una persona", async (n) => {
    for (const orden of ORDENES)
      for (const desplazamiento of [0, 1])
        for (const invertir of [false, true]) {
          const { result, stats, ids } = await mes([{ folio: "A101" }, { folio: "A102" }], anonimo(n), { ...orden, resolver: permuta(desplazamiento, invertir) });
          expect(result.matches).toEqual([]);
          expect(stats.resueltosIa).toBe(0);
          expect(stats.rechazadasIa).toBe(Math.min(n, 2));
          expect(result.review).toHaveLength(1);
          const [item] = result.review;
          expect(item.motivo).toBe(SIN_EVIDENCIA);
          expect(item.txnIds).toHaveLength(n);
          for (const txnId of item.txnIds) {
            expect(item.opcionesPorTxn![txnId].flat().sort()).toEqual(ids("A101", "A102").sort());
            for (const eventId of ids("A101", "A102"))
              expect(validarRevision(result, item.id, item.txnIds.map((id) => ({ txnId: id, eventIds: id === txnId ? [eventId] : [] })))).toBeNull();
          }
        }
  });
});

describe("A5: referencias alfanuméricas ambiguas", () => {
  const temerario: Resolver = async (g) => g.pairs.map((p) => decision(p.txnId, p.eventId));
  const con = async (facturas: Factura[], texto: string, resolver?: Resolver) => {
    const variantes = [];
    for (const invertirFacturas of [false, true]) {
      const { result, folios } = await mes(facturas, [{ key: "T1", descripcion: `SPEI RECIBIDO ${texto}` }], { invertirFacturas, resolver });
      variantes.push({
        conciliadas: result.matches.map((m) => folios(m.eventIds).join("+")),
        opciones: result.review.flatMap((r) => Object.values(r.opcionesPorTxn!).flat().map((o) => folios(o).join("+"))).sort(),
        motivos: result.review.map((r) => r.motivo),
      });
    }
    expect(variantes[1]).toEqual(variantes[0]);
    return variantes[0];
  };
  const PAR: Factura[] = [{ folio: "A100" }, { folio: "A102", total: 1750, cliente: PENINSULAR }];

  it.each(["REF A100", "REFERENCIA A100", "A100", "REF A-100"])("«GRUPO SOLAR PENINSULAR %s» no confirma la factura de GRUPO SOLAR", async (cita) => {
    for (const resolver of [undefined, temerario]) {
      expect(await con(PAR, `GRUPO SOLAR PENINSULAR ${cita}`, resolver)).toEqual({ conciliadas: [], opciones: ["A100"], motivos: [OTRA] });
      const suma: Factura[] = [{ folio: "A100", total: 400 }, { folio: "A101", total: 600 }, PAR[1]];
      expect(await con(suma, `GRUPO SOLAR PENINSULAR ${cita} A101`, resolver)).toEqual({ conciliadas: [], opciones: ["A100+A101"], motivos: [OTRA] });
    }
  });

  it("tampoco anula un nombre que no coincide, aunque sea de alguien desconocido", async () => {
    const halcon = { rfc: "CHA150310AB1", nombre: "CONSULTORIA HALCON SA DE CV" };
    expect((await con([{ folio: "A100", cliente: halcon }], "CONSULTORIA PUMA REF A100", temerario)).conciliadas).toEqual([]);
    expect((await con([{ folio: "A100", cliente: halcon }], "CONSULTORIA PUMA FACT A100")).conciliadas).toEqual(["A100"]);
  });

  it.each(["GRUPO SOLAR PENINSULAR FACT A100", "GRUPO SOLAR PENINSULAR FACTA100", "GRUPO SOLAR PENINSULAR FOLIO A100", "GRUPO SOLAR PENINSULAR FACTURA NO A100", "GRUPO SOLAR REF A100", "REF A100", "A100"])(
    "«%s» conserva la asignación",
    async (texto) => {
      expect((await con(PAR, texto)).conciliadas).toEqual(["A100"]);
    },
  );

  it("si el nombre apunta a una factura y la referencia a otra del mismo importe, nadie decide solo", async () => {
    const facturas: Factura[] = [{ folio: "A100" }, { folio: "A102", cliente: PENINSULAR }];
    for (const cita of ["REF A100", "FACT A100"])
      for (const resolver of [undefined, temerario]) expect(await con(facturas, `GRUPO SOLAR PENINSULAR ${cita}`, resolver)).toMatchObject({ conciliadas: [], opciones: ["A100", "A102"] });
  });

  it("tampoco si la referencia cita una suma y el nombre es el de una factura individual, o al revés", async () => {
    const suma: Factura[] = [{ folio: "A100", total: 400 }, { folio: "A101", total: 600 }, { folio: "A102", cliente: PENINSULAR }];
    const par: Factura[] = [{ folio: "A100" }, { folio: "A102", total: 400, cliente: PENINSULAR }, { folio: "A103", total: 600, cliente: PENINSULAR }];
    for (const resolver of [undefined, temerario]) {
      expect(await con(suma, "GRUPO SOLAR PENINSULAR REF A100 A101", resolver)).toMatchObject({ conciliadas: [], opciones: ["A100+A101", "A102"] });
      expect(await con(par, "GRUPO SOLAR PENINSULAR REF A100", resolver)).toMatchObject({ conciliadas: [], opciones: ["A100", "A102+A103"] });
    }
    // Sin referencia que lo contradiga, el nombre completo sigue decidiendo.
    expect((await con(suma, "GRUPO SOLAR PENINSULAR")).conciliadas).toEqual(["A102"]);
  });

  it("una referencia con el folio completo sí desempata entre facturas del mismo cliente", async () => {
    const { result, stats, t, ids } = await mes([{ folio: "A101" }, { folio: "A102" }], [{ key: "T1", descripcion: "SPEI RECIBIDO GRUPO SOLAR REF A102" }, { key: "T2", descripcion: "SPEI RECIBIDO GRUPO SOLAR REF A101" }], { resolver: temerario });
    expect(stats.resueltosIa).toBe(2);
    expect(Object.fromEntries(result.matches.map((m) => [m.txnId, m.eventIds]))).toEqual({ [t.T1]: ids("A102"), [t.T2]: ids("A101") });
  });
});

describe("contrastarPar", () => {
  const LIC = evento("lic", { folio: "A106", concepto: "Licencias de software noviembre" });
  const SOP = evento("sop", { folio: "A105", concepto: "Soporte técnico mensual octubre" });
  const ver = (descripcion: string, events: PaymentEvent[], eventId: string, otra?: string) =>
    contrastarPar(grupo([abono("t1", descripcion), ...(otra === undefined ? [] : [abono("t2", otra)])], events), "t1", eventId)!;

  it("devuelve señales, señales distintivas y rivales, sin mutar el grupo ni depender del orden", () => {
    const g = grupo([abono("t1", "SPEI RECIBIDO GRUPO SOLAR LICENCIAS NOV"), abono("t2", "SPEI RECIBIDO GRUPO SOLAR SOPORTE OCT")], [LIC, SOP]);
    const copia = structuredClone(g);
    const esperado = {
      senales: [{ tipo: "nombre", valor: "SOLAR" }, { tipo: "concepto", valor: "LICENCIAS" }, { tipo: "concepto", valor: "NOVIEMBRE" }],
      distintivas: [{ tipo: "concepto", valor: "LICENCIAS" }, { tipo: "concepto", valor: "NOVIEMBRE" }],
      rivales: [
        { txnId: "t1", eventId: "sop", senales: [{ tipo: "nombre", valor: "SOLAR" }], superado: true },
        { txnId: "t2", eventId: "lic", senales: [{ tipo: "nombre", valor: "SOLAR" }], superado: true },
      ],
      respaldado: true,
    };
    expect(contrastarPar(g, "t1", "lic")).toEqual(esperado);
    expect(contrastarPar({ txns: [...g.txns].reverse(), events: [...g.events].reverse(), pairs: [...g.pairs].reverse() }, "t1", "lic")).toEqual(esperado);
    expect(g).toEqual(copia);
    expect(contrastarPar(g, "t1", "sop")).toMatchObject({ distintivas: [], respaldado: false });
    expect(contrastarPar(g, "t1", "zz")).toBeNull();
    expect(contrastarPar(grupo(g.txns, g.events, (t) => t === "t2"), "t1", "lic")).toBeNull();
  });

  it.each([
    ["acentos y mayúsculas", "spei recibido soporte técnico", "sop", true],
    ["solo el mes", "SPEI RECIBIDO GRUPO SOLAR OCT", "sop", true],
    ["el folio documental frente a una palabra del otro concepto", "PAGO SOPORTE FACT A106", "lic", true],
    ["el folio suelto con una palabra del otro concepto", "PAGO SOPORTE REF A106", "lic", false],
    ["conceptos cruzados", "SPEI LICENCIAS OCT", "lic", false],
    ["una palabra dentro de otra", "SPEI SOPORTECNOLOGICO", "sop", false],
    ["la fecha de la operación", "SPEI 18 NOV GRUPO SOLAR", "lic", false],
    ["los dos folios citados", "SPEI FACT A105 Y A106", "lic", false],
    ["una referencia numérica", "SPEI REF 106", "lic", false],
  ] as const)("%s", (_, descripcion, eventId, respaldado) => {
    expect(ver(descripcion, [LIC, SOP], eventId).respaldado).toBe(respaldado);
  });

  it("no usa las palabras del nombre, del banco ni del texto que genera Mytro para un complemento", () => {
    const licencias = { contraparteNombre: "LICENCIAS DEL NORTE SA DE CV" };
    expect(ver("SPEI RECIBIDO LICENCIAS DEL NORTE", [{ ...LIC, ...licencias }, { ...SOP, ...licencias }], "lic").respaldado).toBe(false);
    expect(ver("SPEI RECIBIDO PAGO", [evento("a", { concepto: "Pago recibido" }), evento("b", { concepto: "Otro" })], "a").respaldado).toBe(false);
    expect(ver("SPEI COMPLEMENTO", [evento("a", { kind: "PAGO", concepto: "Complemento de pago de 1 factura(s)" }), evento("b")], "a").respaldado).toBe(false);
  });

  it("un número cuenta solo junto a la palabra que lo acompaña en el concepto", () => {
    const locales = [evento("l12", { concepto: "Renta local 12 mensual" }), evento("l14", { concepto: "Renta local 14" })];
    expect(ver("SPEI RENTA LOCAL 14", locales, "l14").respaldado).toBe(true);
    expect(ver("SPEI RENTA LOCAL 14 MENSUAL", locales, "l12").respaldado).toBe(false);
    expect(ver("SPEI RENTA REF 14", locales, "l14").respaldado).toBe(false);
  });

  it("entre movimientos solo cuenta lo documental: una descripción más larga no distingue", () => {
    const base = "SPEI RECIBIDO GRUPO SOLAR FACT A106";
    expect(ver(`${base} URGENTE`, [LIC], "lic", base).respaldado).toBe(false);
    expect(ver(base, [LIC], "lic", "SPEI RECIBIDO REF A106").respaldado).toBe(false);
    expect(ver("SPEI RECIBIDO GRUPO SOLAR", [LIC], "lic", "SPEI RECIBIDO").respaldado).toBe(false);
    expect(ver(`${base} LICENCIAS`, [LIC], "lic", base).respaldado).toBe(true);
  });

  it("el nombre separa a clientes distintos, no su giro", () => {
    const norte = evento("n", { contraparteNombre: "COMERCIALIZADORA DEL NORTE SA DE CV", contraparteRfc: "CNO150310AB1" });
    const sur = evento("s", { contraparteNombre: "TRANSPORTES DEL SUR SA DE CV", contraparteRfc: "TSU150310AB1" });
    expect(ver("SPEI COMERC NORTE", [norte, sur], "n", "SPEI TRANSP SUR").respaldado).toBe(true);
    expect(ver("SPEI COMERCIALIZADORA", [norte, sur], "n").respaldado).toBe(false);
  });
});

const FOLIO_AJENO = "La descripción cita un folio que no es el de la factura candidata; confirma a qué factura corresponde el pago";
const OTRO_PERIODO = "La descripción indica un periodo distinto al de la factura candidata; confirma a qué factura corresponde el pago";

describe("Contradicciones documentales", () => {
  const A100: Factura = { folio: "A100", concepto: "Licencias noviembre" };
  const A101: Factura = { folio: "A101", concepto: "Soporte octubre" };
  const proponeTodo: Resolver = async (g) => g.pairs.map((p) => decision(p.txnId, p.eventId));
  const soloPropone = (folio: string): Resolver => async (g) => g.pairs.filter((p) => g.events.find((e) => e.id === p.eventId)!.folio === folio).map((p) => decision(p.txnId, p.eventId));

  /** Corre un abono de $1,000 en ambos órdenes y comprueba que lo pendiente lo puede confirmar una persona. */
  async function pagar(texto: string, facturas: Factura[], resolver?: Resolver) {
    const variantes = [];
    for (const invertirFacturas of [false, true]) {
      const { result, stats, folios } = await mes(facturas, [{ key: "T1", descripcion: `SPEI RECIBIDO ${texto}` }], { invertirFacturas, resolver });
      for (const item of result.review)
        for (const [txnId, opciones] of Object.entries(item.opcionesPorTxn!))
          for (const eventIds of [...opciones, []]) expect(validarRevision(result, item.id, [{ txnId, eventIds }])).toBeNull();
      expect(stats.resueltosIa).toBe(result.matches.filter((m) => m.method === "llm").length);
      variantes.push({
        conciliadas: result.matches.map((m) => folios(m.eventIds).join("+")),
        opciones: result.review.flatMap((r) => Object.values(r.opcionesPorTxn!).flat().map((o) => folios(o).join("+"))).sort(),
        motivos: result.review.map((r) => r.motivo),
      });
    }
    expect(variantes[1]).toEqual(variantes[0]);
    return variantes[0];
  }
  const aRevision = (motivo: string, ...opciones: string[]) => ({ conciliadas: [], opciones, motivos: [motivo] });

  describe("A7: folios", () => {
    it.each(["LICENCIAS FACT A999", "FACT A999 LICENCIAS NOV", "FOLIO A999 LICENCIAS", "FACT A-999 LICENCIAS", "FACTA999 LICENCIAS", "FACTURA NO 999 LICENCIAS", "FACT B100 LICENCIAS", "FACT A998 Y A999 LICENCIAS", "FACT A999 REF A100"])(
      "«%s» no confirma A100, con o sin resolutor ni otra candidata",
      async (texto) => {
        for (const resolver of [undefined, proponeTodo, soloPropone("A100")]) {
          expect(await pagar(`GRUPO SOLAR ${texto}`, [A100, A101], resolver)).toEqual(aRevision(FOLIO_AJENO, "A100", "A101"));
          expect(await pagar(`GRUPO SOLAR ${texto}`, [A100], resolver)).toEqual(aRevision(FOLIO_AJENO, "A100"));
        }
      },
    );

    it("tampoco si el folio es de una factura conocida con otro importe, ni si el RFC identifica al cliente", async () => {
      const facturas = [A100, { folio: "A102", total: 1750, concepto: "Licencias noviembre" }];
      for (const texto of ["GRUPO SOLAR LICENCIAS FACT A102", `GRUPO SOLAR ${SOLAR.rfc} FACT A102`])
        for (const resolver of [undefined, proponeTodo]) expect(await pagar(texto, facturas, resolver)).toEqual(aRevision(FOLIO_AJENO, "A100"));
    });

    it("explica la contradicción aunque la descripción no nombre a nadie", async () => {
      expect(await pagar("FACT A999", [A100])).toEqual(aRevision(FOLIO_AJENO, "A100"));
      expect(await pagar("FACT A999 LICENCIAS", [A100, A101], proponeTodo)).toEqual(aRevision(FOLIO_AJENO, "A100", "A101"));
    });

    it("con varios folios citados decide el de la factura, aunque otro sea desconocido", async () => {
      for (const texto of ["GRUPO SOLAR FACT A100 A999", "GRUPO SOLAR FACT A999 Y A100"]) {
        expect((await pagar(texto, [A100])).conciliadas).toEqual(["A100"]);
        expect((await pagar(texto, [A100, A101], proponeTodo)).conciliadas).toEqual(["A100"]);
        expect(await pagar(texto, [A101])).toEqual(aRevision(FOLIO_AJENO, "A101"));
      }
    });

    it.each(["REF 0099999", "REFERENCIA A999", "REF A999", "999", "PAGO FACTURAS REF 999", "PAGO FACTURA 2 DE 3", "PAGO FACTURA 2026", "FACT NOV 2026", "FACT 16/11/2026", "PAGO FACTURA $1,000.00", "PAGO FACTURA 1,000", "PAGO FACTURA 1000", "FACT POR 5000", "FACTURA SUC 0123", "FOLIO OPERACION 778899", `FACT ${SOLAR.rfc}`, "PAGO FACTURAS"])(
      "«%s» no es un folio documental ajeno: conserva la asignación",
      async (texto) => {
        expect((await pagar(`GRUPO SOLAR ${texto}`, [A100])).conciliadas).toEqual(["A100"]);
      },
    );

    it.each(["FACT A100", "FACT 100", "FACT A-100", "FACT A 100", "FACT A0100", "FACT 0100", "FAC-A100", "FACTA100", "FACTURA NO A100", "FOLIO: A100", "CFDI A100", "FACTURAS 099 Y 100"])("«%s» es el folio A100", async (texto) => {
      expect((await pagar(`GRUPO SOLAR ${texto}`, [A100])).conciliadas).toEqual(["A100"]);
    });

    it("reconoce folios compuestos, series aparte y los primeros caracteres del UUID; sin folio no hay contradicción", () => {
      const tipos = (ev: PaymentEvent, descripcion: string) => contradiccionesDe([ev], abono("t", descripcion)).map((c) => `${c.tipo} ${c.valor}`);
      expect(tipos(evento("e", { folio: "2026-0015" }), "FACT 2026-0015")).toEqual([]);
      expect(tipos(evento("e", { folio: "2026-0016" }), "FACT 2026-0015")).toEqual(["folio 0015"]);
      expect(tipos(evento("e", { folio: "TV-88231" }), "FACT TV 88231")).toEqual([]);
      expect(tipos(evento("e", { folio: "TV-88231" }), "FACT TV 88232")).toEqual(["folio TV88232"]);
      expect(tipos(evento("e", { folio: "100", serie: "A" }), "FACT A100")).toEqual([]);
      expect(tipos(evento("e", { folio: "100", serie: "B" }), "FACT A100")).toEqual(["folio A100"]);
      expect(tipos(evento("e", { folio: "A100", sourceUuid: "3F2504E0-4F89-41D3-9A0C-0305E82C3301" }), "CFDI 3F2504E0")).toEqual([]);
      expect(tipos(evento("e"), "FACT A999")).toEqual([]);
    });

    it("un complemento admite el folio de las facturas que paga", async () => {
      const correr = async (texto: string) => {
        const ds = assembleDataset({
          invoices: [{ key: "A103", folio: "A103", fecha: "2026-10-10", direccion: "ingreso", contraparte: SOLAR, concepto: "Servicio", total: 1000, metodoPago: "PPD", formaPago: "99" }],
          pagos: [{ key: "P1", folio: "P001", fecha: FECHA, fechaPago: FECHA, contraparte: SOLAR, documentos: [{ invoiceKey: "A103", monto: 1000 }] }],
          txns: [{ key: "T1", fecha: FECHA, descripcion: `SPEI RECIBIDO GRUPO SOLAR ${texto}`, tipo: "abono", monto: 1000 }],
          truth: { matches: {}, findings: [] },
          saldoInicial: 0,
          bankName: "complemento",
        });
        const { matches, review } = await runPipeline(ds.cfdiFiles, { ...ds.bankCsv, kind: "csv" }, { rfc: USER_RFC });
        return [matches.length, ...review.map((r) => r.motivo)];
      };
      expect(await correr("FACT A103")).toEqual([1]);
      expect(await correr("FOLIO P001")).toEqual([1]);
      expect(await correr("FACT A999")).toEqual([0, FOLIO_AJENO]);
    });
  });

  describe("A8: periodos", () => {
    it.each(["LICENCIAS DIC", "LICENCIAS DICIEMBRE", "LICENCIAS DE DICIEMBRE", "LICENCIAS MES DE DIC", "LICENCIAS DIC 2026", "CONCEPTO LICENCIAS DIC", "LICENCIAS DEL 1 AL 31 DIC", "LICENCIAS DIC FACT A100", "FACT A100 LICENCIAS DIC", "LICENCIAS FACT A100 DIC", "LICENCIAS NOV 2025"])(
      "«%s» no confirma las licencias de noviembre, aunque se cite su folio",
      async (texto) => {
        const una: Factura[] = [{ ...A100, concepto: "Licencias noviembre 2026" }];
        for (const resolver of [undefined, proponeTodo, soloPropone("A100")]) {
          expect(await pagar(`GRUPO SOLAR ${texto}`, una, resolver)).toEqual(aRevision(OTRO_PERIODO, "A100"));
          expect((await pagar(`GRUPO SOLAR ${texto}`, [...una, A101], resolver)).conciliadas).toEqual([]);
        }
      },
    );

    it("con varias candidatas explica la contradicción", async () => {
      for (const mesCitado of ["DIC", "DICIEMBRE"])
        for (const resolver of [undefined, proponeTodo]) expect(await pagar(`GRUPO SOLAR LICENCIAS ${mesCitado}`, [A100, A101], resolver)).toEqual(aRevision(OTRO_PERIODO, "A100", "A101"));
      // La otra no indica periodo: no hay contradicción con ella, pero sí con la que propone la IA.
      const sinMes = { folio: "A102", concepto: "Servicio" };
      expect(await pagar("GRUPO SOLAR LICENCIAS DIC", [A100, sinMes], soloPropone("A100"))).toEqual(aRevision(OTRO_PERIODO, "A100", "A102"));
    });

    it.each([["LICENCIAS NOV", "A100"], ["LICENCIAS NOVIEMBRE", "A100"], ["SOPORTE OCT", "A101"], ["SOPORTE OCTUBRE", "A101"]])("«%s» confirma %s y, sin resolutor, sigue siendo un empate", async (texto, folio) => {
      expect(await pagar(`GRUPO SOLAR ${texto}`, [A100, A101], proponeTodo)).toEqual({ conciliadas: [folio], opciones: [], motivos: [] });
      expect(await pagar(`GRUPO SOLAR ${texto}`, [A100, A101])).toEqual(aRevision("Empate entre candidatos con el mismo monto (IA no disponible)", "A100", "A101"));
      expect((await pagar(`GRUPO SOLAR ${texto}`, [folio === "A100" ? A100 : A101])).conciliadas).toEqual([folio]);
    });

    it.each(["LICENCIAS 18 DIC", "LICENCIAS 18 DE DICIEMBRE", "LICENCIAS PAGO DIC", "DIC", "PAGO DIC", "REF DIC", "LICENCIAS NOV DIC", "LICENCIAS NOV 2026", "LICENCIAS"])("«%s» no contradice a noviembre", async (texto) => {
      expect((await pagar(`GRUPO SOLAR ${texto}`, [A100])).conciliadas).toEqual(["A100"]);
    });

    it("no deduce el periodo de la fecha de emisión ni de conceptos que no lo indican", async () => {
      for (const concepto of ["Licencias", "Licencias anuales, noviembre", "Licencias trimestre noviembre", "Licencias octubre a enero", "Licencias entregadas el 5 de noviembre"])
        expect((await pagar("GRUPO SOLAR LICENCIAS DIC", [{ folio: "A100", concepto }])).conciliadas, concepto).toEqual(["A100"]);
      expect((await pagar("GRUPO SOLAR LICENCIAS DIC", [{ folio: "A100", concepto: "Licencias del 1 al 30 de noviembre" }])).conciliadas).toEqual([]);
    });

    it("un mes del nombre del cliente no es un periodo", async () => {
      const cliente = { rfc: "CMA200115MN3", nombre: "RENTAS MAYO SA DE CV" };
      expect((await pagar("RENTAS MAYO", [{ folio: "A100", concepto: "Rentas noviembre", cliente }])).conciliadas).toEqual(["A100"]);
    });
  });

  it("también impide confirmar sumas, pero no una lista de folios incompleta", async () => {
    const suma: Factura[] = [{ folio: "A100", total: 400, concepto: "Licencias noviembre" }, { folio: "A101", total: 600, concepto: "Soporte noviembre" }];
    for (const resolver of [undefined, proponeTodo]) {
      for (const texto of ["FACT A998 A999", "FACT A100 A999"]) expect(await pagar(`GRUPO SOLAR ${texto}`, suma, resolver)).toEqual(aRevision(FOLIO_AJENO, "A100+A101"));
      expect(await pagar("GRUPO SOLAR LICENCIAS DIC", suma, resolver)).toEqual(aRevision(OTRO_PERIODO, "A100+A101"));
      for (const texto of ["", "FACT A100 A101", "FACT A100", "FACT A100 A101 A999", "LICENCIAS NOV", "REF A999"]) expect((await pagar(`GRUPO SOLAR ${texto}`.trim(), suma, resolver)).conciliadas, texto).toEqual(["A100+A101"]);
    }
  });

  it("contrastarPar y verificarDecisiones exponen la misma contradicción", () => {
    const g = grupo([abono("t1", "SPEI GRUPO SOLAR FACT A999 LICENCIAS DIC")], [evento("lic", { folio: "A100", concepto: "Licencias noviembre" }), evento("sop", { concepto: "Servicio" })]);
    expect(contrastarPar(g, "t1", "lic")).toMatchObject({ respaldado: false, contradicciones: [{ tipo: "folio", valor: "A999" }, { tipo: "periodo", valor: "DICIEMBRE" }] });
    expect(contrastarPar(g, "t1", "sop")).not.toHaveProperty("contradicciones");
    expect(verificarDecisiones(g, [decision("t1", "lic")])).toMatchObject({ aceptadas: [], rechazadas: [{ motivo: "contradiccion" }] });
  });

  it("los motivos tienen traducción", () => {
    expect(translateMotivo(FOLIO_AJENO, "en")).toBe("The description cites an invoice number that is not the candidate invoice's; confirm which invoice this payment belongs to");
    expect(translateMotivo(OTRO_PERIODO, "en")).toBe("The description states a different period from the candidate invoice's; confirm which invoice this payment belongs to");
  });
});

describe("Grupos grandes", () => {
  it("verifica 3,600 propuestas de un empate de 60 × 60 en poco tiempo", () => {
    const n = Array.from({ length: 60 }, (_, i) => i);
    const g = grupo(n.map((i) => abono(`t${i}`, `SPEI RECIBIDO GRUPO SOLAR${i ? "" : " LICENCIAS"}`)), n.map((i) => evento(`e${i}`, { concepto: i ? "Servicio" : "Licencias" })));
    const t0 = performance.now();
    const { aceptadas, rechazadas } = verificarDecisiones(g, g.pairs.map((p) => decision(p.txnId, p.eventId)));
    expect(performance.now() - t0).toBeLessThan(2_000);
    expect(pares(aceptadas)).toEqual(["t0>e0"]);
    expect(rechazadas).toHaveLength(3_599);
  });
});

describe("Meses difíciles con un resolutor que propone todo", () => {
  it("no introduce conciliaciones falsas y conserva los desempates con evidencia", async () => {
    let aceptadas = 0;
    let propuestas = 0;
    for (const seed of [4, 11, 18, 25, 32]) {
      const ds = buildStressDataset({ seed, escala: 5 });
      const resolver: Resolver = async (g) => ((propuestas += g.pairs.length), g.pairs.map((p) => decision(p.txnId, p.eventId)));
      const result = await runPipeline(ds.cfdiFiles, { ...ds.bankCsv, kind: "csv" }, { resolver });
      const clave = new Map(Object.entries(ds.txnIdByKey).map(([k, id]) => [id, k]));
      for (const m of result.matches.filter((x) => x.method === "llm")) {
        const { sourceUuid } = result.events.find((e) => e.id === m.eventIds[0])!;
        expect(ds.truth.matches[clave.get(m.txnId)!].map((k) => ds.uuidByKey[k]), `semilla ${seed}: ${clave.get(m.txnId)}`).toEqual([sourceUuid]);
        aceptadas++;
      }
    }
    expect(aceptadas).toBeGreaterThan(40);
    expect(propuestas).toBeGreaterThan(aceptadas);
  });
});
