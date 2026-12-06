import { beforeAll, describe, expect, it } from "vitest";
import { translateAgent, translateReason, translateStep, translateTraceDetail } from "../../i18n/analysis";
import { evaluate } from "../evaluate";
import { MEMORIA_VACIA } from "../memoria";
import { runPipeline } from "../pipeline";
import { aplicarRevision, validarRevision, type DecisionHumana } from "../revision";
import { buildSampleDataset } from "../sample";
import type { PaymentEvent, ReconciliationResult } from "../types";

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
