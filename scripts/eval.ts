// Corre el pipeline contra la respuesta correcta y guarda las métricas reales en
// src/data/eval-results.json (la app las muestra tal cual).  Uso: npm run eval
//
// Modos:
//   reglas    - sin IA (siempre se corre)
//   ia-csv    - CSV + resolutor IA                                   (requiere GEMINI_API_KEY o ANTHROPIC_API_KEY)
//   ia-texto  - texto de PDF + extractor IA + resolutor IA           (requiere GEMINI_API_KEY o ANTHROPIC_API_KEY)
//   llm-solo  - ablación: un solo prompt concilia y audita todo, sin reglas ni verificación
//
// MYTRO_EVAL_MODELS=modelo1,modelo2 mide los modos con IA con varios modelos en una corrida.
//
// `npm run eval:check` (CI): corre solo "reglas", no escribe nada y falla si la precisión de la
// conciliación o la cobertura de hallazgos bajan del 100 %.
//
// Sin clave se vuelve a medir solo "reglas" y se conservan, con su fecha, las corridas con IA
// anteriores: así nunca se borran números medidos ni se mezclan con números inventados.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadEnvFile } from "node:process";
import { parseBankCsv } from "../src/lib/bank-csv";
import { reconcileWithLlmOnly } from "../src/lib/baseline";
import { evaluate, scorePrediction, type EvalReport } from "../src/lib/evaluate";
import type { LlmProvider } from "../src/lib/ai";
import { createExtractor, createResolver, getProvider } from "../src/lib/llm";
import { runPipeline, type BankInput } from "../src/lib/pipeline";
import { buildSampleDataset } from "../src/lib/sample";

interface Run {
  modo: string;
  descripcion: string;
  modelo: string | null;
  fecha: string;
  ms: number;
  tokens?: { input: number; output: number };
  /** Estimado con precios de lista por millón de tokens; no incluye reintentos del SDK. */
  costoUsd?: number;
  reporte: EvalReport;
}

/** USD por millón de tokens (entrada, salida). Gemini en la capa gratis no cobra: costo 0. */
const PRICES: Record<string, [number, number]> = { "claude-opus-5-5": [4, 20], "claude-sonnet-5-5": [2, 10], "claude-haiku-5-5": [0.1, 0.5] };

// tsx no carga .env.local (Next.js sí): lo cargamos aquí, sin pisar variables ya definidas.
for (const f of [".env.local", ".env"]) if (existsSync(f)) loadEnvFile(f);

/**
 * Proveedores a medir. MYTRO_EVAL_MODELS (lista separada por comas) mide varios modelos del
 * proveedor activo en una sola corrida; si no, se mide el modelo configurado.
 */
function providersToMeasure(): LlmProvider[] {
  const base = getProvider();
  const models = process.env.MYTRO_EVAL_MODELS?.split(",")
    .map((m) => m.trim())
    .filter(Boolean);
  if (!base || !models?.length) return base ? [base] : [];
  const envVar = base.name === "gemini" ? "MYTRO_GEMINI_MODEL" : "MYTRO_MODEL";
  return models.map((m) => {
    process.env[envVar] = m;
    return getProvider()!;
  });
}

const cost = (provider: LlmProvider, t: { input: number; output: number }) => {
  if (provider.name === "gemini" && process.env.MYTRO_GEMINI_PAID !== "1") return 0;
  const p = PRICES[provider.model];
  return p ? Math.round(((t.input * p[0] + t.output * p[1]) / 1e6) * 10_000) / 10_000 : undefined;
};

const OUT = join(process.cwd(), "src", "data", "eval-results.json");

async function main() {
  const ds = buildSampleDataset();
  const csv: BankInput = { name: ds.bankCsv.name, content: ds.bankCsv.content, kind: "csv" };
  const text: BankInput = { name: ds.bankText.name, content: ds.bankText.content, kind: "text" };
  const runs: Run[] = [];
  const pct = (n: number) => `${(n * 100).toFixed(1)} %`;

  const record = (run: Run) => {
    runs.push(run);
    const r = run.reporte;
    console.log(
      `${run.modo.padEnd(9)} conciliación P=${pct(r.conciliacion.precision)} R=${pct(r.conciliacion.recall)} | hallazgos P=${pct(r.hallazgos.precision)} R=${pct(r.hallazgos.recall)} | revisión=${r.enRevision} | ids inventados=${r.idsInventados} | ${run.ms} ms${run.costoUsd != null ? ` | ~$${run.costoUsd}` : ""}`,
    );
    for (const e of r.errores) console.log(`   · ${e}`);
  };

  const exec = async (modo: string, descripcion: string, bank: BankInput, provider: LlmProvider | null) => {
    const t0 = performance.now();
    const r = provider ? createResolver(provider) : null;
    const result = await runPipeline(ds.cfdiFiles, bank, provider ? { extractor: createExtractor(provider), resolver: r!.resolver, resolverUsage: r!.usage, llmModel: provider.model } : {});
    const tokens = result.trace.reduce((acc, t) => (t.llm ? { input: acc.input + t.llm.inputTokens, output: acc.output + t.llm.outputTokens } : acc), { input: 0, output: 0 });
    for (const r of result.review) if (/falló/.test(r.motivo)) console.log(`   ! ${r.motivo}`);
    record({
      modo,
      descripcion,
      modelo: provider?.model ?? null,
      fecha: new Date().toISOString(),
      ms: Math.round(performance.now() - t0),
      tokens: provider ? tokens : undefined,
      costoUsd: provider ? cost(provider, tokens) : undefined,
      reporte: evaluate(result, ds),
    });
  };

  await exec("reglas", "Solo reglas deterministas, estado de cuenta en CSV", csv, null);

  if (process.argv.includes("--check")) {
    const r = runs[0].reporte;
    const ok = r.conciliacion.precision === 1 && r.hallazgos.precision === 1 && r.hallazgos.recall === 1 && r.idsInventados === 0;
    console.log(ok ? "OK: las reglas mantienen 100 % de precisión" : "FALLA: bajó la calidad de las reglas");
    process.exit(ok ? 0 : 1);
  }

  const providers = providersToMeasure();
  const attempt = async (modo: string, fn: () => Promise<void>) => {
    try {
      await fn();
    } catch (e) {
      console.log(`${modo.padEnd(9)} ERROR: ${(e as Error).message}`);
    }
  };

  for (const provider of providers) {
    console.log(`Proveedor de IA: ${provider.name} (${provider.model})`);
    const tag = (modo: string) => (providers.length > 1 ? `${modo}@${provider.model}` : modo);
    await attempt(tag("ia-csv"), () => exec(tag("ia-csv"), "Reglas + resolutor IA, estado de cuenta en CSV", csv, provider));
    await attempt(tag("ia-texto"), () => exec(tag("ia-texto"), "Extractor IA (texto de PDF) + resolutor IA", text, provider));
    await attempt(tag("llm-solo"), async () => {
      const t0 = performance.now();
      const out = await reconcileWithLlmOnly(provider, { rfc: ds.rfc, cfdiFiles: ds.cfdiFiles, txns: parseBankCsv(ds.bankCsv.content) });
      const tokens = { input: out.llm?.inputTokens ?? 0, output: out.llm?.outputTokens ?? 0 };
      record({
        modo: tag("llm-solo"),
        descripcion: "Ablación: un solo prompt con los XML crudos concilia y audita, sin reglas ni verificación",
        modelo: provider.model,
        fecha: new Date().toISOString(),
        ms: Math.round(performance.now() - t0),
        tokens,
        costoUsd: cost(provider, tokens),
        reporte: scorePrediction(out.prediction, ds),
      });
    });
  }

  if (!providers.length && existsSync(OUT)) {
    const prev = JSON.parse(readFileSync(OUT, "utf8")) as { runs: Run[] };
    const kept = prev.runs.filter((r) => r.modo !== "reglas");
    runs.push(...kept);
    console.log(kept.length ? `(sin clave de IA: se conservan ${kept.length} corrida(s) con IA anteriores, con su fecha)` : "(sin clave de IA: se omiten los modos con IA)");
  } else if (!providers.length) {
    console.log("(sin clave de IA: se omiten los modos con IA)");
  }

  mkdirSync(join(process.cwd(), "src", "data"), { recursive: true });
  writeFileSync(
    OUT,
    JSON.stringify(
      {
        fecha: new Date().toISOString(),
        dataset: {
          cfdi: ds.cfdiFiles.length,
          movimientos: parseBankCsv(ds.bankCsv.content).length,
          conciliacionesEsperadas: Object.keys(ds.truth.matches).length,
          hallazgosEsperados: ds.truth.findings.length,
        },
        runs,
      },
      null,
      2,
    ) + "\n",
  );
  console.log(`Guardado en ${OUT}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
