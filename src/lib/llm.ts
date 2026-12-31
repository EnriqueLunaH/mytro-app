// Agentes con IA: extractor de estados de cuenta y resolutor de empates.
// No dependen de un proveedor: piden JSON con esquema a un LlmProvider (Claude o Gemini).
// Toda salida del modelo pasa por un esquema Zod y por verificaciones deterministas
// (cadena de saldos, ids válidos, umbral de confianza) antes de usarse.

import { z } from "zod";
import { addUsage, ensureTime, errorSeguro, type LlmProvider, type Turn, type Usage } from "./ai";
import { MAX_TOKENS_CLASICO } from "./ai/limites";
import { noDeadline, type Deadline } from "./deadline";
import { confianzaValida } from "./evidencia";
import { pick, type Idioma } from "./idioma";
import type { BankExtraction, BankExtractor, BankInput, ProgresoExtraccion } from "./pipeline";
import type { AmbiguousGroup, Resolver, ResolverDecision } from "./reconcile";
import { compararLecturas, conservarEvidencia, verificarSaldos, type EvidenciaSaldos } from "./saldos";
import type { BankTxn, EstadisticasResolutor } from "./types";

export { getProvider, llmAvailable, LlmError } from "./ai";

// ---------------------------------------------------------------------------
// Extractor bancario
// ---------------------------------------------------------------------------

export const StatementSchema = z.object({
  saldoInicial: z.number().nullable().describe("Saldo anterior / inicial del periodo, si aparece"),
  saldoFinal: z.number().nullable().describe("Saldo final del periodo, si aparece"),
  movimientos: z.array(
    z.object({
      fecha: z.string().describe("Fecha en formato AAAA-MM-DD"),
      descripcion: z.string().describe("Descripción tal como aparece en el estado de cuenta"),
      cargo: z.number().nullable().describe("Retiro / cargo en pesos, positivo; null si es abono"),
      abono: z.number().nullable().describe("Depósito / abono en pesos, positivo; null si es cargo"),
      saldo: z.number().nullable().describe("Saldo después del movimiento, si aparece"),
    }),
  ),
});

const EXTRACT_SYSTEM = `Eres el agente extractor de un sistema de conciliación contable para contribuyentes mexicanos.
Recibes un estado de cuenta bancario (PDF o texto copiado de un PDF) y devuelves TODOS los movimientos del detalle, en el orden en que aparecen.
- Copia la descripción literal (sin traducir ni resumir).
- Convierte fechas como "05-NOV" o "05/11" a AAAA-MM-DD usando el periodo del estado de cuenta.
- Montos en pesos como números positivos, sin comas ni signo. Un movimiento tiene cargo o abono, nunca ambos.
- Ignora encabezados, resúmenes, totales, pies de página y números de página.
- Si un dato no aparece, usa null. No inventes movimientos.`;

function toTxns(parsed: z.infer<typeof StatementSchema>): BankTxn[] {
  return parsed.movimientos
    .filter((m) => (m.cargo ?? 0) > 0 || (m.abono ?? 0) > 0)
    .map((m, i) => ({
      id: `txn-${String(i + 1).padStart(3, "0")}`,
      fecha: m.fecha,
      descripcion: m.descripcion.trim(),
      tipo: (m.cargo ?? 0) > 0 ? ("cargo" as const) : ("abono" as const),
      monto: Math.round(((m.cargo ?? 0) > 0 ? m.cargo! : m.abono!) * 100) / 100,
      saldo: m.saldo ?? undefined,
    }));
}

/** Segundo intento de extracción solo si queda al menos este tiempo. */
const MIN_RETRY_MS = 30_000;

/** Crea el extractor bancario atado a un proveedor y a un plazo (uno por petición). */
export function createExtractor(provider: LlmProvider, deadline: Deadline = noDeadline(), idioma: Idioma = "es"): BankExtractor {
  return async (input: BankInput, progreso: ProgresoExtraccion = {}): Promise<BankExtraction> => {
    const doc: Turn["parts"][number] =
      input.kind === "pdf" ? { type: "pdf", base64: input.content } : { type: "text", text: `<estado_de_cuenta archivo="${input.name}">\n${input.content}\n</estado_de_cuenta>` };
    const turns: Turn[] = [{ role: "user", parts: [doc, { type: "text", text: "Extrae los movimientos de este estado de cuenta." }] }];
    let usage: Usage | undefined;
    let previa: EvidenciaSaldos | undefined;

    for (let intento = 1; ; intento++) {
      const res = await provider.generate({ system: EXTRACT_SYSTEM, turns, schema: StatementSchema, effort: "low", maxTokens: 16000, deadline, idioma });
      usage = addUsage(usage, res.usage);
      progreso.llm = usage;

      const leida: EvidenciaSaldos = { txns: toTxns(res.data), saldoInicial: res.data.saldoInicial ?? undefined, saldoFinal: res.data.saldoFinal ?? undefined };
      const evidencia = previa ? conservarEvidencia(previa, leida) : leida;
      const { ok, filas, cierre } = verificarSaldos(evidencia);

      // Se entrega si no hay contradicción, si ya se autocorrigió una vez o si no queda tiempo:
      // el pipeline repite la misma verificación y se detiene si la discrepancia persiste.
      if (ok || intento === 2 || deadline.remaining() < MIN_RETRY_MS) {
        return { ...evidencia, intentos: intento, llm: usage, ...(previa ? { relectura: compararLecturas(previa, evidencia) } : {}) };
      }
      previa = evidencia;

      // Autocorrección: le decimos exactamente dónde no cuadran los saldos.
      const problemas = [
        ...filas.rupturas.map(({ indice: i }) => `- Movimiento #${i + 1} ("${evidencia.txns[i].descripcion}", ${evidencia.txns[i].fecha}): el saldo no coincide con el saldo anterior ± el monto.`),
        ...(cierre.estado === "descuadre"
          ? [`- Según los saldos y movimientos extraídos el saldo final sería ${(cierre.esperado! / 100).toFixed(2)}, pero el declarado es ${(cierre.declarado! / 100).toFixed(2)}: falta o sobra algún movimiento.`]
          : []),
      ].join("\n");
      turns.push(
        { role: "assistant", parts: [{ type: "text", text: JSON.stringify(res.data) }] },
        { role: "user", parts: [{ type: "text", text: `La verificación de saldos falló:\n${problemas}\nRevisa el documento otra vez y devuelve la lista completa corregida.` }] },
      );
    }
  };
}

// ---------------------------------------------------------------------------
// Resolutor de empates
// ---------------------------------------------------------------------------

/** La razón la escribe el modelo: en el idioma pedido. En español el esquema es el original. */
function decisionsSchema(idioma: Idioma) {
  return z.object({
    decisiones: z.array(
      z.object({
        txnId: z.string(),
        eventId: z.string(),
        confianza: z.number().describe(pick(idioma, "De 0 a 1: qué tan seguro estás de esta pareja", "From 0 to 1: how sure you are of this pair")),
        razon: z.string().describe(pick(idioma, "Una frase en español con la evidencia concreta", "One sentence in English with the concrete evidence")),
      }),
    ),
  });
}

const RESOLVE_SYSTEM = `Eres el agente resolutor de un sistema de conciliación contable mexicano.
Las reglas automáticas encontraron un empate: varios movimientos bancarios y varias facturas (CFDI) son compatibles en monto y fecha.
Decide qué movimiento corresponde a qué factura usando la evidencia del texto: conceptos facturados, folios, referencias, meses mencionados y nombres.
- Solo puedes usar pares de la lista de candidatos.
- Cada movimiento y cada factura se usa a lo más una vez.
- Si la evidencia no distingue los casos, da una confianza baja (< 0.6): un humano lo revisará. Es mejor no decidir que adivinar.`;

/**
 * Crea un resolutor con su propio contador de tokens y plazo (uno por ejecución del pipeline). `stats()` sigue el
 * orden en que se pidieron los grupos y solo trae lo observado: el proveedor no dice cuántas veces reintentó.
 */
export function createResolver(
  provider: LlmProvider,
  deadline: Deadline = noDeadline(),
  idioma: Idioma = "es",
): { resolver: Resolver; usage: () => Usage | undefined; stats: () => EstadisticasResolutor[] } {
  let usage: Usage | undefined;
  const grupos: EstadisticasResolutor[] = [];
  const schema = decisionsSchema(idioma);
  const system = idioma === "en" ? `${RESOLVE_SYSTEM}\nWrite the "razon" field in English.` : RESOLVE_SYSTEM;
  const resolver: Resolver = async (g: AmbiguousGroup): Promise<ResolverDecision[]> => {
    const payload = {
      movimientos: g.txns.map((t) => ({ txnId: t.id, fecha: t.fecha, tipo: t.tipo, monto: t.monto, descripcion: t.descripcion })),
      facturas: g.events.map((e) => ({ eventId: e.id, tipo: e.kind, folio: e.folio, fecha: e.fecha, monto: e.monto, contraparte: e.contraparteNombre, concepto: e.concepto })),
      candidatos: g.pairs.map((p) => ({ txnId: p.txnId, eventId: p.eventId, puntajeReglas: p.score, razones: p.razones })),
    };
    const datos: EstadisticasResolutor = { propuestas: { emitidas: 0, confianzaInvalida: 0, entregadas: 0 }, tokens: null };
    grupos.push(datos);
    try {
      ensureTime(deadline, idioma);
    } catch (e) {
      // No llegó a consultarse: el consumo se conoce y es cero.
      Object.assign(datos, { llamadas: 0, tokens: { entrada: 0, salida: 0 } });
      throw e;
    }
    const res = await provider
      .generate({
        system,
        turns: [{ role: "user", parts: [{ type: "text", text: JSON.stringify(payload, null, 2) }] }],
        schema,
        effort: "medium",
        maxTokens: MAX_TOKENS_CLASICO,
        deadline,
        idioma,
      })
      .catch((e: unknown) => {
        throw errorSeguro(e, idioma);
      });
    const { model, inputTokens, outputTokens, fallback, sinInformar } = res.usage;
    datos.modelo = model;
    // Si contestó el respaldo, el principal falló antes y no se sabe cuánto consumió.
    if (fallback) Object.assign(datos, { respaldo: true, llamadasSinConsumo: 1 });
    if (!sinInformar) {
      datos.tokens = { entrada: inputTokens, salida: outputTokens };
      usage = addUsage(usage, res.usage);
    }
    // Una confianza fuera de [0, 1] no significa nada: se descarta la propuesta en vez de recortarla.
    const validas = res.data.decisiones.filter((d) => confianzaValida(d.confianza));
    datos.propuestas = { emitidas: res.data.decisiones.length, confianzaInvalida: res.data.decisiones.length - validas.length, entregadas: validas.length };
    return validas.map((d) => ({ txnId: d.txnId, eventId: d.eventId, confidence: d.confianza, razon: d.razon }));
  };
  return { resolver, usage: () => usage, stats: () => structuredClone(grupos) };
}
