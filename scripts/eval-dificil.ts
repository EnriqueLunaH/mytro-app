// Ablación en meses difíciles generados con semilla (src/lib/stress.ts).  Uso: npm run eval:dificil
//
// Por cada semilla y escala se genera un mes con respuesta correcta conocida y se miden:
//   reglas    - sin IA
//   ia-csv    - reglas + resolutor IA de empates
//   llm-solo  - ablación: un solo prompt con los XML crudos concilia y audita todo
// Las semillas dan varios meses distintos por escala, así que el resultado no depende de un caso.
//
//   MYTRO_STRESS_SEEDS=1,2,3      semillas (por defecto 1,2,3)
//   MYTRO_STRESS_ESCALAS=1,2,5    escalas: 1 ≈ 25 CFDI, 5 ≈ 125 CFDI (por defecto 1,2,5)
//   MYTRO_EVAL_MODELS=a,b         modelos a comparar (si no, el configurado)
//   MYTRO_EVAL_MODOS=ia-csv       modos con IA a medir (por defecto ia-csv,llm-solo); p. ej. solo el
//                                 híbrido cuando el prompt de la ablación no cabe en el límite de la API
//   MYTRO_EVAL_MERGE=1            conserva las corridas válidas del archivo anterior y solo mide
//                                 las que faltan o quedaron sin medir por cuota (ahorra cuota)
//
// Si la API responde 429 (cuota agotada) o 503 (saturada), la corrida queda "sin medir": no cuenta como falla
// del modelo ni entra en los promedios. Lo mismo si el resolutor de "ia-csv" no pudo
// responder por cuota o saturación, porque esa corrida ya no mide al resolutor.
//
// `npm run eval:dificil -- --check` (CI): solo reglas, no escribe nada y falla si las reglas
// afirman una sola conciliación falsa o mencionan un id que no existe.
//
// Las corridas de versiones distintas del evaluador no se promedian juntas (ver VERSION_EVALUADOR). Las anteriores a
// la versión 2 se conservan con sus cifras: no guardaron sus predicciones, así que no se pueden volver a puntuar.
//
// Escribe src/data/eval-dificil.json. Sin clave de IA mide solo "reglas" y conserva, con su
// fecha, las corridas con IA anteriores.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { LlmProvider } from "../src/lib/ai";
import { parseBankCsv } from "../src/lib/bank-csv";
import { reconcileWithLlmOnly } from "../src/lib/baseline";
import { evaluate, scorePrediction, VERSION_EVALUADOR, versionDelEvaluador, type EvalReport, type EvalReportActual } from "../src/lib/evaluate";
import { createResolver } from "../src/lib/llm";
import { runPipeline, type BankInput } from "../src/lib/pipeline";
import type { SampleDataset } from "../src/lib/sample";
import { buildStressDataset } from "../src/lib/stress";
import { cost, loadEnv, patient, providersToMeasure } from "./eval-common";

export interface Run {
  modo: "reglas" | "ia-csv" | "llm-solo";
  modelo: string | null;
  seed: number;
  escala: number;
  fecha: string;
  ms: number;
  tokens?: { input: number; output: number };
  costoUsd?: number;
  /** También en las corridas sin reporte. Ausente en las históricas. */
  versionEvaluador?: number;
  /** Falta si la corrida falló (p. ej. la salida no cumplió el esquema): eso también es un resultado. */
  reporte?: EvalReport;
  error?: string;
  /** La API rechazó la petición por cuota: la corrida no mide nada del modelo. */
  sinMedir?: boolean;
  /** Esperas por el límite de la API (429) durante la corrida: su tiempo no mide al modelo. */
  esperaMs?: number;
}

// 429 (cuota), 503 (servicio saturado) y 413 (la petición excede los tokens por minuto del plan,
// como en la capa gratis de Groq) son del servicio, no del modelo: la corrida no lo mide.
const isQuota = (msg: string) => /\b(413|429|503)\b|cuota|quota/i.test(msg);
const runKey = (r: Pick<Run, "modo" | "modelo" | "seed" | "escala">) => `${r.modo}|${r.modelo ?? ""}|${r.seed}|${r.escala}`;

const OUT = join(process.cwd(), "src", "data", "eval-dificil.json");
const list = (v: string | undefined, def: number[]) => (v ? v.split(",").map((x) => Number(x.trim())).filter((n) => Number.isFinite(n) && n > 0) : def);
const pct = (n: number) => `${(n * 100).toFixed(1)}%`;
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Reintenta una vez tras un minuto si la capa gratis responde 429 (cuota por minuto). */
async function withQuotaRetry<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (!/429|cuota/i.test((e as Error).message)) throw e;
    console.log("   (429: espero 65 s y reintento una vez)");
    await wait(65_000);
    return fn();
  }
}

function describe(ds: SampleDataset) {
  return {
    cfdi: ds.cfdiFiles.length,
    movimientos: parseBankCsv(ds.bankCsv.content).length,
    conciliacionesEsperadas: Object.keys(ds.truth.matches).length,
    hallazgosEsperados: ds.truth.findings.length,
  };
}

function print(run: Run) {
  const head = `${run.modo}${run.modelo ? `@${run.modelo}` : ""}`.padEnd(36) + ` s${run.seed} x${run.escala}`;
  if (!run.reporte) return console.log(`${head}  ${run.sinMedir ? "SIN MEDIR (cuota o API saturada)" : "ERROR"}: ${run.error}`);
  const r = run.reporte;
  console.log(
    `${head}  conc P=${pct(r.conciliacion.precision)} R=${pct(r.conciliacion.recall)} | hall P=${pct(r.hallazgos.precision)} R=${pct(r.hallazgos.recall)} | rev=${r.enRevision} | ids inv=${r.idsInventados} | ${(run.ms / 1000).toFixed(1)} s${run.tokens ? ` | ${run.tokens.input}+${run.tokens.output} tok` : ""}`,
  );
}

async function measure(ds: SampleDataset, seed: number, escala: number, modo: Run["modo"], provider: LlmProvider | null): Promise<Run> {
  const base = { modo, modelo: provider?.model ?? null, seed, escala, fecha: new Date().toISOString(), versionEvaluador: VERSION_EVALUADOR };
  const t0 = performance.now();
  const csv: BankInput = { name: ds.bankCsv.name, content: ds.bankCsv.content, kind: "csv" };
  try {
    if (modo === "llm-solo") {
      const out = await withQuotaRetry(() => reconcileWithLlmOnly(provider!, { rfc: ds.rfc, cfdiFiles: ds.cfdiFiles, txns: parseBankCsv(ds.bankCsv.content), maxTokens: 60_000 }));
      const tokens = { input: out.llm?.inputTokens ?? 0, output: out.llm?.outputTokens ?? 0 };
      return { ...base, ms: Math.round(performance.now() - t0), tokens, costoUsd: cost(provider!, tokens), reporte: scorePrediction(out.prediction, ds) };
    }
    // Con un límite de tokens por minuto bajo (Groq gratis), el resolutor espera ante un 429 en vez de
    // dejar el mes sin medir. Si esperó, su tiempo no mide al modelo y no entra en el promedio.
    const paciente = provider?.name === "compat" ? patient(provider) : null;
    const elapsed = () => Math.round(performance.now() - t0);
    const espera = () => (paciente?.waitedMs() ? { esperaMs: paciente.waitedMs() } : {});
    const r = provider ? createResolver(paciente ?? provider) : null;
    const result = await withQuotaRetry(() => runPipeline(ds.cfdiFiles, csv, r ? { resolver: r.resolver, resolverUsage: r.usage, llmModel: provider!.model } : {}));
    const failed = result.review.filter((x) => /falló/.test(x.motivo));
    for (const f of failed) console.log(`   ! ${f.motivo}`);
    const quota = failed.find((f) => isQuota(f.motivo));
    if (quota) return { ...base, ms: elapsed(), error: quota.motivo, sinMedir: true };
    const u = r?.usage();
    const tokens = provider ? { input: u?.inputTokens ?? 0, output: u?.outputTokens ?? 0 } : undefined;
    return { ...base, ms: elapsed(), ...espera(), tokens, costoUsd: provider && tokens ? cost(provider, tokens) : undefined, reporte: evaluate(result, ds) };
  } catch (e) {
    const msg = (e as Error).message;
    return { ...base, ms: Math.round(performance.now() - t0), error: msg, ...(isQuota(msg) ? { sinMedir: true } : {}) };
  }
}

const conTiempo = (runs: Run[]) => runs.filter((r) => !r.esperaMs);

const versionDe = (r: Run) => r.versionEvaluador ?? (r.reporte ? versionDelEvaluador(r.reporte) : 1);

/** Promedios por modo, modelo, escala y versión del evaluador (las corridas con error cuentan aparte). */
export function summarize(runs: Run[]) {
  const groups = new Map<string, Run[]>();
  for (const r of runs) {
    const k = `${r.modo}|${r.modelo ?? ""}|${r.escala}|${versionDe(r)}`;
    groups.set(k, [...(groups.get(k) ?? []), r]);
  }
  return [...groups.values()].map((g) => {
    const ok = g.filter((r) => r.reporte);
    const medidas = g.filter((r) => !r.sinMedir);
    const mean = (f: (r: EvalReport) => number) => (ok.length ? ok.reduce((s, r) => s + f(r.reporte!), 0) / ok.length : null);
    const sum = (f: (r: EvalReport) => number) => ok.reduce((s, r) => s + f(r.reporte!), 0);
    // Las corridas históricas no lo midieron: null, no cero.
    const movimientos = ok.map((r) => (r.reporte as Partial<EvalReportActual>).movimientosEnRevision ?? null);
    return {
      versionEvaluador: versionDe(g[0]),
      modo: g[0].modo,
      modelo: g[0].modelo,
      escala: g[0].escala,
      corridas: g.length,
      fallidas: medidas.length - ok.length,
      sinMedir: g.length - medidas.length,
      conciliacion: { precision: mean((r) => r.conciliacion.precision), recall: mean((r) => r.conciliacion.recall), falsas: sum((r) => r.conciliacion.fp) },
      hallazgos: { precision: mean((r) => r.hallazgos.precision), recall: mean((r) => r.hallazgos.recall), deMas: sum((r) => r.hallazgos.fp), faltantes: sum((r) => r.hallazgos.fn) },
      enRevision: sum((r) => r.enRevision),
      movimientosEnRevision: ok.length && movimientos.every((n) => n !== null) ? movimientos.reduce((s, n) => s + n, 0) : null,
      idsInventados: sum((r) => r.idsInventados),
      // Las corridas que esperaron por el límite de la API no miden la latencia del modelo.
      msPromedio: conTiempo(ok).length ? Math.round(conTiempo(ok).reduce((s, r) => s + r.ms, 0) / conTiempo(ok).length) : null,
      tokensPromedio: ok.length && ok[0].tokens ? Math.round(ok.reduce((s, r) => s + (r.tokens?.input ?? 0) + (r.tokens?.output ?? 0), 0) / ok.length) : null,
    };
  });
}

type Fila = ReturnType<typeof summarize>[number];

/**
 * La tabla de la app muestra una fila por modo, modelo y escala. Si una combinación se midió con varias versiones del
 * evaluador, `resumen` lleva la más reciente e `historico` las demás.
 */
export function separarVersiones(filas: Fila[]): { resumen: Fila[]; historico: Fila[] } {
  const superada = (f: Fila) => filas.some((o) => o.modo === f.modo && o.modelo === f.modelo && o.escala === f.escala && o.versionEvaluador > f.versionEvaluador);
  return { resumen: filas.filter((f) => !superada(f)), historico: filas.filter(superada) };
}

async function main() {
  loadEnv();
  const seeds = list(process.env.MYTRO_STRESS_SEEDS, [1, 2, 3]);
  const escalas = list(process.env.MYTRO_STRESS_ESCALAS, [1, 2, 5]);
  const modos = (process.env.MYTRO_EVAL_MODOS ?? "ia-csv,llm-solo").split(",").map((m) => m.trim());
  const check = process.argv.includes("--check");
  const providers = check ? [] : providersToMeasure();
  const runs: Run[] = [];
  const merge = process.env.MYTRO_EVAL_MERGE === "1" && !check && existsSync(OUT);
  const previous = merge ? (JSON.parse(readFileSync(OUT, "utf8")) as { runs: Run[] }).runs : [];
  const reusable = new Map(previous.filter((r) => r.modo !== "reglas" && !r.sinMedir).map((r) => [runKey(r), r]));
  const datasets: (ReturnType<typeof describe> & { seed: number; escala: number })[] = [];

  for (const escala of escalas)
    for (const seed of seeds) {
      const ds = buildStressDataset({ seed, escala });
      datasets.push({ seed, escala, ...describe(ds) });
      const add = async (modo: Run["modo"], p: LlmProvider | null) => {
        const prev = reusable.get(runKey({ modo, modelo: p?.model ?? null, seed, escala }));
        if (prev) {
          reusable.delete(runKey(prev));
          runs.push(prev);
          return console.log(`${`${modo}@${p!.model}`.padEnd(36)} s${seed} x${escala}  (se conserva la corrida del ${prev.fecha.slice(0, 10)}, evaluador v${versionDe(prev)})`);
        }
        const run = await measure(ds, seed, escala, modo, p);
        runs.push(run);
        print(run);
        if (run.reporte && (modo === "reglas" || process.env.MYTRO_EVAL_VERBOSE === "1")) for (const e of run.reporte.errores) console.log(`   · ${e}`);
      };
      await add("reglas", null);
      for (const p of providers) {
        if (modos.includes("ia-csv")) await add("ia-csv", p);
        if (modos.includes("llm-solo")) await add("llm-solo", p);
      }
    }

  if (check) {
    const bad = runs.filter((r) => !r.reporte || r.reporte.conciliacion.fp > 0 || r.reporte.idsInventados > 0);
    console.log(bad.length ? `FALLA: las reglas afirmaron conciliaciones falsas en ${bad.length} mes(es)` : `OK: 0 conciliaciones falsas en ${runs.length} meses difíciles`);
    process.exit(bad.length ? 1 : 0);
  }

  if (merge) {
    // Corridas de otros modelos que esta ejecución no tocó: se conservan, con su fecha.
    const measured = new Set(runs.map(runKey));
    runs.push(...previous.filter((r) => r.modo !== "reglas" && !measured.has(runKey(r)) && seeds.includes(r.seed) && escalas.includes(r.escala)));
  } else if (!providers.length && existsSync(OUT)) {
    const prev = JSON.parse(readFileSync(OUT, "utf8")) as { runs: Run[] };
    const kept = prev.runs.filter((r) => r.modo !== "reglas");
    runs.push(...kept);
    console.log(kept.length ? `(sin clave de IA: se conservan ${kept.length} corrida(s) con IA anteriores, con su fecha)` : "(sin clave de IA: se omiten los modos con IA)");
  }

  const { resumen, historico } = separarVersiones(summarize(runs));
  console.log("\nResumen (promedio sobre semillas):");
  for (const s of [...resumen, ...historico])
    console.log(
      `v${s.versionEvaluador} ${`${s.modo}${s.modelo ? `@${s.modelo}` : ""}`.padEnd(36)} x${s.escala}  conc P=${s.conciliacion.precision == null ? "—" : pct(s.conciliacion.precision)} R=${s.conciliacion.recall == null ? "—" : pct(s.conciliacion.recall)} falsas=${s.conciliacion.falsas} | hall P=${s.hallazgos.precision == null ? "—" : pct(s.hallazgos.precision)} R=${s.hallazgos.recall == null ? "—" : pct(s.hallazgos.recall)} | ids inv=${s.idsInventados} | fallidas=${s.fallidas}/${s.corridas}${s.sinMedir ? ` sin medir=${s.sinMedir}` : ""} | ${s.msPromedio == null ? "—" : `${(s.msPromedio / 1000).toFixed(1)} s`}`,
    );

  mkdirSync(join(process.cwd(), "src", "data"), { recursive: true });
  writeFileSync(OUT, JSON.stringify({ fecha: new Date().toISOString(), generador: "src/lib/stress.ts", semillas: seeds, escalas, datasets, resumen, ...(historico.length ? { resumenHistorico: historico } : {}), runs }, null, 2) + "\n");
  console.log(`Guardado en ${OUT}`);
}

// Solo al ejecutarlo directamente: importarlo no mide ni escribe nada.
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
