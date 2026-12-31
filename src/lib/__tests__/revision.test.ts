import { beforeAll, describe, expect, it } from "vitest";
import { translateAgent, translateMotivo, translateReason, translateStep, translateTraceDetail } from "../../i18n/analysis";
import { messages } from "../../i18n/messages";
import { evaluate } from "../evaluate";
import { MEMORIA_VACIA } from "../memoria";
import type { Resolver } from "../reconcile";
import { runPipeline } from "../pipeline";
import { aplicarRevision, candidatosDe, sugerenciasDe, validarRevision, type DecisionHumana } from "../revision";
import { assembleDataset, buildSampleDataset, USER_RFC } from "../sample";
import type { BankTxn, PaymentEvent, ReconciliationResult, ReviewItem } from "../types";
import { FECHA, mesTruncado, porFolio, SOLAR } from "./mes-truncado";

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

describe("004: cada movimiento y cada factura se confirman una sola vez", () => {
  const HOY = "2026-11-28";
  const PRIMERA = ["A100", "A101"];
  const SEGUNDA = ["A102", "A103"];
  const DOS = [{ key: "T1" }, { key: "T2" }];
  const grupoDe = (result: ReconciliationResult, txnId: string) => result.review.find((r) => r.txnIds.includes(txnId))!;
  const confirmar = (result: ReconciliationResult, itemId: string, decisiones: DecisionHumana[]) => aplicarRevision(result, itemId, decisiones, MEMORIA_VACIA, HOY).result;

  /** Rechaza el envío con el código dado y sin cambiar el resultado ni la memoria. */
  function rechaza(result: ReconciliationResult, itemId: string, decisiones: DecisionHumana[], codigo: string) {
    const memoria = structuredClone(MEMORIA_VACIA);
    const antes = structuredClone(result);
    expect(validarRevision(result, itemId, decisiones)).toBe(codigo);
    expect(() => aplicarRevision(result, itemId, decisiones, memoria, HOY)).toThrow(codigo);
    expect(result).toEqual(antes);
    expect(memoria).toEqual(MEMORIA_VACIA);
  }

  /** Lo que debe cumplir cualquier resultado: nada se asigna dos veces y todo lo pendiente se puede elegir. */
  function integro(result: ReconciliationResult) {
    const txns = result.matches.map((m) => m.txnId);
    const eventos = result.matches.flatMap((m) => m.eventIds);
    const pendientes = result.review.flatMap((r) => r.txnIds);
    expect(new Set(txns).size).toBe(txns.length);
    expect(new Set(eventos).size).toBe(eventos.length);
    expect(new Set(pendientes).size).toBe(pendientes.length);
    expect(pendientes.filter((id) => txns.includes(id))).toEqual([]);
    for (const item of result.review) {
      expect(item.eventIds.filter((id) => eventos.includes(id))).toEqual([]);
      const union = item.txnIds.flatMap((id) => candidatosDe(item, id));
      expect([...item.eventIds].sort()).toEqual([...new Set(union)].sort());
      expect(Object.keys(item.opcionesPorTxn!).sort()).toEqual([...item.txnIds].sort());
      for (const txnId of item.txnIds) {
        expect(candidatosDe(item, txnId).length).toBeGreaterThan(0);
        for (const opcion of item.opcionesPorTxn![txnId])
          expect(validarRevision(result, item.id, item.txnIds.map((id) => ({ txnId: id, eventIds: id === txnId ? opcion : [] })))).toBeNull();
      }
    }
    expect(result.resumen).toMatchObject({ conciliados: result.matches.length, porRevisar: result.review.length, hallazgos: result.findings.length });
  }

  it.each([4, 14, 15, 30])("A1: con %i facturas rechaza usar las mismas facturas en dos abonos", async (candidatas) => {
    const { result, txn, ids } = await mesTruncado({ candidatas, abonos: DOS });
    integro(result);
    const [t1, t2] = [txn("T1"), txn("T2")];
    const obsoleto = grupoDe(result, t2);
    const uno = confirmar(result, grupoDe(result, t1).id, [{ txnId: t1, eventIds: ids(...PRIMERA) }]);
    integro(uno);
    rechaza(uno, obsoleto.id, [{ txnId: t2, eventIds: ids(...PRIMERA) }], "FUERA_DEL_GRUPO");
    rechaza(uno, grupoDe(result, t1).id, [{ txnId: t1, eventIds: ids(...PRIMERA) }], "GRUPO_NO_EXISTE");
    // Aunque la cola siguiera trayendo el grupo anterior.
    rechaza({ ...uno, review: result.review }, obsoleto.id, [{ txnId: t2, eventIds: ids(...PRIMERA) }], "FACTURA_REPETIDA");
    rechaza({ ...uno, review: result.review }, grupoDe(result, t1).id, [{ txnId: t1, eventIds: ids(...SEGUNDA) }], "MOVIMIENTO_RESUELTO");
    rechaza({ ...uno, review: result.review }, grupoDe(result, t1).id, [{ txnId: t1, eventIds: [] }], "MOVIMIENTO_RESUELTO");
  });

  it.each([4, 15])("A1: con %i facturas rechaza el doble uso en un envío conjunto y acepta sumas distintas", async (candidatas) => {
    const { result, txn, ids } = await mesTruncado({ candidatas, abonos: DOS });
    const grupos = result.review;
    const conjunto: ReviewItem = {
      ...grupos[0],
      id: "conjunto",
      txnIds: grupos.flatMap((r) => r.txnIds),
      opcionesPorTxn: Object.assign({}, ...grupos.map((r) => r.opcionesPorTxn)),
      busquedasTruncadas: grupos.flatMap((r) => r.busquedasTruncadas ?? []),
    };
    const unido = { ...result, review: [conjunto] };
    const envio = (a: string[], b: string[]) => [{ txnId: txn("T1"), eventIds: ids(...a) }, { txnId: txn("T2"), eventIds: ids(...b) }];
    rechaza(unido, "conjunto", envio(PRIMERA, PRIMERA), "FACTURA_REPETIDA");
    for (const [a, b] of [[PRIMERA, SEGUNDA], [SEGUNDA, PRIMERA]]) {
      const r = confirmar(unido, "conjunto", envio(a, b));
      integro(r);
      expect(r.resumen).toMatchObject({ conciliados: 2, porRevisar: 0, montoConciliado: 2000 });
    }
  });

  it.each([
    { caso: "A2", candidatas: 4 },
    { caso: "A2 con lista exhaustiva", candidatas: 14 },
    { caso: "A5", candidatas: 15 },
    { caso: "A5 con 30 facturas", candidatas: 30 },
  ])("$caso: una suma para cada abono, en ambos órdenes", async ({ candidatas }) => {
    for (const invertir of [false, true]) {
      const { result, txn, ids, folios, sinPago } = await mesTruncado({ candidatas, abonos: DOS, invertir });
      const serieB = Array.from({ length: candidatas - 4 }, (_, i) => `B${200 + i}`);
      expect(sinPago()).toEqual(serieB);
      for (const id of [txn("T1"), txn("T2")])
        for (const suma of [PRIMERA, SEGUNDA]) expect(validarRevision(result, grupoDe(result, id).id, [{ txnId: id, eventIds: ids(...suma) }])).toBeNull();

      for (const [a, b] of [[PRIMERA, SEGUNDA], [SEGUNDA, PRIMERA]])
        for (const [x, y] of [["T1", "T2"], ["T2", "T1"]]) {
          const uno = confirmar(result, grupoDe(result, txn(x)).id, [{ txnId: txn(x), eventIds: ids(...a) }]);
          integro(uno);
          const resto = grupoDe(uno, txn(y));
          expect(folios(resto.eventIds)).toEqual(b);
          // La suma que queda se muestra aunque no estuviera en la muestra original.
          expect(resto.opcionesPorTxn![txn(y)].map(folios)).toEqual([b]);
          expect(resto.busquedasTruncadas?.map((q) => folios(q.eventIds))).toEqual(candidatas > 14 ? [b] : undefined);
          expect(porFolio(uno).sinPago()).toEqual(serieB);

          const dos = confirmar(uno, resto.id, [{ txnId: txn(y), eventIds: ids(...b) }]);
          integro(dos);
          expect(dos.matches.map((m) => m.method)).toEqual(["humano", "humano"]);
          expect(new Set(dos.matches.flatMap((m) => m.eventIds)).size).toBe(4);
          expect(dos.resumen).toMatchObject({ conciliados: 2, porRevisar: 0, montoConciliado: 2000, montoSinSoporte: 0 });
          expect(porFolio(dos).sinPago()).toEqual(serieB);
          expect(dos.findings).toHaveLength(serieB.length);
        }
    }
  });

  it("A2: elegir «ninguna» libera las facturas para el otro abono", async () => {
    const { result, txn, ids } = await mesTruncado({ candidatas: 15, abonos: DOS });
    const uno = confirmar(result, grupoDe(result, txn("T1")).id, [{ txnId: txn("T1"), eventIds: [] }]);
    integro(uno);
    expect(uno.findings.filter((f) => f.code === "INGRESO_SIN_CFDI").map((f) => f.txnId)).toEqual([txn("T1")]);
    expect(uno.review).toEqual([grupoDe(result, txn("T2"))]);
    const dos = confirmar(uno, uno.review[0].id, [{ txnId: txn("T2"), eventIds: ids(...PRIMERA) }]);
    expect(porFolio(dos).sinPago()).toEqual(expect.arrayContaining(SEGUNDA));
  });

  it("A3: rechaza un grupo desactualizado con una factura ya usada automáticamente", async () => {
    const { result, txn, ids } = await mesTruncado({ candidatas: 4, abonos: DOS });
    for (const method of ["exacto", "suma", "llm", "humano"] as const) {
      const tomada: ReconciliationResult = { ...result, matches: [{ txnId: "otro", eventIds: ids("A100"), method, confidence: 1, diferencia: 0, razones: [] }] };
      rechaza(tomada, grupoDe(result, txn("T1")).id, [{ txnId: txn("T1"), eventIds: ids(...PRIMERA) }], "FACTURA_REPETIDA");
    }
    // Un grupo histórico, sin opciones por movimiento, tiene la misma protección.
    const historico = { id: "h", motivo: "", txnIds: [txn("T1")], eventIds: ids(...PRIMERA) };
    const conHistorico: ReconciliationResult = { ...result, review: [historico], matches: [{ txnId: "otro", eventIds: ids("A100"), method: "exacto", confidence: 1, diferencia: 0, razones: [] }] };
    rechaza(conHistorico, "h", [{ txnId: txn("T1"), eventIds: ids(...PRIMERA) }], "FACTURA_REPETIDA");
    for (const idioma of ["es", "en"] as const)
      for (const codigo of ["FACTURA_REPETIDA", "MOVIMIENTO_RESUELTO", "GRUPO_NO_EXISTE"] as const) expect(messages[idioma][`review.error.${codigo}`]).toBeTruthy();
  });

  it("A3: la cola se actualiza también para los grupos históricos", async () => {
    const { result, txn, ids, folios } = await mesTruncado({ candidatas: 4, abonos: DOS });
    const review = ["T1", "T2"].map((k) => ({ id: k, motivo: "Revisión manual", txnIds: [txn(k)], eventIds: ids(...PRIMERA, ...SEGUNDA) }));
    const uno = confirmar({ ...result, review }, "T1", [{ txnId: txn("T1"), eventIds: ids(...PRIMERA) }]);
    expect(uno.review).toHaveLength(1);
    expect(folios(uno.review[0].eventIds)).toEqual(SEGUNDA);
    expect(uno.review[0].opcionesPorTxn).toBeUndefined();
    expect(confirmar(uno, "T2", [{ txnId: txn("T2"), eventIds: ids(...SEGUNDA) }]).resumen).toMatchObject({ conciliados: 2, porRevisar: 0 });
  });

  it("A4: acepta dos pagos distintos del mismo complemento y conserva el resultado ante un reenvío", async () => {
    const { result, txn } = await mesTruncado({ candidatas: 4, abonos: DOS });
    const [base] = result.events;
    const pagos = ["1", "2"].map((n): PaymentEvent => ({ ...base, id: `${base.id}-${n}`, kind: "PAGO", monto: 1000 }));
    const opciones = pagos.map((p) => [p.id]);
    const review: ReviewItem[] = ["T1", "T2"].map((k) => ({ id: k, motivo: "", txnIds: [txn(k)], eventIds: opciones.flat(), opcionesPorTxn: { [txn(k)]: opciones } }));
    const inicial: ReconciliationResult = { ...result, events: pagos, review };
    const uno = confirmar(inicial, "T1", [{ txnId: txn("T1"), eventIds: [pagos[0].id] }]);
    expect(uno.review[0].opcionesPorTxn).toEqual({ [txn("T2")]: [[pagos[1].id]] });
    const dos = confirmar(uno, "T2", [{ txnId: txn("T2"), eventIds: [pagos[1].id] }]);
    integro(dos);
    expect(dos.matches.map((m) => m.eventIds)).toEqual([[pagos[0].id], [pagos[1].id]]);
    expect(dos.resumen).toMatchObject({ conciliados: 2, porRevisar: 0, montoConciliado: 2000 });
    rechaza(dos, "T2", [{ txnId: txn("T2"), eventIds: [pagos[1].id] }], "GRUPO_NO_EXISTE");
    rechaza(dos, "T1", [{ txnId: txn("T1"), eventIds: [] }], "GRUPO_NO_EXISTE");
  });

  describe("A6: movimientos que se quedan sin alternativas", () => {
    async function mes(resolver?: Resolver, invertir = false) {
      const facturas: [string, number, string][] = [["A101", 1000, "Licencias noviembre"], ["A102", 1020, "Soporte octubre"]];
      const abonos: [string, number, string][] = [["T1", 1003, ""], ["T2", 1010, " LICENCIAS NOVIEMBRE"], ["T3", 1017, ""]];
      if (invertir) facturas.reverse();
      const ds = assembleDataset({
        invoices: facturas.map(([folio, total, concepto]) => ({ key: folio, folio, fecha: FECHA, direccion: "ingreso", contraparte: SOLAR, concepto, total, metodoPago: "PUE", formaPago: "03" })),
        pagos: [],
        txns: abonos.map(([key, monto, extra]) => ({ key, fecha: FECHA, descripcion: `SPEI RECIBIDO GRUPO SOLAR${extra}`, tipo: "abono", monto })),
        truth: { matches: {}, findings: [] },
        saldoInicial: 0,
        bankName: "a6",
      });
      const result = await runPipeline(ds.cfdiFiles, { ...ds.bankCsv, kind: "csv" }, { rfc: USER_RFC, resolver });
      return { result, t: ds.txnIdByKey, ...porFolio(result) };
    }

    function comprobar({ result, t, ids }: Awaited<ReturnType<typeof mes>>, method: string) {
      integro(result);
      expect(result.matches).toHaveLength(1);
      expect(result.matches[0]).toMatchObject({ txnId: t.T2, eventIds: ids("A101"), method, diferencia: 10 });
      expect(result.review).toHaveLength(1);
      expect(result.review[0]).toMatchObject({ txnIds: [t.T3], eventIds: ids("A102"), opcionesPorTxn: { [t.T3]: [ids("A102")] } });
      expect(result.findings.map((f) => [f.code, f.txnId]).sort()).toEqual([["DIFERENCIA_MONTO", t.T2], ["INGRESO_SIN_CFDI", t.T1]]);
      expect(result.resumen).toMatchObject({ conciliados: 1, porRevisar: 1, hallazgos: 2, montoConciliado: 1000, montoSinSoporte: 1003 });
    }

    it("tras resolver la IA una parte del grupo", async () => {
      for (const invertir of [false, true]) {
        const resolver: Resolver = async (g) => {
          const p = g.pairs.find((x) => g.txns.find((tx) => tx.id === x.txnId)!.monto === 1010 && g.events.find((e) => e.id === x.eventId)!.folio === "A101")!;
          return [{ txnId: p.txnId, eventId: p.eventId, confidence: 1, razon: "Licencias noviembre" }];
        };
        const r = await mes(resolver, invertir);
        comprobar(r, "llm");
        expect(r.result.review[0].id).toBe(`rev-${r.t.T3}`);
        // «Ninguna» sigue disponible para el movimiento que conserva una alternativa.
        const fin = confirmar(r.result, r.result.review[0].id, [{ txnId: r.t.T3, eventIds: [] }]);
        expect(fin.resumen).toMatchObject({ conciliados: 1, porRevisar: 0 });
        expect(porFolio(fin).sinPago()).toEqual(["A102"]);
      }
    });

    it("tras una confirmación humana en otro grupo", async () => {
      const r = await mes();
      const { result, t, ids } = r;
      expect(result.matches).toEqual([]);
      // El mismo caso con cada movimiento en su propio grupo.
      const [grupo] = result.review;
      const review = grupo.txnIds.map((id): ReviewItem => ({ ...grupo, id: `rev-${id}`, txnIds: [id], eventIds: grupo.opcionesPorTxn![id].flat(), opcionesPorTxn: { [id]: grupo.opcionesPorTxn![id] } }));
      const separado = { ...result, review, resumen: { ...result.resumen, porRevisar: review.length } };
      integro(separado);
      const fin = confirmar(separado, `rev-${t.T2}`, [{ txnId: t.T2, eventIds: ids("A101") }]);
      comprobar({ ...r, result: fin }, "humano");
      const salida = fin.trace.at(-1)!;
      expect(salida).toMatchObject({ agent: "Revisión humana", step: "Actualizar la cola", detail: "1 movimiento(s) salieron de la revisión porque ya no tienen facturas disponibles" });
      expect(translateStep(salida.step, "en")).not.toBe(salida.step);
      expect(translateTraceDetail(salida.detail, "en")).toBe("1 movement(s) left the review because they have no available invoices");
      expect(fin.trace).toHaveLength(separado.trace.length + 2);
    });
  });

  const FOLIO_ASIGNADO = "El folio mencionado en la descripción ya se asignó a otro movimiento; confirma la combinación que queda o elige ninguna";
  type Factura = [folio: string, total: number, concepto?: string];
  type Abono = [key: string, monto: number, extra: string];
  const SOLO_FOLIO: Factura[] = [["A100", 400], ["A101", 600], ["A102", 1000]];
  const RELLENO = Array.from({ length: 12 }, (_, i): Factura => [`B${200 + i}`, 800 + i]);
  const FACT: Abono[] = [["T1", 1000, " FACT A102"], ["T2", 1000, ""]];

  async function mesSolar(facturas: Factura[], abonos: Abono[], { invertir = false, resolver }: { invertir?: boolean; resolver?: Resolver } = {}) {
    const orden = <T,>(xs: T[]) => (invertir ? [...xs].reverse() : xs);
    const ds = assembleDataset({
      invoices: orden(facturas).map(([folio, total, concepto = "Servicio"]) => ({ key: folio, folio, fecha: FECHA, direccion: "ingreso", contraparte: SOLAR, concepto, total, metodoPago: "PUE", formaPago: "03" })),
      pagos: [],
      txns: orden(abonos).map(([key, monto, extra]) => ({ key, fecha: FECHA, descripcion: `SPEI RECIBIDO GRUPO SOLAR${extra}`, tipo: "abono", monto })),
      truth: { matches: {}, findings: [] },
      saldoInicial: 0,
      bankName: "a7",
    });
    const result = await runPipeline(ds.cfdiFiles, { ...ds.bankCsv, kind: "csv" }, { rfc: USER_RFC, resolver });
    return { result, t: ds.txnIdByKey, ...porFolio(result) };
  }
  const porJson = <T,>(valor: T): T => JSON.parse(JSON.stringify(valor));

  describe("A7: recuperar la suma desplazada por una factura con mejor evidencia", () => {
    describe.each([
      { caso: "lista exhaustiva", relleno: [] as Factura[] },
      { caso: "búsqueda truncada", relleno: RELLENO },
    ])("$caso", ({ relleno }) => {
      const serieB = relleno.map(([folio]) => folio);

      it("T1 conserva $400 + $600 cuando A102 se confirma para T2", async () => {
        for (const invertir of [false, true])
          for (const copia of [<T,>(x: T) => x, porJson]) {
            const { result, t, ids, folios } = await mesSolar([...SOLO_FOLIO, ...relleno], FACT, { invertir });
            const inicial = copia(result);
            integro(inicial);
            expect(inicial.matches).toEqual([]);
            // Mientras el folio citado está libre, la suma no se ofrece.
            expect(grupoDe(inicial, t.T1).opcionesPorTxn).toEqual({ [t.T1]: [ids("A102")] });
            rechaza({ ...inicial, review: inicial.review.map((r) => ({ ...r, eventIds: inicial.events.map((e) => e.id) })) }, grupoDe(inicial, t.T1).id, [{ txnId: t.T1, eventIds: ids("A100", "A101") }], "COMBINACION_NO_PERMITIDA");

            const uno = copia(confirmar(inicial, grupoDe(inicial, t.T2).id, [{ txnId: t.T2, eventIds: ids("A102") }]));
            integro(uno);
            expect(uno.matches).toHaveLength(1);
            expect(uno.matches[0]).toMatchObject({ txnId: t.T2, eventIds: ids("A102"), method: "humano" });
            expect(uno.review).toHaveLength(1);
            const [resto] = uno.review;
            expect(resto).toMatchObject({ txnIds: [t.T1], motivo: FOLIO_ASIGNADO });
            expect(resto.opcionesPorTxn![t.T1].map(folios)).toEqual([["A100", "A101"]]);
            expect(resto.busquedasTruncadas?.map((b) => folios(b.eventIds))).toEqual(relleno.length ? [["A100", "A101"]] : undefined);
            expect(uno.findings.map((f) => f.code)).toEqual(serieB.map(() => "CFDI_SIN_PAGO"));
            expect(porFolio(uno).sinPago()).toEqual(serieB);

            const suma = confirmar(uno, resto.id, [{ txnId: t.T1, eventIds: ids("A101", "A100") }]);
            integro(suma);
            expect(new Set(suma.matches.flatMap((m) => m.eventIds)).size).toBe(3);
            expect(suma.resumen).toMatchObject({ conciliados: 2, porRevisar: 0, montoConciliado: 2000, hallazgos: serieB.length });
            expect(porFolio(suma).sinPago()).toEqual(serieB);

            const ninguna = confirmar(uno, resto.id, [{ txnId: t.T1, eventIds: [] }]);
            integro(ninguna);
            expect(ninguna.resumen).toMatchObject({ conciliados: 1, porRevisar: 0, montoConciliado: 1000, montoSinSoporte: 1000 });
            expect(ninguna.findings.filter((f) => f.code === "INGRESO_SIN_CFDI").map((f) => f.txnId)).toEqual([t.T1]);
            expect(porFolio(ninguna).sinPago()).toEqual(["A100", "A101", ...serieB]);
          }
      });

      it("no la recupera si sus facturas también se asignaron", async () => {
        const { result, t, ids } = await mesSolar([...SOLO_FOLIO, ...relleno], [...FACT, ["T3", 1000, ""]]);
        const uno = confirmar(result, grupoDe(result, t.T3).id, [{ txnId: t.T3, eventIds: ids("A100", "A101") }]);
        integro(uno);
        const dos = confirmar(uno, grupoDe(uno, t.T2).id, [{ txnId: t.T2, eventIds: ids("A102") }]);
        integro(dos);
        expect(dos.review).toEqual([]);
        expect(dos.findings.filter((f) => f.code === "INGRESO_SIN_CFDI").map((f) => f.txnId)).toEqual([t.T1]);
      });

      it("respeta «ninguna» de T1 aunque después se libere la suma", async () => {
        const { result, t, ids } = await mesSolar([...SOLO_FOLIO, ...relleno], FACT);
        const uno = confirmar(result, grupoDe(result, t.T1).id, [{ txnId: t.T1, eventIds: [] }]);
        const dos = confirmar(uno, grupoDe(uno, t.T2).id, [{ txnId: t.T2, eventIds: ids("A102") }]);
        integro(dos);
        expect(dos.review).toEqual([]);
      });

      // Ambos citan A102, pero solo uno trae el concepto de esa factura.
      it("la recupera también si la IA asigna la factura citada por ambos", async () => {
        const facturas: Factura[] = [["A100", 400], ["A101", 600], ["A102", 1000, "Licencias"], ...relleno];
        for (const invertir of [false, true]) {
          let consultas = 0;
          const resolver: Resolver = async (g) => {
            consultas++;
            const p = g.pairs.find((x) => g.txns.find((tx) => tx.id === x.txnId)!.descripcion.endsWith("LICENCIAS"))!;
            return [{ txnId: p.txnId, eventId: p.eventId, confidence: 1, razon: "x" }];
          };
          const { result, t, ids, sinPago } = await mesSolar(facturas, [["T1", 1000, " FACT A102"], ["T2", 1000, " FACT A102 LICENCIAS"]], { invertir, resolver });
          integro(result);
          expect(consultas).toBe(1);
          expect(result.matches.map((m) => [m.txnId, m.eventIds, m.method])).toEqual([[t.T2, ids("A102"), "llm"]]);
          expect(result.review).toHaveLength(1);
          expect(result.review[0]).toMatchObject({ txnIds: [t.T1], motivo: FOLIO_ASIGNADO });
          expect(result.review[0].sugerencia).toBeUndefined();
          expect(sinPago()).toEqual(serieB);
        }
      });

      it("«URGENTE» no decide cuál de los dos paga la factura citada, y la suma se recupera al confirmar", async () => {
        for (const invertir of [false, true])
          for (const elegido of ["T1", "T2"] as const) {
            const resolver: Resolver = async (g) => g.pairs.filter((p) => g.txns.find((x) => x.id === p.txnId)!.descripcion.endsWith("URGENTE") === (elegido === "T2")).map((p) => ({ txnId: p.txnId, eventId: p.eventId, confidence: 1, razon: "URGENTE" }));
            const { result, t, ids } = await mesSolar([...SOLO_FOLIO, ...relleno], [["T1", 1000, " FACT A102"], ["T2", 1000, " FACT A102 URGENTE"]], { invertir, resolver });
            integro(result);
            expect(result.matches).toEqual([]);
            expect(result.review.flatMap((r) => r.txnIds).sort()).toEqual([t.T1, t.T2].sort());
            for (const r of result.review) expect(r.opcionesPorTxn).toEqual({ [r.txnIds[0]]: [ids("A102")] });
            expect(result.review.flatMap((r) => r.sugerencias ?? [])).toMatchObject([{ txnId: t[elegido], sinEvidencia: true }]);

            const otro = elegido === "T1" ? "T2" : "T1";
            const uno = confirmar(result, grupoDe(result, t[elegido]).id, [{ txnId: t[elegido], eventIds: ids("A102") }]);
            integro(uno);
            expect(grupoDe(uno, t[otro]).motivo).toBe(FOLIO_ASIGNADO);
            const dos = confirmar(uno, grupoDe(uno, t[otro]).id, [{ txnId: t[otro], eventIds: ids("A100", "A101") }]);
            integro(dos);
            expect(dos.resumen).toMatchObject({ conciliados: 2, porRevisar: 0 });
          }
      });

      it("si ambos citan el folio, la persona puede dar a uno la factura y al otro la suma", async () => {
        const { result, t, ids } = await mesSolar([...SOLO_FOLIO, ...relleno], [["T1", 1000, " FACT A102"], ["T2", 1000, " FACT A102"]]);
        integro(result);
        for (const [x, y] of [["T1", "T2"], ["T2", "T1"]]) {
          const uno = confirmar(result, grupoDe(result, t[x]).id, [{ txnId: t[x], eventIds: ids("A102") }]);
          const dos = confirmar(uno, grupoDe(uno, t[y]).id, [{ txnId: t[y], eventIds: ids("A100", "A101") }]);
          integro(dos);
          expect(dos.resumen).toMatchObject({ conciliados: 2, porRevisar: 0, montoConciliado: 2000 });
        }
      });
    });

    it("no recupera sumas de una contraparte que la descripción contradice", async () => {
      const PENINSULAR = { rfc: "GSP200115MN3", nombre: "GRUPO SOLAR PENINSULAR SA DE CV" };
      const ds = assembleDataset({
        invoices: ([["A100", 400, SOLAR], ["A101", 600, SOLAR], ["P1", 1000, PENINSULAR]] as const).map(([folio, total, contraparte]) => ({ key: folio, folio, fecha: FECHA, direccion: "ingreso", contraparte, concepto: "Servicio", total, metodoPago: "PUE", formaPago: "03" })),
        pagos: [],
        txns: ["T1", "T2"].map((key) => ({ key, fecha: FECHA, descripcion: "SPEI RECIBIDO GRUPO SOLAR PENINSULAR", tipo: "abono", monto: 1000 })),
        truth: { matches: {}, findings: [] },
        saldoInicial: 0,
        bankName: "a7-identidad",
      });
      const result = await runPipeline(ds.cfdiFiles, { ...ds.bankCsv, kind: "csv" }, { rfc: USER_RFC });
      const { ids } = porFolio(result);
      const { T1, T2 } = ds.txnIdByKey;
      const item = grupoDe(result, T1);
      const fin = confirmar(result, item.id, item.txnIds.map((id) => ({ txnId: id, eventIds: id === T1 ? ids("P1") : [] })));
      expect(fin.review.flatMap((r) => r.opcionesPorTxn?.[T2] ?? [])).toEqual([]);
      expect(JSON.stringify(result.review)).not.toContain(ids("A100")[0]);
    });

    it("los motivos nuevos tienen traducción", () => {
      for (const motivo of [FOLIO_ASIGNADO, "La factura con mejor evidencia ya se asignó a otro movimiento; confirma la combinación que queda o elige ninguna"]) expect(translateMotivo(motivo, "en")).not.toBe(motivo);
    });
  });

  describe("A8: sugerencias vigentes de la IA", () => {
    // Solo T2 → A101 tiene evidencia: comparten el concepto.
    const FACTURAS: Factura[] = [["A101", 1000, "Licencias"], ["A102", 1020]];
    const ABONOS: Abono[] = [["T1", 1003, ""], ["T2", 1010, " LICENCIAS"], ["T3", 1017, ""]];
    /** Propone pares por importe del abono y folio, con la confianza dada. */
    const propone = (...pares: [monto: number, folio: string, confidence: number][]): Resolver => async (g) =>
      pares.map(([monto, folio, confidence]) => ({ txnId: g.txns.find((x) => x.monto === monto)!.id, eventId: g.events.find((e) => e.folio === folio)?.id ?? "inventado", confidence, razon: `razón · ${folio}` }));

    it("omite la decisión ya aplicada y la conserva en la conciliación", async () => {
      for (const invertir of [false, true]) {
        const { result, t, ids } = await mesSolar(FACTURAS, ABONOS, { invertir, resolver: propone([1010, "A101", 1]) });
        expect(result.review.map((r) => r.txnIds)).toEqual([[t.T3]]);
        expect(result.review[0]).not.toHaveProperty("sugerencia");
        expect(result.review[0]).not.toHaveProperty("sugerencias");
        expect(result.matches[0]).toMatchObject({ txnId: t.T2, eventIds: ids("A101") });
        expect(result.matches[0].razones).toContain("IA: razón · A101");
      }
    });

    it("conserva solo las propuestas pendientes, disponibles y autorizadas", async () => {
      // T3 → A102 sigue vigente; T3 → A101 no está autorizada, T1 → A101 ya no está libre y una es inventada.
      const { result, t, ids } = await mesSolar(FACTURAS, ABONOS, { resolver: propone([1010, "A101", 1], [1017, "A102", 0.6], [1017, "A101", 0.5], [1003, "A101", 0.4], [1017, "X", 0.3]) });
      expect(result.review).toHaveLength(1);
      expect(result.review[0].sugerencias).toEqual([{ txnId: t.T3, eventId: ids("A102")[0], confianza: 0.6, razon: "razón · A102" }]);
      expect(result.review[0].sugerencia).toBe(`${t.T3} → ${ids("A102")[0]} (60 %): razón · A102`);
    });

    it("tras una confirmación humana quedan solo las que siguen valiendo", async () => {
      const { result, t, ids } = await mesSolar(FACTURAS, ABONOS, { resolver: propone([1003, "A101", 0.6], [1010, "A101", 0.6], [1017, "A102", 0.6]) });
      const [grupo] = result.review;
      expect(grupo.sugerencias).toHaveLength(3);
      // Un grupo aparte que consume A101.
      const aparte = porJson({ ...result, txns: [...result.txns, { ...result.txns[0], id: "otro", monto: 1000 }], review: [...result.review, { id: "aparte", motivo: "", txnIds: ["otro"], eventIds: ids("A101"), opcionesPorTxn: { otro: [ids("A101")] } }] });
      const uno = confirmar(aparte, "aparte", [{ txnId: "otro", eventIds: ids("A101") }]);
      integro(uno);
      expect([...uno.review[0].txnIds].sort()).toEqual([t.T2, t.T3].sort());
      expect(uno.review[0].sugerencias).toEqual([expect.objectContaining({ txnId: t.T3, eventId: ids("A102")[0] })]);
      expect(uno.review[0].sugerencia).toBe(`${t.T3} → ${ids("A102")[0]} (60 %): razón · A102`);
      // Lo que ya decía la traza no se toca.
      expect(uno.trace.slice(0, aparte.trace.length)).toEqual(aparte.trace);
    });
  });

  it("al reducirse las opciones, el motivo deja de hablar de un empate y se descarta la sugerencia de la IA", async () => {
    const { result, txn, ids } = await mesTruncado({ candidatas: 4, abonos: DOS });
    const conSugerencia = { ...result, review: result.review.map((r) => ({ ...r, sugerencia: "x" })) };
    const uno = confirmar(conSugerencia, grupoDe(result, txn("T1")).id, [{ txnId: txn("T1"), eventIds: ids(...PRIMERA) }]);
    expect(uno.review[0].motivo).toBe("Parte de las facturas candidatas ya se asignó; confirma entre las opciones que quedan");
    expect(translateMotivo(uno.review[0].motivo, "en")).not.toBe(uno.review[0].motivo);
    expect(uno.review[0].sugerencia).toBeUndefined();
  });

  it("conserva la advertencia de identidad aunque cambien las opciones", async () => {
    const { result, txn, ids } = await mesTruncado({ candidatas: 4, abonos: DOS });
    const motivo = "La descripción nombra a otra contraparte; confirma a quién corresponde el pago";
    const uno = confirmar({ ...result, review: result.review.map((r) => ({ ...r, motivo })) }, grupoDe(result, txn("T1")).id, [{ txnId: txn("T1"), eventIds: ids(...PRIMERA) }]);
    expect(uno.review[0].motivo).toBe(motivo);
  });

  it("la interfaz recibe candidatos y sugerencias por movimiento", async () => {
    for (const candidatas of [14, 15]) {
      const { result, txn, folios } = await mesTruncado({ candidatas, abonos: DOS });
      const item = grupoDe(result, txn("T1"));
      expect(folios(candidatosDe(item, txn("T1")))).toEqual([...PRIMERA, ...SEGUNDA]);
      expect(candidatosDe(item, txn("T2"))).toEqual([]);
      expect(sugerenciasDe(item, txn("T1"))).toHaveLength(candidatas > 14 ? 1 : 0);
    }
    const historico: ReviewItem = { id: "h", motivo: "", txnIds: ["t1"], eventIds: ["a", "b"] };
    expect(candidatosDe(historico, "t1")).toEqual(["a", "b"]);
    expect(sugerenciasDe(historico, "t1")).toEqual([]);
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
