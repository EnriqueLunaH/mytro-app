import { beforeEach, describe, expect, it, vi } from "vitest";
import { POST } from "@/app/api/reconcile/route";
import { LlmError, type LlmProvider, type StructuredRequest } from "../ai";
import { audit, noRequiereCfdi } from "../audit";
import { checkBalanceChain, parseAmount, parseBankCsv, parseDate } from "../bank-csv";
import { CfdiParseError, inferTaxpayerRfc, parseCfdi } from "../cfdi";
import { createDeadline, type Deadline } from "../deadline";
import { evaluate } from "../evaluate";
import { createExtractor, getProvider } from "../llm";
import { PipelineError, runPipeline } from "../pipeline";
import { buildPaymentEvents, nameScore, reconcile, type Resolver } from "../reconcile";
import { buildSampleDataset, SALDO_INICIAL, USER_RFC } from "../sample";

// Espías que conservan la implementación real: permiten comprobar qué etapas se ejecutaron.
vi.mock("../audit", { spy: true });
vi.mock("../reconcile", { spy: true });
vi.mock("../llm", { spy: true });

const ds = buildSampleDataset();
const byName = (n: string) => ds.cfdiFiles.find((f) => f.name === n)!;

describe("Parser CFDI", () => {
  it("lee una factura PUE", () => {
    const c = parseCfdi(byName("F-A101.xml").content, "F-A101.xml");
    expect(c).toMatchObject({ tipo: "I", metodoPago: "PUE", total: 34800, folio: "A101", fecha: "2026-11-03" });
    expect(c.emisor.rfc).toBe(USER_RFC);
    expect(c.uuid).toBe(ds.uuidByKey["F-A101"]);
    expect(c.conceptos).toEqual(["Desarrollo de tablero de ventas"]);
  });

  it("lee un complemento de pago 2.0", () => {
    const c = parseCfdi(byName("P-A103.xml").content, "P-A103.xml");
    expect(c.tipo).toBe("P");
    expect(c.pagos).toHaveLength(1);
    expect(c.pagos[0]).toMatchObject({ fechaPago: "2026-11-25", monto: 23200 });
    expect(c.pagos[0].documentos[0].uuid).toBe(ds.uuidByKey["F-A103"]);
  });

  it("rechaza XML que no es CFDI o no está timbrado", () => {
    expect(() => parseCfdi("<foo/>", "x.xml")).toThrow(CfdiParseError);
    const sinTimbre = byName("F-A101.xml").content.replace(/<tfd:TimbreFiscalDigital[^>]*\/>/, "");
    expect(() => parseCfdi(sinTimbre, "x.xml")).toThrow(/sin TimbreFiscalDigital/);
  });

  it("infiere el RFC del contribuyente", () => {
    const cfdis = ds.cfdiFiles.map((f) => parseCfdi(f.content, f.name));
    expect(inferTaxpayerRfc(cfdis)).toBe(USER_RFC);
  });
});

describe("Lector CSV", () => {
  it("lee montos y fechas mexicanas", () => {
    expect(parseAmount("$1,234.56")).toBe(1234.56);
    expect(parseAmount("(500.00)")).toBe(-500);
    expect(parseDate("05/11/2026")).toBe("2026-11-05");
    expect(parseDate("2026-11-05")).toBe("2026-11-05");
  });

  it("lee el estado de cuenta y la cadena de saldos cuadra", () => {
    const txns = parseBankCsv(ds.bankCsv.content);
    expect(txns).toHaveLength(19);
    expect(txns[1]).toMatchObject({ id: "txn-002", tipo: "abono", monto: 34800, fecha: "2026-11-05" });
    expect(checkBalanceChain(txns, SALDO_INICIAL).ok).toBe(true);
  });

  it("detecta un movimiento mal extraído por la cadena de saldos", () => {
    const txns = parseBankCsv(ds.bankCsv.content);
    txns[4] = { ...txns[4], monto: txns[4].monto + 100 };
    expect(checkBalanceChain(txns, SALDO_INICIAL)).toEqual({ ok: false, breaks: [4] });
  });

  it("acepta CSV con punto y coma e importe con signo", () => {
    const txns = parseBankCsv("Fecha;Concepto;Importe\n01/11/2026;PAGO CLIENTE;1.500,00\n02/11/2026;RENTA;-800\n".replace("1.500,00", "1500.00"));
    expect(txns.map((t) => [t.tipo, t.monto])).toEqual([
      ["abono", 1500],
      ["cargo", 800],
    ]);
  });
});

describe("Conciliador", () => {
  const cfdis = ds.cfdiFiles.map((f) => parseCfdi(f.content, f.name));
  const txns = parseBankCsv(ds.bankCsv.content);
  const events = buildPaymentEvents(cfdis, USER_RFC);

  it("no espera en el banco facturas pagadas en efectivo ni PPD cubiertas por complemento", () => {
    const sources = events.map((e) => e.sourceUuid);
    expect(sources).not.toContain(ds.uuidByKey["G-PAPEL"]);
    expect(sources).not.toContain(ds.uuidByKey["F-A103"]);
    expect(events.find((e) => e.sourceUuid === ds.uuidByKey["F-A104"])?.kind).toBe("PPD");
  });

  it("reconoce nombres abreviados en la descripción", () => {
    expect(nameScore("SERVICIOS INTEGRALES DEL BAJIO SC", "", "SPEI RECIBIDO SERV INTEGRALES BAJIO")).toBeGreaterThanOrEqual(0.5);
    expect(nameScore("INMOBILIARIA ROMA SA DE CV", "", "COMPRA TDC LA CASONA REST")).toBe(0);
  });

  it("sin IA: concilia lo seguro y manda los empates a revisión", async () => {
    const r = await reconcile(events, txns);
    expect(r.stats.sumas).toBe(1);
    expect(r.review).toHaveLength(1);
    expect(r.review[0].txnIds.sort()).toEqual([ds.txnIdByKey.T09, ds.txnIdByKey.T10].sort());
  });

  it("con IA: acepta solo decisiones con confianza suficiente y pares válidos", async () => {
    const ev105 = events.find((e) => e.folio === "A105")!.id;
    const ev106 = events.find((e) => e.folio === "A106")!.id;
    const resolver: Resolver = async () => [
      { txnId: ds.txnIdByKey.T09, eventId: ev106, confidence: 0.92, razon: "LICENCIAS NOV" },
      { txnId: ds.txnIdByKey.T10, eventId: ev105, confidence: 0.5, razon: "poco seguro" },
      { txnId: "txn-999", eventId: ev105, confidence: 0.99, razon: "id inventado" },
    ];
    const r = await reconcile(events, txns, resolver);
    const llm = r.matches.filter((m) => m.method === "llm");
    expect(llm).toHaveLength(1);
    expect(llm[0]).toMatchObject({ txnId: ds.txnIdByKey.T09, eventIds: [ev106] });
    expect(r.review).toHaveLength(1);
    expect(r.review[0].txnIds).toEqual([ds.txnIdByKey.T10]);
  });

  it("si la IA falla, nada se pierde: todo va a revisión", async () => {
    const r = await reconcile(events, txns, async () => {
      throw new Error("timeout");
    });
    expect(r.review[0].motivo).toMatch(/falló \(timeout\)/);
  });
});

describe("Auditor", () => {
  it("no pide factura de comisiones, retiros ni pagos de tarjeta", () => {
    const t = (descripcion: string) => ({ id: "x", fecha: "2026-11-01", descripcion, tipo: "cargo" as const, monto: 1 });
    expect(noRequiereCfdi(t("COMISION MANEJO DE CUENTA"))).toBeTruthy();
    expect(noRequiereCfdi(t("RETIRO CAJERO AUTOMATICO"))).toBeTruthy();
    expect(noRequiereCfdi(t("PAGO TARJETA DE CREDITO"))).toBeTruthy();
    expect(noRequiereCfdi(t("SPEI ENVIADO JUAN PEREZ"))).toBeNull();
  });

  it("marca PUE pagada en otro mes", () => {
    const cfdis = [parseCfdi(byName("F-A102.xml").content, "a.xml")];
    const events = buildPaymentEvents(cfdis, USER_RFC);
    const txns = [{ id: "t1", fecha: "2026-12-03", descripcion: "SPEI RECIBIDO BAJIO", tipo: "abono" as const, monto: 11600 }];
    const f = audit({ rfc: USER_RFC, cfdis, txns, events, matches: [{ txnId: "t1", eventIds: [events[0].id], method: "exacto", confidence: 0.9, diferencia: 0, razones: [] }], review: [] });
    expect(f.map((x) => x.code)).toContain("PUE_PAGADO_OTRO_MES");
  });
});

describe("Pipeline completo contra la respuesta correcta", () => {
  it("sin IA: 100 % de precisión, los empates quedan en revisión", async () => {
    const result = await runPipeline(ds.cfdiFiles, { name: ds.bankCsv.name, content: ds.bankCsv.content, kind: "csv" });
    const rep = evaluate(result, ds);
    expect(rep.conciliacion.precision).toBe(1);
    expect(rep.conciliacion.tp).toBe(11);
    expect(rep.conciliacion.fn).toBe(2);
    expect(rep.hallazgos.precision).toBe(1);
    expect(rep.hallazgos.recall).toBe(1);
    expect(rep.enRevision).toBe(1);
    expect(result.trace.every((t) => t.status !== "error")).toBe(true);
  });

  it("con un resolutor perfecto: 100 % de precisión y de cobertura", async () => {
    const resolver: Resolver = async (g) =>
      g.txns.map((t) => {
        const concepto = t.descripcion.includes("LICENCIAS") ? "Licencias" : "Soporte";
        const ev = g.events.find((e) => e.concepto.startsWith(concepto))!;
        return { txnId: t.id, eventId: ev.id, confidence: 0.9, razon: "concepto" };
      });
    const result = await runPipeline(ds.cfdiFiles, { name: "x.csv", content: ds.bankCsv.content, kind: "csv" }, { resolver, llmModel: "test" });
    const rep = evaluate(result, ds);
    expect(rep.errores).toEqual([]);
    expect(rep.conciliacion.recall).toBe(1);
  });

  it("PDF o texto sin IA da un error claro", async () => {
    await expect(runPipeline(ds.cfdiFiles, { name: "x.txt", content: ds.bankText.content, kind: "text" })).rejects.toThrow(/GEMINI_API_KEY/);
  });
});

// ---------------------------------------------------------------------------
// Integridad del estado bancario (texto y PDF)
// ---------------------------------------------------------------------------

type Fila = [abono: number | null, cargo: number | null, saldo: number | null];
const estado = (saldoInicial: number | null, saldoFinal: number | null, ...filas: Fila[]) => ({
  saldoInicial,
  saldoFinal,
  movimientos: filas.map(([abono, cargo, saldo], i) => ({ fecha: `2026-11-0${i + 1}`, descripcion: `SPEI CONFIDENCIAL ${i + 1}`, abono, cargo, saldo })),
});

/** $1,000 + $500 = $1,500, pero el documento declara $1,800: faltan $300 por explicar. */
const DESCUADRE = estado(1000, 1800, [500, null, 1500]);
const CORREGIDO = estado(1000, 1800, [500, null, 1500], [300, null, 1800]);
const SIN_CIERRE = estado(1000, null, [500, null, 1500]);

/** A: 1000 + 300 = 1300; B: + 500 = 1800; C: − 200 debería dar 1600, no `saldoC`. Sin cierre declarado. */
const abc = (saldoC: number) => estado(1000, null, [300, null, 1300], [500, null, 1800], [null, 200, saldoC]);
const SOLO_AB = estado(1000, null, [300, null, 1300], [500, null, 1800]);
const CIERRE_RELEIDO = estado(1000, 1500, [500, null, 1500]);

/** El primer abono no cuadra por $100; el segundo sí cuadra. La corrección pierde el segundo. */
const DOS_ABONOS = estado(1000, null, [500, null, 1400], [300, null, 1700]);
const PIERDE_B = estado(1000, null, [400, null, 1400]);
/** Faltan $300 en el cierre; la segunda lectura elimina el otro abono y ajusta el cierre. */
const CIERRE_2100 = estado(1000, 2100, [500, null, 1500], [300, null, 1800]);

/** Proveedor simulado: responde en orden y repite la última respuesta; si es un Error, lo lanza. */
function proveedor(...respuestas: unknown[]) {
  const generate = vi.fn(async (req: StructuredRequest<unknown>) => {
    const r = respuestas[Math.min(generate.mock.calls.length, respuestas.length) - 1];
    if (r instanceof Error) throw r;
    return { data: req.schema.parse(r), usage: { model: "fake", inputTokens: 10, outputTokens: 5 } };
  });
  return { name: "gemini", model: "fake", generate } as unknown as LlmProvider & { generate: typeof generate };
}

const plazo = (ms: number): Deadline => createDeadline(ms, () => 0);

function correr(p: LlmProvider, { idioma = "es" as "es" | "en", ms = 60_000, kind = "text" as "text" | "pdf" } = {}) {
  const resolver = vi.fn<Resolver>(async () => []);
  const promesa = runPipeline(ds.cfdiFiles, { name: "banco.txt", content: "CONTENIDO SECRETO", kind }, { extractor: createExtractor(p, plazo(ms), idioma), resolver, llmModel: "fake", idioma });
  return { promesa, resolver };
}

async function errorDe(promesa: Promise<unknown>): Promise<PipelineError> {
  const e = await promesa.then(
    () => null,
    (x: unknown) => x,
  );
  expect(e, "el pipeline emitió un reporte").toBeInstanceOf(PipelineError);
  return e as PipelineError;
}

describe("Un estado bancario que no cuadra no produce reporte", () => {
  beforeEach(() => vi.clearAllMocks());

  it.each([
    ["dos extracciones con la misma discrepancia", [DESCUADRE, DESCUADRE], 60_000, 2],
    ["una sola extracción con 29 segundos restantes", [DESCUADRE], 29_000, 1],
    ["la segunda extracción solo omite el cierre", [DESCUADRE, SIN_CIERRE], 60_000, 2],
  ])("%s", async (_caso, respuestas, ms, intentos) => {
    const p = proveedor(...respuestas);
    const { promesa, resolver } = correr(p, { ms });
    const e = await errorDe(promesa);
    expect(p.generate).toHaveBeenCalledTimes(intentos);
    expect(e.message).toContain("$300.00");
    expect(e.message).toContain(`${intentos} intento(s)`);
    expect(e.trace.at(-1)).toMatchObject({ agent: "Extractor bancario", step: "Verificar cadena de saldos", status: "error" });
    // Los tokens de todos los intentos siguen en la traza aunque no haya reporte.
    expect(e.trace.find((t) => t.llm)?.llm).toMatchObject({ inputTokens: 10 * intentos, outputTokens: 5 * intentos });
    expect(buildPaymentEvents).not.toHaveBeenCalled();
    expect(reconcile).not.toHaveBeenCalled();
    expect(resolver).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
  });

  it("el PDF sigue la misma regla y el error no revela datos del documento", async () => {
    const e = await errorDe(correr(proveedor(DESCUADRE), { kind: "pdf" }).promesa);
    const salida = JSON.stringify([e.message, e.trace]);
    expect(salida).toContain("$300.00");
    expect(salida).not.toMatch(/CONFIDENCIAL|SECRETO|1,?[058]00/);
  });

  it("una fila que no cuadra bloquea aunque el cierre global sea correcto", async () => {
    const e = await errorDe(correr(proveedor(estado(1000, 1500, [500, null, 1400]))).promesa);
    expect(e.message).toMatch(/1 saldo\(s\) por fila.*\$100\.00/);
    expect(e.message).not.toMatch(/saldo final declarado/);
    expect(reconcile).not.toHaveBeenCalled();
  });

  it("borrar los saldos por fila en el segundo intento no borra la discrepancia", async () => {
    const e = await errorDe(correr(proveedor(estado(1000, 1500, [500, null, 1400]), estado(1000, 1500, [500, null, null]))).promesa);
    expect(e.message).toContain("$100.00");
    expect(e.message).toContain("2 intento(s)");
  });

  it.each([
    ["con el cierre declarado", CORREGIDO],
    ["aunque la corrección omita ambos extremos", { ...CORREGIDO, saldoInicial: null, saldoFinal: null }],
  ])("si el segundo intento agrega el abono faltante hay reporte %s", async (_caso, segunda) => {
    const r = await correr(proveedor(DESCUADRE, segunda)).promesa;
    expect(r.txns).toHaveLength(2);
    expect(r.trace.find((t) => t.llm)?.llm).toMatchObject({ inputTokens: 20, outputTokens: 10 });
    expect(r.trace.find((t) => t.step === "Verificar cadena de saldos")).toMatchObject({ status: "ok", detail: expect.stringMatching(/2 de 2 filas.*Cierre global: cuadra/) });
    expect(reconcile).toHaveBeenCalledOnce();
    expect(audit).toHaveBeenCalledOnce();
  });

  it.each([
    ["saldo inicial cero sin saldos intermedios", estado(0, 500, [500, null, null]), "ok", /omitidos.*Cierre global: cuadra/],
    ["sin saldos ni extremos", estado(null, null, [500, null, null]), "omitido", /omitidos.*Cierre global: omitido/],
    ["filas correctas sin cierre", estado(1000, null, [500, null, 1500], [1, null, null]), "aviso", /1 de 2 filas.*Cierre global: omitido, falta el saldo final/],
  ])("%s: continúa en un intento y dice qué se comprobó", async (_caso, respuesta, status, detalle) => {
    const p = proveedor(respuesta);
    const r = await correr(p).promesa;
    expect(p.generate).toHaveBeenCalledOnce();
    expect(r.trace.find((t) => t.step === "Verificar cadena de saldos")).toMatchObject({ status, detail: expect.stringMatching(detalle) });
    expect(audit).toHaveBeenCalledOnce();
  });

  it.each([
    [1300, "$300.00"],
    [1301, "$299.00"],
  ])("eliminar un movimiento con saldo %d no resuelve su discrepancia, aunque otro comparta ese saldo", async (saldoC, diferencia) => {
    const p = proveedor(abc(saldoC), SOLO_AB);
    const { promesa, resolver } = correr(p);
    const e = await errorDe(promesa);
    expect(e.message).toContain(diferencia);
    expect(e.message).toContain("2 intento(s)");
    expect(p.generate).toHaveBeenCalledTimes(2);
    expect(buildPaymentEvents).not.toHaveBeenCalled();
    expect(reconcile).not.toHaveBeenCalled();
    expect(resolver).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
  });

  const REEMPLAZO = { ...PIERDE_B, movimientos: [...PIERDE_B.movimientos, { fecha: "2026-11-02", descripcion: "SPEI CONFIDENCIAL OTRO", abono: 50, cargo: null, saldo: 1450 }] };
  it.each([
    ["corrige otra fila", DOS_ABONOS, PIERDE_B],
    ["agrega otro movimiento y mantiene el número de filas", DOS_ABONOS, REEMPLAZO],
    ["ajusta el cierre a lo que quedó", CIERRE_2100, CIERRE_RELEIDO],
  ])("bloquea si el segundo intento pierde un movimiento que cuadraba y %s", async (_caso, primera, segunda) => {
    const p = proveedor(primera, segunda);
    const { promesa, resolver } = correr(p);
    const e = await errorDe(promesa);
    expect(e.message).toMatch(/1 movimiento\(s\) de la primera lectura.*2 intento\(s\).*CSV del banco/);
    // No hay diferencia monetaria demostrable: no se inventa ninguna.
    expect(JSON.stringify([e.message, e.trace])).not.toMatch(/\$|no cuadra|agregó o corrigió|CONFIDENCIAL|SECRETO/);
    expect(p.generate).toHaveBeenCalledTimes(2);
    expect(e.trace.find((x) => x.llm)?.llm).toMatchObject({ inputTokens: 20, outputTokens: 10 });
    expect(e.trace.at(-1)).toMatchObject({ step: "Verificar cadena de saldos", status: "error" });
    expect(buildPaymentEvents).not.toHaveBeenCalled();
    expect(reconcile).not.toHaveBeenCalled();
    expect(resolver).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
  });

  it("acepta quitar una copia real y corregir un importe sin perder filas", async () => {
    const copia = { ...SOLO_AB, movimientos: [...SOLO_AB.movimientos, SOLO_AB.movimientos[1]] };
    expect((await correr(proveedor(copia, SOLO_AB)).promesa).txns).toHaveLength(2);
    expect((await correr(proveedor(DOS_ABONOS, estado(1000, null, [400, null, 1400], [300, null, 1700]))).promesa).txns).toHaveLength(2);
  });

  it.each([
    ["movimientos", CORREGIDO, "ok", /agregó o corrigió movimientos.*sin cambiar los saldos/],
    ["cierre", CIERRE_RELEIDO, "aviso", /cambió el saldo final.*sin cambiar los movimientos.*documento original/],
    ["saldo inicial", estado(1300, 1800, [500, null, 1800]), "aviso", /cambió el saldo inicial.*sin cambiar los movimientos.*documento original/],
    ["ambos elementos", estado(1000, 1700, [500, null, 1500], [200, null, 1700]), "aviso", /cambió el saldo final y también los movimientos.*documento original/],
  ])("la traza distingue una autocorrección de %s", async (_caso, segunda, status, detalle) => {
    const r = await correr(proveedor(DESCUADRE, segunda)).promesa;
    const nota = r.trace.find((t) => t.step === "Revisar la autocorrección")!;
    expect(nota).toMatchObject({ agent: "Extractor bancario", status, detail: expect.stringMatching(detalle) });
    expect(nota.detail).not.toMatch(/\d|CONFIDENCIAL|SECRETO/);
  });

  it("no avisa de saldos releídos sin reintento, dentro de la tolerancia o si solo se omitieron", async () => {
    const sinNota = await correr(proveedor(CORREGIDO)).promesa;
    expect(sinNota.trace.some((t) => t.step === "Revisar la autocorrección")).toBe(false);
    for (const saldoFinal of [1800.01, null]) {
      const r = await correr(proveedor(DESCUADRE, { ...CORREGIDO, saldoFinal })).promesa;
      expect(r.trace.find((t) => t.step === "Revisar la autocorrección")?.status).toBe("ok");
    }
  });

  it("si el reintento falla conserva el error, el consumo conocido y no hace más llamadas", async () => {
    const fallo = new LlmError("cuota agotada (429)");
    const p = proveedor(DESCUADRE, fallo);
    const { promesa, resolver } = correr(p);
    const e = await errorDe(promesa);
    expect(e.cause).toBe(fallo);
    expect(e.message).toMatch(/reintento.*falló.*cuota agotada \(429\)/);
    expect(p.generate).toHaveBeenCalledTimes(2);
    expect(e.trace.at(-1)).toMatchObject({ step: "Extraer movimientos de texto con IA", status: "error", detail: e.message });
    expect(e.trace.at(-1)!.llm).toEqual({ model: "fake", inputTokens: 10, outputTokens: 5 });
    expect(e.trace.at(-1)!.consumoParcial).toBe(true);
    expect(e.message).toMatch(/solo.*tokens del primer intento.*segundo.*desconocido/);
    expect(reconcile).not.toHaveBeenCalled();
    expect(resolver).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
  });

  it("si falla la primera llamada no habla de reintento ni inventa consumo", async () => {
    const fallo = new LlmError("cuota agotada (429)");
    const e = await errorDe(correr(proveedor(fallo)).promesa);
    expect(e.message).toBe(fallo.message);
    expect(e.cause).toBe(fallo);
    expect(e.trace.at(-1)!.llm).toBeUndefined();
    expect(e.trace.at(-1)!.consumoParcial).toBeUndefined();
  });

  it("un CSV con saltos de saldo conserva su aviso y produce reporte", async () => {
    const csv = "Fecha,Concepto,Cargo,Abono,Saldo\n01/11/2026,A,,500,1500\n02/11/2026,B,,100,1900\n";
    const r = await runPipeline(ds.cfdiFiles, { name: "x.csv", content: csv, kind: "csv" });
    expect(r.trace.find((t) => t.step === "Verificar cadena de saldos")).toMatchObject({ status: "aviso", detail: "La cadena de saldos se rompe en 1 fila(s): txn-002" });
  });
});

describe("POST /api/reconcile con un estado de cuenta en texto", () => {
  beforeEach(() => vi.clearAllMocks());

  function peticion(ip: string, idioma?: "en") {
    const form = new FormData();
    form.append("cfdi", new File([byName("F-A101.xml").content], "F-A101.xml", { type: "text/xml" }));
    form.append("banco", new File(["CONTENIDO SECRETO"], "banco.txt", { type: "text/plain" }));
    if (idioma) form.append("idioma", idioma);
    return new Request("http://localhost/api/reconcile", { method: "POST", body: form, headers: { "x-forwarded-for": ip } });
  }

  it.each([
    ["es", undefined, "10.0.6.1", /no cuadra.*\$300\.00.*2 intento\(s\)/],
    ["en", "en" as const, "10.0.6.2", /does not add up.*\$300\.00.*2 time\(s\)/],
  ])("responde 422 con traza y sin reporte (%s)", async (_idioma, idioma, ip, mensaje) => {
    const p = proveedor(DESCUADRE);
    vi.mocked(getProvider).mockReturnValueOnce(p);
    const res = await POST(peticion(ip, idioma));
    const body = await res.json();
    expect(res.status).toBe(422);
    expect(Object.keys(body).sort()).toEqual(["error", "trace"]);
    expect(body.error).toMatch(mensaje);
    expect(body.trace.at(-1)).toMatchObject({ step: "Verificar cadena de saldos", status: "error", detail: body.error });
    expect(JSON.stringify(body)).not.toMatch(/CONFIDENCIAL|SECRETO/);
    expect(p.generate).toHaveBeenCalledTimes(2);
    expect(reconcile).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
  });

  it("responde 422 si el movimiento con la discrepancia solo desaparece", async () => {
    vi.mocked(getProvider).mockReturnValueOnce(proveedor(abc(1300), SOLO_AB));
    const res = await POST(peticion("10.0.6.4"));
    const body = await res.json();
    expect(res.status).toBe(422);
    expect(body.result).toBeUndefined();
    expect(body.error).toMatch(/\$300\.00.*2 intento\(s\)/);
    expect(reconcile).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
  });

  it.each([
    ["es", undefined, "10.0.6.7", DOS_ABONOS, PIERDE_B, /1 movimiento\(s\) de la primera lectura/],
    ["en", "en" as const, "10.0.6.8", CIERRE_2100, CIERRE_RELEIDO, /1 movement\(s\) from the first reading.*bank's CSV/],
  ])("responde 422 si se pierde un movimiento observado (%s)", async (_idioma, idioma, ip, primera, segunda, mensaje) => {
    vi.mocked(getProvider).mockReturnValueOnce(proveedor(primera, segunda));
    const res = await POST(peticion(ip, idioma));
    const body = await res.json();
    expect(res.status).toBe(422);
    expect(body.error).toMatch(mensaje);
    expect(body.error).not.toMatch(/\$|CONFIDENCIAL/);
    expect(reconcile).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
  });

  it("responde 200 con advertencia si se releyó el cierre", async () => {
    vi.mocked(getProvider).mockReturnValueOnce(proveedor(DESCUADRE, CIERRE_RELEIDO));
    const res = await POST(peticion("10.0.6.5"));
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.result.trace).toContainEqual(expect.objectContaining({ step: "Revisar la autocorrección", status: "aviso" }));
  });

  it("responde 422 con el consumo del primer intento si falla el reintento", async () => {
    vi.mocked(getProvider).mockReturnValueOnce(proveedor(DESCUADRE, new LlmError("quota (429)")));
    const res = await POST(peticion("10.0.6.6", "en"));
    const body = await res.json();
    expect(res.status).toBe(422);
    expect(Object.keys(body).sort()).toEqual(["error", "trace"]);
    expect(body.error).toMatch(/retry.*failed.*quota \(429\)/);
    expect(body.error).toMatch(/only.*first attempt.*second.*unknown/);
    expect(body.trace.at(-1)).toMatchObject({ status: "error", llm: { inputTokens: 10, outputTokens: 5 }, consumoParcial: true });
  });

  it("responde 200 con reporte cuando la autocorrección cuadra", async () => {
    vi.mocked(getProvider).mockReturnValueOnce(proveedor(DESCUADRE, CORREGIDO));
    const res = await POST(peticion("10.0.6.3"));
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.result.txns).toHaveLength(2);
    expect(body.result.trace.some((t: { status: string }) => t.status === "error")).toBe(false);
  });
});
