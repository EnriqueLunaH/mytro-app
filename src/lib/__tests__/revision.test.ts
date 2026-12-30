import { beforeAll, describe, expect, it } from "vitest";
import { translateAgent, translateReason, translateStep, translateTraceDetail } from "../../i18n/analysis";
import { messages } from "../../i18n/messages";
import { evaluate } from "../evaluate";
import { MEMORIA_VACIA } from "../memoria";
import { runPipeline } from "../pipeline";
import { aplicarRevision, validarRevision, type DecisionHumana } from "../revision";
import { buildSampleDataset } from "../sample";
import type { BankTxn, PaymentEvent, ReconciliationResult, ReviewItem } from "../types";
import { mesTruncado } from "./mes-truncado";

describe("Revisión humana", () => {
  const ds = buildSampleDataset();
  const fecha = "2026-11-28";
  const t09 = ds.txnIdByKey.T09;
  const t10 = ds.txnIdByKey.T10;
  let result: ReconciliationResult;
  let itemId: string;
  let decisiones: DecisionHumana[];

  const evento = (clave: string) => result.events.find((ev) => ev.sourceUuid === ds.uuidByKey[clave])!;

  beforeAll(async () => {
    result = await runPipeline(ds.cfdiFiles, { ...ds.bankCsv, kind: "csv" });
    itemId = result.review[0].id;
    decisiones = [
      { txnId: t09, eventIds: [evento("F-A106").id] },
      { txnId: t10, eventIds: [evento("F-A105").id] },
    ];
  });

  function grupoManual(events: PaymentEvent[]): ReconciliationResult {
    return {
      ...result,
      events,
      review: [{ id: "grupo-manual", motivo: "Revisión manual", txnIds: [t09], eventIds: events.map((ev) => ev.id) }],
    };
  }

  it("valida la respuesta correcta", () => {
    expect(validarRevision(result, itemId, decisiones)).toBeNull();
  });

  it("rechaza un grupo inexistente", () => {
    expect(validarRevision(result, "id-inventado", decisiones)).toBe("GRUPO_NO_EXISTE");
  });

  it("exige una decisión por cada movimiento", () => {
    expect(validarRevision(result, itemId, [decisiones[0]])).toBe("FALTAN_MOVIMIENTOS");
  });

  it("rechaza una factura fuera del grupo", () => {
    const fuera = { txnId: t09, eventIds: [evento("F-A101").id] };
    expect(validarRevision(result, itemId, [fuera, decisiones[1]])).toBe("FUERA_DEL_GRUPO");
  });

  it("rechaza que la misma factura se asigne a dos movimientos", () => {
    const repetida = { txnId: t10, eventIds: decisiones[0].eventIds };
    expect(validarRevision(result, itemId, [decisiones[0], repetida])).toBe("FACTURA_REPETIDA");
  });

  it("rechaza más de cuatro facturas para un movimiento", () => {
    const grupo = grupoManual(["F-A101", "F-A102", "F-A104", "F-A105", "F-A106"].map(evento));
    const item = grupo.review[0];
    expect(validarRevision(grupo, item.id, [{ txnId: t09, eventIds: item.eventIds }])).toBe("DEMASIADAS_FACTURAS");
  });

  it("rechaza una factura con una dirección distinta a la del movimiento", () => {
    const grupo = grupoManual([{ ...evento("F-A106"), direccion: "egreso" }]);
    const item = grupo.review[0];
    expect(validarRevision(grupo, item.id, [{ txnId: t09, eventIds: item.eventIds }])).toBe("DIRECCION");
  });

  it("rechaza un monto que no cuadra con las facturas elegidas", () => {
    const grupo = grupoManual([evento("F-A105"), evento("F-A106")]);
    const item = grupo.review[0];
    expect(validarRevision(grupo, item.id, [{ txnId: t09, eventIds: item.eventIds }])).toBe("MONTO_NO_CUADRA");
  });

  it("aplica la confirmación, actualiza el resumen y deja traza sin aprender el nombre reconocido", () => {
    const { result: nuevo, memoria, aprendidos } = aplicarRevision(result, itemId, decisiones, MEMORIA_VACIA, fecha);

    expect(nuevo.review).toEqual([]);
    expect(nuevo.matches.filter((m) => m.method === "humano")).toEqual(
      decisiones.map((decision) => ({
        ...decision,
        method: "humano",
        confidence: 1,
        diferencia: 0,
        razones: ["confirmado por una persona"],
      })),
    );
    expect(nuevo.resumen.conciliados).toBe(result.resumen.conciliados + 2);
    expect(nuevo.resumen.porRevisar).toBe(0);
    expect(evaluate(nuevo, ds).conciliacion).toMatchObject({ precision: 1, recall: 1 });
    expect(nuevo.trace.at(-1)).toMatchObject({
      agent: "Revisión humana",
      detail: "2 movimiento(s) conciliado(s) por una persona, 0 sin factura; 0 alias aprendido(s)",
    });
    expect(aprendidos).toEqual([]);
    expect(memoria).toEqual(MEMORIA_VACIA);
  });

  it("recalcula los hallazgos cuando se elige ninguna factura", () => {
    const ninguna = decisiones.map(({ txnId }) => ({ txnId, eventIds: [] }));
    const { result: nuevo } = aplicarRevision(result, itemId, ninguna, MEMORIA_VACIA, fecha);

    expect(nuevo.findings).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: "INGRESO_SIN_CFDI", txnId: t09 }),
      expect.objectContaining({ code: "INGRESO_SIN_CFDI", txnId: t10 }),
      expect.objectContaining({ code: "CFDI_SIN_PAGO", cfdiUuid: ds.uuidByKey["F-A105"] }),
      expect.objectContaining({ code: "CFDI_SIN_PAGO", cfdiUuid: ds.uuidByKey["F-A106"] }),
    ]));
  });

  it("no cambia el resultado ni la memoria de entrada", () => {
    const memoria = structuredClone(MEMORIA_VACIA);
    const memoriaOriginal = structuredClone(memoria);
    const resultOriginal = structuredClone(result);

    aplicarRevision(result, itemId, decisiones, memoria, fecha);

    expect(result).toEqual(resultOriginal);
    expect(memoria).toEqual(memoriaOriginal);
  });

  it("lanza el código de error si la respuesta es inválida", () => {
    expect(() => aplicarRevision(result, itemId, [decisiones[0]], MEMORIA_VACIA, fecha)).toThrow(
      "Revisión inválida: FALTAN_MOVIMIENTOS",
    );
  });
});

describe("Opciones por movimiento y búsquedas truncadas", () => {
  const COMBINACION = "COMBINACION_NO_PERMITIDA";

  it.each([14, 15])("A1: con %i candidatas acepta cada suma válida, también tras pasar por JSON", async (candidatas) => {
    for (const invertir of [false, true]) {
      const { result, txn, ids } = await mesTruncado({ candidatas, invertir });
      const [item] = result.review;
      const sumas = [ids("A100", "A101"), ids("A102", "A103")];
      const listadas = item.opcionesPorTxn![txn("T1")].map((o) => [...o].sort().join());
      const omitidas = sumas.filter((s) => !listadas.includes([...s].sort().join()));
      expect(omitidas).toHaveLength(candidatas > 14 ? 1 : 0);

      const copia = JSON.parse(JSON.stringify(result)) as ReconciliationResult;
      expect(copia.review).toEqual(result.review);
      for (const r of [result, copia])
        for (const suma of sumas)
          for (const eventIds of [suma, [...suma].reverse()]) expect(validarRevision(r, item.id, [{ txnId: txn("T1"), eventIds }])).toBeNull();
      expect(validarRevision(result, item.id, [{ txnId: txn("T1"), eventIds: [] }])).toBeNull();
      // $400 + $300 + $300 no existe; $400 + $700 no cuadra.
      expect(validarRevision(result, item.id, [{ txnId: txn("T1"), eventIds: ids("A100", "A103") }])).toBe("MONTO_NO_CUADRA");
      expect(validarRevision(result, item.id, [{ txnId: txn("T1"), eventIds: ids("B200") }])).toBe("FUERA_DEL_GRUPO");
    }
  });

  it("A2: confirmar la suma omitida concilia el abono y devuelve la otra a las alertas", async () => {
    const { result, txn, ids } = await mesTruncado({ candidatas: 15 });
    const antes = structuredClone(result);
    for (const [elegida, sobrante] of [[["A100", "A101"], ["A102", "A103"]], [["A102", "A103"], ["A100", "A101"]]]) {
      const { result: nuevo } = aplicarRevision(result, result.review[0].id, [{ txnId: txn("T1"), eventIds: ids(...elegida) }], MEMORIA_VACIA, "2026-11-28");
      expect(nuevo.matches).toHaveLength(1);
      const alertas = nuevo.findings.filter((f) => f.code === "CFDI_SIN_PAGO").map((f) => result.cfdis.find((c) => c.uuid === f.cfdiUuid)!.folio);
      expect(alertas).toHaveLength(13);
      expect(alertas).toEqual(expect.arrayContaining(sobrante));
    }
    expect(result).toEqual(antes);
  });

  // Grupos armados a mano: todos los importes son compatibles, así que solo decide el permiso.
  const evento = (id: string, monto: number, o: Partial<PaymentEvent> = {}): PaymentEvent => ({
    id, kind: "PUE", direccion: "ingreso", monto, fecha: "2026-11-10", contraparteRfc: "GSO200115MN3", contraparteNombre: "GRUPO SOLAR", cfdiUuids: [id], sourceUuid: id, concepto: "", ...o,
  });
  const abono = (id: string): BankTxn => ({ id, fecha: "2026-11-10", descripcion: "SPEI", tipo: "abono", monto: 1000 });
  const PUMA = { contraparteRfc: "CPU160420CD2", contraparteNombre: "CONSULTORIA PUMA" };

  function grupo(events: PaymentEvent[], item: Partial<ReviewItem>, txnIds = ["t1"]) {
    const result = { txns: txnIds.map(abono), events, matches: [], review: [{ id: "g", motivo: "", txnIds, eventIds: events.map((e) => e.id), ...item }] } as unknown as ReconciliationResult;
    const original = structuredClone(result);
    return (...porTxn: string[][]) => {
      const error = validarRevision(result, "g", txnIds.map((txnId, i) => ({ txnId, eventIds: porTxn[i] ?? [] })));
      expect(result).toEqual(original);
      return error;
    };
  }

  const dobles = [evento("a4", 400), evento("a6", 600), evento("b4", 400), evento("b6", 600)];

  it("A3: una lista exhaustiva no admite cruzar combinaciones", () => {
    const validar = grupo(dobles, { opcionesPorTxn: { t1: [["a4", "a6"], ["b4", "b6"]] } });
    expect(validar(["a6", "a4"])).toBeNull();
    expect(validar(["b4", "b6"])).toBeNull();
    expect(validar([])).toBeNull();
    expect(validar(["a4", "b6"])).toBe(COMBINACION);
    expect(validar(["a4", "a4"])).toBe("FACTURA_REPETIDA");
    expect(validar(["a4", "zz"])).toBe("FUERA_DEL_GRUPO");
    expect(validar(["a4", "b4"])).toBe("MONTO_NO_CUADRA");
  });

  it("A3: la misma mezcla es válida si el conjunto está marcado como muestra", () => {
    const validar = grupo(dobles, { opcionesPorTxn: { t1: [["a4", "a6"]] }, busquedasTruncadas: [{ txnId: "t1", contraparte: "GSO200115MN3", eventIds: ["a4", "a6", "b4", "b6"] }] });
    expect(validar(["a4", "b6"])).toBeNull();
    expect(validar(["b6", "b4"])).toBeNull();
  });

  it("A3: la muestra de una contraparte no amplía la lista de otra ni permite mezclarlas", () => {
    const events = [evento("a4", 400), evento("a6", 600), ...["p4", "q4"].map((id) => evento(id, 400, PUMA)), ...["p6", "q6"].map((id) => evento(id, 600, PUMA))];
    const validar = grupo(events, { opcionesPorTxn: { t1: [["a4", "a6"], ["p4", "p6"], ["q4", "q6"]] }, busquedasTruncadas: [{ txnId: "t1", contraparte: "GSO200115MN3", eventIds: ["a4", "a6"] }] });
    expect(validar(["p4", "p6"])).toBeNull();
    expect(validar(["p4", "q6"])).toBe(COMBINACION);
    expect(validar(["a4", "p6"])).toBe(COMBINACION);
    // Aunque el conjunto elegible trajera por error una factura de otro RFC.
    const alterado = grupo(events, { opcionesPorTxn: { t1: [] }, busquedasTruncadas: [{ txnId: "t1", contraparte: "GSO200115MN3", eventIds: ["a4", "a6", "p6"] }] });
    expect(alterado(["a4", "p6"])).toBe(COMBINACION);
  });

  it("A3: un movimiento no usa las opciones ni la muestra de otro", () => {
    const validar = grupo(dobles, { opcionesPorTxn: { t1: [["a4", "a6"]], t2: [] }, busquedasTruncadas: [{ txnId: "t1", contraparte: "GSO200115MN3", eventIds: ["a4", "a6", "b4", "b6"] }] }, ["t1", "t2"]);
    expect(validar(["b4", "b6"], [])).toBeNull();
    expect(validar([], ["a4", "a6"])).toBe(COMBINACION);
    expect(validar([], ["b4", "b6"])).toBe(COMBINACION);
    expect(validar(["a4", "a6"], ["a4", "a6"])).toBe("FACTURA_REPETIDA");
  });

  it("A3: un par necesita autorización explícita aunque pase la tolerancia individual", () => {
    const events = [evento("e999", 999), evento("e1", 1)];
    const muestra = [{ txnId: "t1", contraparte: "GSO200115MN3", eventIds: ["e999", "e1"] }];
    for (const extra of [{}, { busquedasTruncadas: muestra }]) {
      const validar = grupo(events, { opcionesPorTxn: { t1: [["e999", "e1"]] }, ...extra });
      expect(validar(["e1", "e999"])).toBeNull();
      expect(validar(["e999"])).toBe(COMBINACION);
    }
    expect(grupo(events, { opcionesPorTxn: { t1: [["e999", "e1"], ["e999"]] } })(["e999"])).toBeNull();
    expect(grupo(events, {})(["e999"])).toBeNull(); // grupo histórico
  });

  it.each<[string, Partial<PaymentEvent>, string | null]>([
    ["5 días antes de la factura", { fecha: "2026-11-15" }, null],
    ["6 días antes de la factura", { fecha: "2026-11-16" }, COMBINACION],
    ["60 días después", { fecha: "2026-09-11" }, null],
    ["61 días después", { fecha: "2026-09-10" }, COMBINACION],
    ["un complemento de pago", { kind: "PAGO" }, COMBINACION],
    ["un centavo de diferencia", { monto: 600.01 }, null],
    ["dos centavos de diferencia", { monto: 600.02 }, "MONTO_NO_CUADRA"],
    ["otra dirección", { direccion: "egreso" }, "DIRECCION"],
  ])("R3: suma de un conjunto truncado con %s", (_, cambio, esperado) => {
    const validar = grupo([evento("a4", 400), evento("a6", 600, cambio)], { opcionesPorTxn: { t1: [] }, busquedasTruncadas: [{ txnId: "t1", contraparte: "GSO200115MN3", eventIds: ["a4", "a6"] }] });
    expect(validar(["a4", "a6"])).toBe(esperado);
  });

  it("R3: una lista vacía o ausente para el movimiento no autoriza facturas", () => {
    expect(grupo(dobles, { opcionesPorTxn: { t1: [] } })(["a4", "a6"])).toBe(COMBINACION);
    expect(grupo(dobles, { opcionesPorTxn: {} })(["a4", "a6"])).toBe(COMBINACION);
    expect(grupo(dobles, {})(["a4", "b6"])).toBeNull(); // grupo histórico
  });

  it("el código nuevo tiene mensaje en ambos idiomas", () => {
    for (const idioma of ["es", "en"] as const) expect(messages[idioma][`review.error.${COMBINACION}` as keyof typeof messages.es]).toBeTruthy();
  });
});

describe("Traducciones de la revisión y la memoria", () => {
  it.each([
    {
      traducir: translateReason,
      es: "contraparte reconocida por un alias aprendido (DIAZ GOMEZ LAURA)",
      en: "counterparty recognized by a learned alias (DIAZ GOMEZ LAURA)",
    },
    {
      traducir: translateReason,
      es: "confirmado por una persona",
      en: "confirmed by a person",
    },
    {
      traducir: translateStep,
      es: "Confirmar candidatos",
      en: "Confirm candidates",
    },
    {
      traducir: translateStep,
      es: "Usar memoria de alias",
      en: "Use the alias memory",
    },
    {
      traducir: translateTraceDetail,
      es: "2 movimiento(s) conciliado(s) por una persona, 1 sin factura; 3 alias aprendido(s)",
      en: "2 movement(s) matched by a person, 1 with no invoice; 3 alias(es) learned",
    },
    {
      traducir: translateTraceDetail,
      es: "3 conciliación(es) usaron un alias aprendido; 4 alias en memoria, 2 en conflicto",
      en: "3 match(es) used a learned alias; 4 alias(es) in memory, 2 in conflict",
    },
  ])("traduce «$es» al inglés y conserva el original en español", ({ traducir, es, en }) => {
    expect(traducir(es, "en")).toBe(en);
    expect(traducir(es, "es")).toBe(es);
  });

  it("traduce el nombre del agente Revisión humana al inglés", () => {
    expect(translateAgent("Revisión humana", "en")).toBe("Human review");
    expect(translateAgent("Revisión humana", "es")).toBe("Revisión humana");
  });
});
