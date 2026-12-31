// Orquestador: ejecuta los agentes en orden y deja una traza de cada paso.

import { audit } from "./audit";
import { checkBalanceChain, parseBankCsv } from "./bank-csv";
import { CfdiParseError, inferTaxpayerRfc, parseCfdi } from "./cfdi";
import { crearIndiceFacturas } from "./facturas-relacionadas";
import { pick, type Idioma } from "./idioma";
import { enConflicto, type MemoriaAlias } from "./memoria";
import { buildContrapartes, buildPaymentEvents, reconcile, type Resolver } from "./reconcile";
import { calcularResumen } from "./resumen";
import { verificarSaldos, type CambiosRelectura, type EvidenciaSaldos, type VerificacionSaldos } from "./saldos";
import { etapaResolutor } from "./traza-resolutor";
import type { AgentName, Cfdi, EstadisticasResolutor, ReconciliationResult, SeleccionMotor, TraceEvent } from "./types";

export interface BankInput {
  name: string;
  /** Texto del CSV / TXT, o base64 si es PDF. */
  content: string;
  kind: "csv" | "text" | "pdf";
}

/** Movimientos y saldos impresos (`EvidenciaSaldos`) que devuelve el extractor. */
export interface BankExtraction extends EvidenciaSaldos {
  intentos: number;
  llm?: TraceEvent["llm"];
  /** Qué cambió el segundo intento respecto del primero. Ausente si hubo uno solo. */
  relectura?: CambiosRelectura;
}

/**
 * Lo escribe el extractor después de cada respuesta del modelo. Si una llamada posterior falla, el error original
 * se propaga intacto y aquí queda el consumo que sí se conoce.
 */
export interface ProgresoExtraccion {
  llm?: TraceEvent["llm"];
}

export type BankExtractor = (input: BankInput, progreso?: ProgresoExtraccion) => Promise<BankExtraction>;

export interface PipelineOptions {
  rfc?: string;
  /** Idioma de los errores y avisos que devuelve el pipeline (español por defecto). */
  idioma?: Idioma;
  /** Extractor con IA para PDF/texto. Si falta, solo se aceptan CSV. */
  extractor?: BankExtractor;
  /** Resolutor de empates con IA. Si falta, los empates van a revisión humana. */
  resolver?: Resolver;
  memoria?: MemoriaAlias;
  /** Tokens que gastó el resolutor (para la traza). */
  resolverUsage?: () => TraceEvent["llm"];
  /** Lo que observó el resolutor en cada grupo, en el orden en que se le pidieron. */
  resolverStats?: () => EstadisticasResolutor[];
  /** Qué motor se pidió y si `resolver` lo es. Con ella la traza explica también por qué no se ejecutó. */
  motor?: SeleccionMotor;
  /** Reloj monotónico en milisegundos con el que se miden las etapas. */
  reloj?: () => number;
  /** Para mostrar en la UI qué modelo se usó (o null si no hay IA). */
  llmModel?: string | null;
  /** Avisos del orquestador (límites de uso, archivos omitidos) que van al inicio de la traza. */
  notes?: { step: string; detail: string; status?: TraceEvent["status"] }[];
}

/** Falló una llamada posterior a la primera extracción: `cause` es el error del proveedor y `llm`, el consumo conocido. */
class ReintentoError extends Error {
  constructor(
    message: string,
    public llm: TraceEvent["llm"],
    cause: unknown,
  ) {
    super(message, { cause });
  }
}

class Tracer {
  events: TraceEvent[] = [];
  constructor(private readonly reloj: () => number) {}
  /** `msAparte`: tiempo que se atribuye a otra etapa, para que la suma de la traza no lo cuente dos veces. */
  async run<T>(agent: AgentName, step: string, fn: () => Promise<{ value: T; detail: string; status?: TraceEvent["status"]; llm?: TraceEvent["llm"]; msAparte?: number }>): Promise<T> {
    const t0 = this.reloj();
    try {
      const r = await fn();
      this.events.push({ agent, step, detail: r.detail, status: r.status ?? "ok", ms: Math.max(0, Math.round(this.reloj() - t0 - (r.msAparte ?? 0))), llm: r.llm });
      return r.value;
    } catch (e) {
      this.events.push({ agent, step, detail: (e as Error).message, status: "error", ms: Math.round(this.reloj() - t0), ...(e instanceof ReintentoError ? { llm: e.llm, consumoParcial: true as const } : {}) });
      throw e;
    }
  }
  note(agent: AgentName, step: string, detail: string, status: TraceEvent["status"] = "ok") {
    this.events.push({ agent, step, detail, status, ms: 0 });
  }
}

export class PipelineError extends Error {
  constructor(
    message: string,
    public trace: TraceEvent[],
    /** Error original, con su clase (por ejemplo, LlmError). */
    cause?: unknown,
  ) {
    super(message, { cause });
  }
}

const pesos = (centavos: number) => `$${(Math.abs(centavos) / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/** Error para la persona: solo diferencias e intentos, sin descripciones ni saldos del documento. */
function mensajeDescuadre({ filas, cierre, desaparecidos }: VerificacionSaldos, intentos: number, idioma: Idioma): string {
  const es: string[] = [];
  const en: string[] = [];
  if (cierre.estado === "descuadre") {
    const d = pesos(cierre.diferencia!);
    es.push(`el saldo final declarado difiere en ${d} de lo que explican los movimientos extraídos`);
    en.push(`the declared closing balance is off by ${d} from what the extracted movements explain`);
  }
  if (filas.estado === "descuadre") {
    const diferencias = [...filas.rupturas.map((r) => r.diferencia), ...filas.pendientes];
    const d = pesos(Math.max(...diferencias.map(Math.abs)));
    es.push(`${diferencias.length} saldo(s) por fila no se explican con sus movimientos (diferencia máxima de ${d})`);
    en.push(`${diferencias.length} row balance(s) are not explained by their movements (largest difference ${d})`);
  }
  // Perder un movimiento no demuestra una diferencia de dinero: solo se dice que no cuadra si algo no cuadra.
  const descuadra = es.length > 0;
  if (desaparecidos) {
    es.push(`${desaparecidos} movimiento(s) de la primera lectura no aparecen en la segunda y ningún dato independiente respalda su eliminación`);
    en.push(`${desaparecidos} movement(s) from the first reading are missing from the second one, and no independent data supports removing them`);
  }
  return pick(
    idioma,
    `${descuadra ? "El estado de cuenta no cuadra y no se generó el reporte" : "La lectura del estado de cuenta no es confiable y no se generó el reporte"}: ${es.join("; ")}. Se hicieron ${intentos} intento(s) de extracción. Revisa que el documento esté completo y sea legible y vuelve a intentarlo, o sube el CSV del banco.`,
    `${descuadra ? "The bank statement does not add up" : "The reading of the bank statement is not reliable"}, so no report was generated: ${en.join("; ")}. Extraction was attempted ${intentos} time(s). Check that the document is complete and legible and try again, or upload the bank's CSV.`,
  );
}

/** Detalle de la traza: qué se comprobó y qué no se pudo comprobar (traducido en src/i18n/analysis.ts). */
function detalleSaldos({ filas, cierre }: VerificacionSaldos, { txns, saldoInicial, saldoFinal }: EvidenciaSaldos): { detail: string; status: TraceEvent["status"] } {
  const porFila = filas.estado === "omitida" ? "omitidos, no hay saldos suficientes para contrastar" : `${filas.contrastadas.length} de ${txns.length} filas contrastadas, todas cuadran`;
  const falta = saldoInicial == null ? (saldoFinal == null ? "faltan los saldos inicial y final" : "falta el saldo inicial") : "falta el saldo final";
  const global = cierre.estado === "omitida" ? `omitido, ${falta}` : "cuadra";
  return {
    detail: `Saldos por fila: ${porFila}. Cierre global: ${global}`,
    // Sin cierre no se puede descartar que falten movimientos, aunque las filas cuadren.
    status: cierre.estado === "cuadra" ? "ok" : filas.estado === "omitida" ? "omitido" : "aviso",
  };
}

/** Qué cambió el segundo intento, sin mostrar los saldos (traducido en src/i18n/analysis.ts). */
function notaRelectura({ movimientos, saldoInicial, saldoFinal }: CambiosRelectura): { detail: string; status: TraceEvent["status"] } | null {
  if (!saldoInicial && !saldoFinal) return movimientos ? { detail: "El segundo intento agregó o corrigió movimientos sin cambiar los saldos inicial ni final", status: "ok" } : null;
  const ambos = saldoInicial && saldoFinal;
  const cuales = ambos ? "los saldos inicial y final" : saldoInicial ? "el saldo inicial" : "el saldo final";
  return {
    detail:
      `El segundo intento cambió ${cuales} ${movimientos ? "y también los movimientos" : "sin cambiar los movimientos"}: ` +
      `${ambos ? "se releyeron" : "se releyó"} durante la autocorrección. ${ambos ? "Compruébalos" : "Compruébalo"} contra el documento original`,
    status: "aviso",
  };
}

export async function runPipeline(cfdiFiles: { name: string; content: string }[], bank: BankInput, opts: PipelineOptions = {}): Promise<ReconciliationResult> {
  const reloj = opts.reloj ?? (() => performance.now());
  const tr = new Tracer(reloj);
  const idioma = opts.idioma ?? "es";
  for (const n of opts.notes ?? []) tr.note("Orquestador", n.step, n.detail, n.status ?? "aviso");
  try {
    // 1. Parser CFDI
    /** También los repetidos: un vínculo hacia un UUID duplicado no se puede verificar. */
    const leidos: Cfdi[] = [];
    const cfdis = await tr.run("Parser CFDI", "Leer XML timbrados", async () => {
      const ok: Cfdi[] = [];
      const errores: string[] = [];
      const vistos = new Set<string>();
      for (const f of cfdiFiles) {
        try {
          const c = parseCfdi(f.content, f.name, idioma);
          leidos.push(c);
          if (vistos.has(c.uuid)) {
            errores.push(pick(idioma, `${f.name}: UUID duplicado, se ignora`, `${f.name}: duplicate UUID, ignored`));
            continue;
          }
          vistos.add(c.uuid);
          ok.push(c);
        } catch (e) {
          errores.push(e instanceof CfdiParseError ? e.message : `${f.name}: ${(e as Error).message}`);
        }
      }
      if (!ok.length) throw new Error(pick(idioma, `Ningún CFDI válido. ${errores.join("; ")}`, `No valid CFDI. ${errores.join("; ")}`));
      const porTipo = ok.reduce<Record<string, number>>((acc, c) => ((acc[c.tipo] = (acc[c.tipo] ?? 0) + 1), acc), {});
      return {
        value: ok,
        detail: `${ok.length} CFDI válidos (${Object.entries(porTipo).map(([k, v]) => `${v} tipo ${k}`).join(", ")})${errores.length ? `; ${errores.length} con error: ${errores.join("; ")}` : ""}`,
        status: errores.length ? "aviso" : "ok",
      };
    });

    const rfc = (opts.rfc || inferTaxpayerRfc(cfdis)).toUpperCase();
    tr.note("Parser CFDI", "Identificar contribuyente", `RFC del contribuyente: ${rfc}${opts.rfc ? " (indicado)" : " (inferido: aparece en más CFDI)"}`);

    // 2. Extractor bancario
    const extraction = await tr.run("Extractor bancario", bank.kind === "csv" ? "Leer CSV del banco" : `Extraer movimientos de ${bank.kind === "pdf" ? "PDF" : "texto"} con IA`, async () => {
      if (bank.kind === "csv") {
        const txns = parseBankCsv(bank.content, idioma);
        return { value: { txns, intentos: 1 } as BankExtraction, detail: `${txns.length} movimientos leídos sin IA (formato tabular)` };
      }
      if (!opts.extractor)
        throw new Error(
          pick(
            idioma,
            "Para leer PDF o texto libre se necesita la IA (configura GEMINI_API_KEY o ANTHROPIC_API_KEY) o sube el estado de cuenta en CSV.",
            "Reading a PDF or free text needs AI (set GEMINI_API_KEY or ANTHROPIC_API_KEY), or upload the bank statement as CSV.",
          ),
        );
      const progreso: ProgresoExtraccion = {};
      const r = await opts.extractor(bank, progreso).catch((e: unknown) => {
        if (!progreso.llm) throw e;
        const motivo = (e as Error).message;
        throw new ReintentoError(
          pick(
            idioma,
            `Los saldos de la primera extracción no cuadraban y el reintento con IA falló: ${motivo}. No se generó el reporte. Vuelve a intentarlo o sube el CSV del banco. La traza muestra solo los tokens del primer intento; el consumo del segundo es desconocido.`,
            `The balances in the first extraction did not add up and the AI retry failed: ${motivo}. No report was generated. Try again or upload the bank's CSV. The trace shows only the tokens of the first attempt; the usage of the second one is unknown.`,
          ),
          progreso.llm,
          e,
        );
      });
      return { value: r, detail: `${r.txns.length} movimientos extraídos en ${r.intentos} intento(s), validados con esquema`, llm: r.llm };
    });
    const txns = extraction.txns;
    const nota = extraction.relectura && notaRelectura(extraction.relectura);
    // «Agregó o corrigió» sería engañoso si lo que hizo fue perder movimientos; el error siguiente lo explica.
    if (nota && (nota.status === "aviso" || !extraction.desaparecidos)) tr.note("Extractor bancario", "Revisar la autocorrección", nota.detail, nota.status);

    await tr.run("Extractor bancario", "Verificar cadena de saldos", async () => {
      if (bank.kind !== "csv") {
        // Conciliar un estado incompleto haría pasar por impagadas facturas que sí se cobraron.
        const v = verificarSaldos(extraction);
        if (!v.ok) throw new Error(mensajeDescuadre(v, extraction.intentos, idioma));
        return { value: null, ...detalleSaldos(v, extraction) };
      }
      const chk = checkBalanceChain(txns, extraction.saldoInicial);
      const conSaldo = txns.filter((t) => t.saldo != null).length;
      if (!conSaldo) return { value: null, detail: "El estado de cuenta no trae saldos; no se puede verificar", status: "omitido" };
      return chk.ok
        ? { value: null, detail: `Los ${conSaldo} saldos cuadran movimiento por movimiento` }
        : { value: null, detail: `La cadena de saldos se rompe en ${chk.breaks.length} fila(s): ${chk.breaks.map((i) => txns[i].id).join(", ")}`, status: "aviso" };
    });

    // 3. Conciliador
    const events = buildPaymentEvents(cfdis, rfc);
    tr.note("Conciliador", "Construir pagos esperados", `${events.length} pagos esperados en el banco (${events.filter((e) => e.kind === "PUE").length} PUE, ${events.filter((e) => e.kind === "PAGO").length} de complementos, ${events.filter((e) => e.kind === "PPD").length} PPD sin complemento)`);

    // Tiene datos privados: solo lo usa el motor, y el resolutor recibe la parte de su empate.
    const facturas = opts.resolver && crearIndiceFacturas(leidos, rfc);
    const rec = await tr.run("Conciliador", "Emparejar facturas ↔ movimientos", async () => {
      const r = await reconcile(events, txns, opts.resolver, opts.memoria, buildContrapartes(cfdis, rfc), { resolverStats: opts.resolverStats, reloj, facturas });
      return {
        value: r,
        msAparte: r.resolucionMs,
        detail: `${r.stats.exactos} por reglas, ${r.stats.sumas} por suma de facturas, ${r.stats.grupos} grupo(s) empatado(s) → ${r.stats.resueltosIa} resuelto(s) por IA, ${r.stats.aRevision} a revisión humana`,
      };
    });
    if (opts.memoria?.alias.length) {
      const memoria = opts.memoria;
      const conflictos = memoria.alias.filter((alias) => enConflicto(memoria, alias)).length;
      tr.note("Conciliador", "Usar memoria de alias", `${rec.stats.porAlias} conciliación(es) usaron un alias aprendido; ${memoria.alias.length} alias en memoria, ${conflictos} en conflicto`);
    }
    if (rec.stats.grupos || opts.motor) tr.events.push(etapaResolutor(rec, { motor: opts.motor, usage: opts.resolverUsage?.(), conStats: !!opts.resolverStats, modelo: opts.llmModel }));

    // 4. Auditor
    const findings = await tr.run("Auditor", "Aplicar reglas fiscales", async () => {
      const f = audit({ rfc, cfdis, txns, events, matches: rec.matches, review: rec.review });
      const altas = f.filter((x) => x.severidad === "alta").length;
      return { value: f, detail: `${f.length} hallazgo(s), ${altas} de severidad alta`, status: altas ? "aviso" : "ok" };
    });

    const meses = [...new Set(txns.map((t) => t.fecha.slice(0, 7)))].sort();

    return {
      rfcContribuyente: rfc,
      periodo: meses.length ? (meses.length === 1 ? meses[0] : `${meses[0]} – ${meses[meses.length - 1]}`) : "",
      cfdis,
      txns,
      events,
      matches: rec.matches,
      review: rec.review,
      findings,
      trace: tr.events,
      resumen: calcularResumen({
        cfdis,
        txns,
        events,
        matches: rec.matches,
        review: rec.review,
        findings,
        llmDisponible: !!opts.llmModel,
      }),
    };
  } catch (e) {
    throw new PipelineError((e as Error).message, tr.events, e instanceof ReintentoError ? e.cause : e);
  }
}
