"use client";

import { useEffect, useMemo, useState } from "react";
import type { EvalReport } from "@/lib/evaluate";
import type { Finding, ReconciliationResult, TraceEvent } from "@/lib/types";

interface SavedEval {
  fecha: string;
  dataset: { cfdi: number; movimientos: number; conciliacionesEsperadas: number; hallazgosEsperados: number };
  runs: { modo: string; descripcion: string; modelo: string | null; ms: number; tokens?: { input: number; output: number }; reporte: EvalReport }[];
}

type Status = { kind: "idle" } | { kind: "loading"; label: string } | { kind: "error"; message: string; trace?: TraceEvent[] } | { kind: "done"; result: ReconciliationResult; evalReport?: EvalReport };

const money = (n: number) => n.toLocaleString("es-MX", { style: "currency", currency: "MXN" });
const pct = (n: number) => `${(n * 100).toFixed(1)} %`;

const SEV_STYLE: Record<Finding["severidad"], string> = {
  alta: "border-red-300 bg-red-50 text-red-900",
  media: "border-amber-300 bg-amber-50 text-amber-900",
  baja: "border-stone-300 bg-white text-stone-700",
};

const STATUS_DOT: Record<TraceEvent["status"], string> = {
  ok: "bg-emerald-600",
  aviso: "bg-amber-500",
  error: "bg-red-600",
  omitido: "bg-stone-400",
};

const AGENTS = ["Parser CFDI", "Extractor bancario", "Conciliador", "Resolutor IA", "Auditor"];

export default function Reconciler({ savedEval }: { savedEval: SavedEval }) {
  const [status, setStatus] = useState<Status>({ kind: "idle" });
  const [llm, setLlm] = useState<{ llm: boolean; model: string | null } | null>(null);
  const [banco, setBanco] = useState<"csv" | "text">("csv");

  useEffect(() => {
    fetch("/api/reconcile")
      .then((r) => r.json())
      .then(setLlm)
      .catch(() => setLlm({ llm: false, model: null }));
  }, []);

  async function call(init: RequestInit, label: string) {
    setStatus({ kind: "loading", label });
    try {
      const res = await fetch("/api/reconcile", { method: "POST", ...init });
      const data = await res.json();
      if (!res.ok) setStatus({ kind: "error", message: data.error ?? `Error ${res.status}`, trace: data.trace });
      else setStatus({ kind: "done", result: data.result, evalReport: data.eval });
    } catch {
      setStatus({ kind: "error", message: "No se pudo contactar al servidor." });
    }
  }

  const runDemo = () => call({ headers: { "content-type": "application/json" }, body: JSON.stringify({ banco }) }, "Conciliando los datos de ejemplo…");

  function onUpload(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    call({ body: new FormData(e.currentTarget) }, "Conciliando tus archivos…");
  }

  const loading = status.kind === "loading";

  return (
    <div className="flex flex-col gap-10">
      <section className="grid gap-5 md:grid-cols-2">
        <div className="flex flex-col gap-4 rounded-xl border border-stone-300 bg-white p-6">
          <h2 className="text-lg font-semibold">Probar con datos de ejemplo</h2>
          <p className="text-sm leading-relaxed text-stone-600">
            Un mes de una freelancer ficticia: 17 CFDI (ingresos, gastos y un complemento de pago) y 19 movimientos bancarios con problemas reales
            sembrados. Sabemos la respuesta correcta, así que medimos la precisión en vivo.
          </p>
          <fieldset className="flex flex-col gap-2 text-sm">
            <legend className="mb-1 font-medium">Formato del estado de cuenta</legend>
            <label className="flex items-center gap-2">
              <input type="radio" name="banco" checked={banco === "csv"} onChange={() => setBanco("csv")} /> CSV (lectura sin IA)
            </label>
            <label className={`flex items-center gap-2 ${llm && !llm.llm ? "text-stone-400" : ""}`}>
              <input type="radio" name="banco" checked={banco === "text"} disabled={!llm?.llm} onChange={() => setBanco("text")} /> Texto copiado de un PDF (extractor con IA)
            </label>
          </fieldset>
          <div className="mt-auto flex flex-wrap items-center gap-3">
            <button onClick={runDemo} disabled={loading} className="rounded-lg bg-emerald-800 px-4 py-2 text-sm font-medium text-white hover:bg-emerald-900 disabled:opacity-50">
              Conciliar datos de ejemplo
            </button>
            <a href="/sample/estado-de-cuenta-nov-2026.csv" className="text-sm text-emerald-800 underline underline-offset-2">
              Ver archivos de ejemplo
            </a>
          </div>
          <p className="text-xs text-stone-500">
            IA: {llm == null ? "comprobando…" : llm.llm ? `activa (${llm.model})` : "no configurada en este servidor; los empates van a revisión humana"}
          </p>
        </div>

        <form onSubmit={onUpload} className="flex flex-col gap-4 rounded-xl border border-stone-300 bg-white p-6">
          <h2 className="text-lg font-semibold">Conciliar tus archivos</h2>
          <label className="flex flex-col gap-1 text-sm">
            <span className="font-medium">CFDI del mes (XML, varios)</span>
            <input name="cfdi" type="file" accept=".xml,text/xml" multiple required className="text-sm file:mr-3 file:rounded-md file:border file:border-stone-300 file:bg-stone-50 file:px-3 file:py-1" />
          </label>
          <label className="flex flex-col gap-1 text-sm">
            <span className="font-medium">Estado de cuenta (CSV, PDF o TXT)</span>
            <input name="banco" type="file" accept=".csv,.pdf,.txt" required className="text-sm file:mr-3 file:rounded-md file:border file:border-stone-300 file:bg-stone-50 file:px-3 file:py-1" />
          </label>
          <label className="flex flex-col gap-1 text-sm">
            <span className="font-medium">
              Tu RFC <span className="font-normal text-stone-500">(opcional; si no, se infiere)</span>
            </span>
            <input name="rfc" type="text" placeholder="LORM900101AB1" className="num rounded-md border border-stone-300 px-3 py-1.5 uppercase" />
          </label>
          <button type="submit" disabled={loading} className="mt-auto self-start rounded-lg border border-emerald-800 px-4 py-2 text-sm font-medium text-emerald-800 hover:bg-emerald-50 disabled:opacity-50">
            Conciliar
          </button>
          <p className="text-xs text-stone-500">Los archivos se procesan en memoria y no se guardan.</p>
        </form>
      </section>

      {status.kind === "loading" && (
        <section className="rounded-xl border border-stone-300 bg-white p-6">
          <p className="mb-4 font-medium">{status.label}</p>
          <ol className="flex flex-wrap gap-2 text-sm">
            {AGENTS.map((a, i) => (
              <li key={a} className="flex items-center gap-2 rounded-full border border-stone-300 px-3 py-1 text-stone-600">
                <span className="h-2 w-2 animate-pulse rounded-full bg-emerald-600" style={{ animationDelay: `${i * 150}ms` }} />
                {a}
              </li>
            ))}
          </ol>
        </section>
      )}

      {status.kind === "error" && (
        <section className="rounded-xl border border-red-300 bg-red-50 p-6 text-red-900">
          <p className="font-medium">No se pudo completar la conciliación</p>
          <p className="mt-1 text-sm">{status.message}</p>
          {status.trace && status.trace.length > 0 && <Trace trace={status.trace} />}
        </section>
      )}

      {status.kind === "done" && <Results result={status.result} evalReport={status.evalReport} />}

      <EvalTable savedEval={savedEval} />
    </div>
  );
}

function Results({ result, evalReport }: { result: ReconciliationResult; evalReport?: EvalReport }) {
  const r = result.resumen;
  const txById = useMemo(() => new Map(result.txns.map((t) => [t.id, t])), [result]);
  const evById = useMemo(() => new Map(result.events.map((e) => [e.id, e])), [result]);
  const cfdiByUuid = useMemo(() => new Map(result.cfdis.map((c) => [c.uuid, c])), [result]);
  const evLabel = (id: string) => {
    const e = evById.get(id);
    if (!e) return id;
    return `${e.kind === "PAGO" ? "Complemento " : ""}${e.folio ?? e.sourceUuid.slice(0, 8)} · ${e.contraparteNombre}`;
  };

  return (
    <div className="flex flex-col gap-8">
      <section>
        <div className="mb-3 flex flex-wrap items-baseline justify-between gap-2">
          <h2 className="text-xl font-semibold">Resultado</h2>
          <span className="num text-sm text-stone-500">
            RFC {result.rfcContribuyente} · periodo {result.periodo}
          </span>
        </div>
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
          <Kpi label="CFDI leídos" value={r.cfdis} />
          <Kpi label="Movimientos" value={r.movimientos} />
          <Kpi label="Conciliados" value={r.conciliados} />
          <Kpi label="Por revisar" value={r.porRevisar} tone={r.porRevisar ? "amber" : undefined} />
          <Kpi label="Hallazgos" value={r.hallazgos} tone={r.hallazgos ? "red" : undefined} />
          <Kpi label="Sin soporte" value={money(r.montoSinSoporte)} tone={r.montoSinSoporte ? "red" : undefined} />
        </div>
      </section>

      {evalReport && (
        <section className="rounded-xl border border-emerald-300 bg-emerald-50 p-5">
          <h3 className="font-semibold text-emerald-950">Precisión medida en esta ejecución (contra la respuesta correcta)</h3>
          <div className="mt-3 grid gap-3 text-sm sm:grid-cols-2">
            <MetricLine label="Conciliación" m={evalReport.conciliacion} />
            <MetricLine label="Hallazgos" m={evalReport.hallazgos} />
          </div>
          {evalReport.errores.length > 0 && (
            <ul className="mt-3 list-disc pl-5 text-sm text-emerald-950/80">
              {evalReport.errores.map((e) => (
                <li key={e}>{e}</li>
              ))}
            </ul>
          )}
        </section>
      )}

      <section>
        <h3 className="mb-3 text-lg font-semibold">Qué hizo cada agente</h3>
        <Trace trace={result.trace} />
      </section>

      <section>
        <h3 className="mb-3 text-lg font-semibold">Hallazgos ({result.findings.length})</h3>
        {result.findings.length === 0 ? (
          <p className="text-sm text-stone-600">Sin hallazgos. Todo cuadra.</p>
        ) : (
          <div className="grid gap-3 md:grid-cols-2">
            {result.findings.map((f, i) => (
              <article key={i} className={`rounded-lg border p-4 ${SEV_STYLE[f.severidad]}`}>
                <div className="mb-1 flex items-center justify-between gap-2">
                  <h4 className="font-medium">{f.titulo}</h4>
                  <span className="text-xs uppercase tracking-wide opacity-70">{f.severidad}</span>
                </div>
                <p className="text-sm leading-relaxed">{f.detalle}</p>
                <p className="num mt-2 text-xs opacity-60">
                  {f.code}
                  {f.cfdiUuid ? ` · ${cfdiByUuid.get(f.cfdiUuid)?.fileName ?? f.cfdiUuid}` : ""}
                  {f.txnId ? ` · ${f.txnId}` : ""}
                </p>
              </article>
            ))}
          </div>
        )}
      </section>

      {result.review.length > 0 && (
        <section>
          <h3 className="mb-3 text-lg font-semibold">Cola de revisión humana ({result.review.length})</h3>
          {result.review.map((rv) => (
            <article key={rv.id} className="rounded-lg border border-amber-300 bg-amber-50 p-4 text-sm text-amber-950">
              <p className="font-medium">{rv.motivo}</p>
              <div className="mt-2 grid gap-3 md:grid-cols-2">
                <div>
                  <p className="mb-1 text-xs uppercase tracking-wide opacity-70">Movimientos</p>
                  {rv.txnIds.map((id) => {
                    const t = txById.get(id)!;
                    return (
                      <p key={id} className="num">
                        {t.fecha} · {money(t.monto)} · {t.descripcion}
                      </p>
                    );
                  })}
                </div>
                <div>
                  <p className="mb-1 text-xs uppercase tracking-wide opacity-70">Facturas candidatas</p>
                  {rv.eventIds.map((id) => (
                    <p key={id}>
                      {evLabel(id)} · <span className="num">{money(evById.get(id)?.monto ?? 0)}</span> · {evById.get(id)?.concepto}
                    </p>
                  ))}
                </div>
              </div>
              {rv.sugerencia && <p className="mt-2 text-xs opacity-80">Sugerencia de la IA: {rv.sugerencia}</p>}
            </article>
          ))}
        </section>
      )}

      <section>
        <h3 className="mb-3 text-lg font-semibold">Conciliaciones ({result.matches.length})</h3>
        <div className="overflow-x-auto rounded-lg border border-stone-300 bg-white">
          <table className="w-full text-left text-sm">
            <thead className="border-b border-stone-300 bg-stone-50 text-xs uppercase tracking-wide text-stone-500">
              <tr>
                <th className="px-3 py-2">Fecha</th>
                <th className="px-3 py-2">Movimiento</th>
                <th className="px-3 py-2 text-right">Monto</th>
                <th className="px-3 py-2">Factura(s)</th>
                <th className="px-3 py-2">Método</th>
                <th className="px-3 py-2 text-right">Confianza</th>
              </tr>
            </thead>
            <tbody>
              {[...result.matches]
                .sort((a, b) => (txById.get(a.txnId)!.fecha < txById.get(b.txnId)!.fecha ? -1 : 1))
                .map((m) => {
                  const t = txById.get(m.txnId)!;
                  return (
                    <tr key={m.txnId} className="border-b border-stone-200 align-top last:border-0">
                      <td className="num px-3 py-2 whitespace-nowrap">{t.fecha}</td>
                      <td className="px-3 py-2">
                        {t.descripcion}
                        <p className="mt-0.5 text-xs text-stone-500">{m.razones.join(" · ")}</p>
                      </td>
                      <td className={`num px-3 py-2 text-right whitespace-nowrap ${t.tipo === "abono" ? "text-emerald-800" : ""}`}>
                        {t.tipo === "abono" ? "+" : "−"}
                        {money(t.monto)}
                      </td>
                      <td className="px-3 py-2">
                        {m.eventIds.map((id) => (
                          <p key={id}>{evLabel(id)}</p>
                        ))}
                      </td>
                      <td className="px-3 py-2">
                        <span className={`rounded px-1.5 py-0.5 text-xs ${m.method === "llm" ? "bg-violet-100 text-violet-900" : m.method === "suma" ? "bg-sky-100 text-sky-900" : "bg-stone-100 text-stone-700"}`}>
                          {m.method === "llm" ? "IA" : m.method === "suma" ? "suma" : "reglas"}
                        </span>
                      </td>
                      <td className="num px-3 py-2 text-right">{Math.round(m.confidence * 100)} %</td>
                    </tr>
                  );
                })}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}

function Trace({ trace }: { trace: TraceEvent[] }) {
  return (
    <ol className="mt-3 flex flex-col divide-y divide-stone-200 rounded-lg border border-stone-300 bg-white text-sm">
      {trace.map((t, i) => (
        <li key={i} className="flex flex-col gap-1 px-4 py-3 sm:flex-row sm:items-baseline sm:gap-4">
          <span className="flex w-44 shrink-0 items-center gap-2 font-medium text-stone-800">
            <span className={`h-2 w-2 rounded-full ${STATUS_DOT[t.status]}`} />
            {t.agent}
          </span>
          <span className="flex-1 text-stone-700">
            <span className="text-stone-500">{t.step}:</span> {t.detail}
          </span>
          <span className="num shrink-0 text-xs text-stone-500">
            {t.ms ? `${t.ms} ms` : ""}
            {t.llm ? ` · ${t.llm.inputTokens + t.llm.outputTokens} tokens` : ""}
          </span>
        </li>
      ))}
    </ol>
  );
}

function Kpi({ label, value, tone }: { label: string; value: string | number; tone?: "red" | "amber" }) {
  const color = tone === "red" ? "text-red-800" : tone === "amber" ? "text-amber-800" : "text-stone-900";
  return (
    <div className="rounded-lg border border-stone-300 bg-white px-4 py-3">
      <p className="text-xs text-stone-500">{label}</p>
      <p className={`num mt-1 text-xl font-semibold ${color}`}>{value}</p>
    </div>
  );
}

function MetricLine({ label, m }: { label: string; m: EvalReport["conciliacion"] }) {
  return (
    <p>
      <span className="font-medium">{label}:</span> precisión <span className="num">{pct(m.precision)}</span> · cobertura <span className="num">{pct(m.recall)}</span>{" "}
      <span className="num text-xs opacity-70">
        ({m.tp} correctos, {m.fp} incorrectos, {m.fn} faltantes)
      </span>
    </p>
  );
}

function EvalTable({ savedEval }: { savedEval: SavedEval }) {
  return (
    <section>
      <h2 className="mb-1 text-xl font-semibold">Evaluación reproducible</h2>
      <p className="mb-3 text-sm text-stone-600">
        Resultado de <code className="num rounded bg-stone-200 px-1">npm run eval</code> sobre el dataset de ejemplo ({savedEval.dataset.conciliacionesEsperadas} conciliaciones y {savedEval.dataset.hallazgosEsperados}{" "}
        hallazgos esperados). Última ejecución: {new Date(savedEval.fecha).toLocaleString("es-MX")}.
      </p>
      <div className="overflow-x-auto rounded-lg border border-stone-300 bg-white">
        <table className="w-full text-left text-sm">
          <thead className="border-b border-stone-300 bg-stone-50 text-xs uppercase tracking-wide text-stone-500">
            <tr>
              <th className="px-3 py-2">Modo</th>
              <th className="px-3 py-2 text-right">Conciliación P / R</th>
              <th className="px-3 py-2 text-right">Hallazgos P / R</th>
              <th className="px-3 py-2 text-right">A revisión</th>
              <th className="px-3 py-2 text-right">Tiempo</th>
            </tr>
          </thead>
          <tbody>
            {savedEval.runs.map((r) => (
              <tr key={r.modo} className="border-b border-stone-200 last:border-0">
                <td className="px-3 py-2">
                  {r.descripcion}
                  {r.modelo && <span className="num ml-2 text-xs text-stone-500">{r.modelo}</span>}
                </td>
                <td className="num px-3 py-2 text-right">
                  {pct(r.reporte.conciliacion.precision)} / {pct(r.reporte.conciliacion.recall)}
                </td>
                <td className="num px-3 py-2 text-right">
                  {pct(r.reporte.hallazgos.precision)} / {pct(r.reporte.hallazgos.recall)}
                </td>
                <td className="num px-3 py-2 text-right">{r.reporte.enRevision}</td>
                <td className="num px-3 py-2 text-right">{r.ms} ms</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="mt-2 text-xs text-stone-500">P = precisión (de lo que el sistema afirmó, cuánto es correcto). R = cobertura (de lo que debía encontrar, cuánto encontró).</p>
    </section>
  );
}
