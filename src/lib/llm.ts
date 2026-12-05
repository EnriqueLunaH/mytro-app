// Agentes con IA (Claude): extractor de estados de cuenta y resolutor de empates.
// Toda salida del modelo pasa por un esquema Zod y por verificaciones deterministas
// (cadena de saldos, ids válidos, umbral de confianza) antes de usarse.

import Anthropic from "@anthropic-ai/sdk";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import { z } from "zod";
import { checkBalanceChain } from "./bank-csv";
import { noDeadline, type Deadline } from "./deadline";
import type { BankExtraction, BankExtractor, BankInput } from "./pipeline";
import type { AmbiguousGroup, Resolver, ResolverDecision } from "./reconcile";
import type { BankTxn, TraceEvent } from "./types";

export const MODEL = process.env.MYTRO_MODEL || "claude-opus-5-5";

/** Hay credenciales para la API de Claude (y no se desactivó la IA a propósito). */
export function llmAvailable(): boolean {
  if (process.env.MYTRO_DISABLE_LLM === "1") return false;
  return !!(process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN);
}

let client: Anthropic | null = null;
// El SDK reintenta 429, 5xx y errores de red con backoff; el plazo de cada petición
// (ver callOptions) corta también esos reintentos para no rebasar el límite del servidor.
export const getClient = () => (client ??= new Anthropic({ maxRetries: 2 }));

// Si el modelo principal rechaza una petición por sus clasificadores de seguridad,
// la API la reintenta en el modelo de respaldo recomendado (server-side fallback).
export const FALLBACK: { betas: Anthropic.Beta.AnthropicBeta[]; fallbacks: "default" } = { betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" };

export type Usage = NonNullable<TraceEvent["llm"]>;
export const addUsage = (acc: Usage | undefined, u: { input_tokens: number; output_tokens: number }): Usage => ({
  model: MODEL,
  inputTokens: (acc?.inputTokens ?? 0) + u.input_tokens,
  outputTokens: (acc?.outputTokens ?? 0) + u.output_tokens,
});

export class LlmError extends Error {}

/** Por debajo de esto no vale la pena empezar una llamada: no alcanzaría a terminar. */
const MIN_CALL_MS = 5_000;

/** Opciones de petición atadas al plazo: tiempo de espera = lo que queda, y señal de aborto. */
export function callOptions(deadline: Deadline): Anthropic.RequestOptions {
  const ms = deadline.remaining();
  if (ms < MIN_CALL_MS) throw new LlmError("no queda tiempo para consultar a la IA en esta petición");
  return { timeout: ms, signal: deadline.signal };
}

/** Traduce los errores del SDK a mensajes claros; el pipeline decide cómo degradar. */
export async function guarded<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof Anthropic.APIUserAbortError || e instanceof Anthropic.APIConnectionTimeoutError) throw new LlmError("se agotó el tiempo de la IA para esta petición");
    if (e instanceof Anthropic.RateLimitError) throw new LlmError("la API de Claude está limitando peticiones (429); intenta en unos minutos");
    if (e instanceof Anthropic.AuthenticationError) throw new LlmError("las credenciales de la API de Claude no son válidas");
    if (e instanceof Anthropic.APIError) throw new LlmError(`la API de Claude respondió con un error (${e.status ?? "sin conexión"})`);
    throw e;
  }
}

// ---------------------------------------------------------------------------
// Extractor bancario
// ---------------------------------------------------------------------------

const StatementSchema = z.object({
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

export function checkRefusal(r: { stop_reason: string | null }) {
  if (r.stop_reason === "refusal") throw new LlmError("el modelo rechazó la petición");
  if (r.stop_reason === "max_tokens") throw new LlmError("la respuesta se cortó por longitud (estado de cuenta demasiado largo)");
}

/** Segundo intento de extracción solo si queda al menos este tiempo. */
const MIN_RETRY_MS = 30_000;

/** Crea el extractor bancario atado a un plazo (uno por petición). */
export function createExtractor(deadline: Deadline = noDeadline()): BankExtractor {
  return async (input: BankInput): Promise<BankExtraction> => {
    const doc: Anthropic.Beta.BetaContentBlockParam =
      input.kind === "pdf"
        ? { type: "document", source: { type: "base64", media_type: "application/pdf", data: input.content } }
        : { type: "text", text: `<estado_de_cuenta archivo="${input.name}">\n${input.content}\n</estado_de_cuenta>` };

    const messages: Anthropic.Beta.BetaMessageParam[] = [{ role: "user", content: [doc, { type: "text", text: "Extrae los movimientos de este estado de cuenta." }] }];
    let usage: Usage | undefined;

    for (let intento = 1; ; intento++) {
      const res = await guarded(() =>
        getClient().beta.messages.parse(
          {
            model: MODEL,
            max_tokens: 16000,
            system: EXTRACT_SYSTEM,
            output_config: { effort: "low", format: betaZodOutputFormat(StatementSchema) },
            messages,
            ...FALLBACK,
          },
          callOptions(deadline),
        ),
      );
      usage = addUsage(usage, res.usage);
      checkRefusal(res);
      if (!res.parsed_output) throw new LlmError("la salida del modelo no cumplió el esquema");

      const txns = toTxns(res.parsed_output);
      const saldoInicial = res.parsed_output.saldoInicial ?? undefined;
      const chain = checkBalanceChain(txns, saldoInicial);
      const neto = txns.reduce((s, t) => s + (t.tipo === "abono" ? t.monto : -t.monto), 0);
      const { saldoFinal } = res.parsed_output;
      const totalOk = saldoInicial == null || saldoFinal == null || Math.abs(saldoInicial + neto - saldoFinal) < 0.015;

      // Se entrega tal cual si cuadra, si ya se autocorrigió una vez o si no queda tiempo:
      // la verificación de saldos del pipeline marcará en la traza las filas que no cuadran.
      if ((chain.ok && totalOk) || intento === 2 || deadline.remaining() < MIN_RETRY_MS) return { txns, saldoInicial, intentos: intento, llm: usage };

      // Autocorrección: le decimos exactamente dónde no cuadran los saldos.
      const problemas = [
        ...chain.breaks.map((i) => `- Movimiento #${i + 1} ("${txns[i].descripcion}", ${txns[i].fecha}): el saldo no coincide con el saldo anterior ± el monto.`),
        ...(totalOk ? [] : [`- Saldo inicial + abonos − cargos = ${(saldoInicial! + neto).toFixed(2)}, pero el saldo final es ${saldoFinal!.toFixed(2)}: falta o sobra algún movimiento.`]),
      ].join("\n");
      messages.push(
        { role: "assistant", content: res.content },
        { role: "user", content: `La verificación de saldos falló:\n${problemas}\nRevisa el documento otra vez y devuelve la lista completa corregida.` },
      );
    }
  };
}

// ---------------------------------------------------------------------------
// Resolutor de empates
// ---------------------------------------------------------------------------

const DecisionsSchema = z.object({
  decisiones: z.array(
    z.object({
      txnId: z.string(),
      eventId: z.string(),
      confianza: z.number().describe("De 0 a 1: qué tan seguro estás de esta pareja"),
      razon: z.string().describe("Una frase en español con la evidencia concreta"),
    }),
  ),
});

const RESOLVE_SYSTEM = `Eres el agente resolutor de un sistema de conciliación contable mexicano.
Las reglas automáticas encontraron un empate: varios movimientos bancarios y varias facturas (CFDI) son compatibles en monto y fecha.
Decide qué movimiento corresponde a qué factura usando la evidencia del texto: conceptos facturados, folios, referencias, meses mencionados y nombres.
- Solo puedes usar pares de la lista de candidatos.
- Cada movimiento y cada factura se usa a lo más una vez.
- Si la evidencia no distingue los casos, da una confianza baja (< 0.6): un humano lo revisará. Es mejor no decidir que adivinar.`;

/** Crea un resolutor con su propio contador de tokens y plazo (uno por ejecución del pipeline). */
export function createResolver(deadline: Deadline = noDeadline()): { resolver: Resolver; usage: () => Usage | undefined } {
  let usage: Usage | undefined;
  const resolver: Resolver = async (g: AmbiguousGroup): Promise<ResolverDecision[]> => {
    const payload = {
      movimientos: g.txns.map((t) => ({ txnId: t.id, fecha: t.fecha, tipo: t.tipo, monto: t.monto, descripcion: t.descripcion })),
      facturas: g.events.map((e) => ({ eventId: e.id, tipo: e.kind, folio: e.folio, fecha: e.fecha, monto: e.monto, contraparte: e.contraparteNombre, concepto: e.concepto })),
      candidatos: g.pairs.map((p) => ({ txnId: p.txnId, eventId: p.eventId, puntajeReglas: p.score, razones: p.razones })),
    };
    const res = await guarded(() =>
      getClient().beta.messages.parse(
        {
          model: MODEL,
          max_tokens: 8000,
          system: RESOLVE_SYSTEM,
          output_config: { effort: "medium", format: betaZodOutputFormat(DecisionsSchema) },
          messages: [{ role: "user", content: JSON.stringify(payload, null, 2) }],
          ...FALLBACK,
        },
        callOptions(deadline),
      ),
    );
    usage = addUsage(usage, res.usage);
    checkRefusal(res);
    if (!res.parsed_output) throw new LlmError("la salida del modelo no cumplió el esquema");
    return res.parsed_output.decisiones.map((d) => ({ txnId: d.txnId, eventId: d.eventId, confidence: Math.max(0, Math.min(1, d.confianza)), razon: d.razon }));
  };
  return { resolver, usage: () => usage };
}
