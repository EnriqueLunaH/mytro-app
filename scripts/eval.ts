// Corre el pipeline contra la respuesta correcta y guarda las métricas reales en
// src/data/eval-results.json (la app las muestra tal cual).  Uso: npm run eval
//
// Modos:
//   reglas   - sin IA (siempre se corre)
//   ia-csv   - CSV + resolutor IA        (solo si hay ANTHROPIC_API_KEY)
//   ia-texto - texto de PDF + extractor IA + resolutor IA (solo si hay ANTHROPIC_API_KEY)

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseBankCsv } from "../src/lib/bank-csv";
import { evaluate, type EvalReport } from "../src/lib/evaluate";
import { createResolver, extractBankStatement, llmAvailable, MODEL } from "../src/lib/llm";
import { runPipeline, type BankInput } from "../src/lib/pipeline";
import { buildSampleDataset } from "../src/lib/sample";

interface Run {
  modo: string;
  descripcion: string;
  modelo: string | null;
  ms: number;
  tokens?: { input: number; output: number };
  reporte: EvalReport;
}

async function main() {
  const ds = buildSampleDataset();
  const csv: BankInput = { name: ds.bankCsv.name, content: ds.bankCsv.content, kind: "csv" };
  const text: BankInput = { name: ds.bankText.name, content: ds.bankText.content, kind: "text" };
  const runs: Run[] = [];

  const exec = async (modo: string, descripcion: string, bank: BankInput, ia: boolean) => {
    const t0 = performance.now();
    const r = ia ? createResolver() : null;
    const result = await runPipeline(ds.cfdiFiles, bank, ia ? { extractor: extractBankStatement, resolver: r!.resolver, resolverUsage: r!.usage, llmModel: MODEL } : {});
    const tokens = result.trace.reduce((acc, t) => (t.llm ? { input: acc.input + t.llm.inputTokens, output: acc.output + t.llm.outputTokens } : acc), { input: 0, output: 0 });
    const reporte = evaluate(result, ds);
    runs.push({ modo, descripcion, modelo: ia ? MODEL : null, ms: Math.round(performance.now() - t0), tokens: ia ? tokens : undefined, reporte });
    const pct = (n: number) => `${(n * 100).toFixed(1)} %`;
    console.log(
      `${modo.padEnd(9)} conciliación P=${pct(reporte.conciliacion.precision)} R=${pct(reporte.conciliacion.recall)} | hallazgos P=${pct(reporte.hallazgos.precision)} R=${pct(reporte.hallazgos.recall)} | revisión=${reporte.enRevision}`,
    );
    for (const e of reporte.errores) console.log(`   · ${e}`);
  };

  await exec("reglas", "Solo reglas deterministas, estado de cuenta en CSV", csv, false);
  if (llmAvailable()) {
    await exec("ia-csv", "Reglas + resolutor IA, estado de cuenta en CSV", csv, true);
    await exec("ia-texto", "Extractor IA (texto de PDF) + resolutor IA", text, true);
  } else {
    console.log("(sin ANTHROPIC_API_KEY: se omiten los modos con IA)");
  }

  const out = join(process.cwd(), "src", "data");
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, "eval-results.json"), JSON.stringify({ fecha: new Date().toISOString(), dataset: { cfdi: ds.cfdiFiles.length, movimientos: parseBankCsv(ds.bankCsv.content).length, conciliacionesEsperadas: Object.keys(ds.truth.matches).length, hallazgosEsperados: ds.truth.findings.length }, runs }, null, 2) + "\n");
  console.log(`Guardado en ${join(out, "eval-results.json")}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
