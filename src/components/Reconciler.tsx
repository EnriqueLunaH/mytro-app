"use client";

import { Alert, Button, Card, Chip, Description, Form, Input, Label, Link, Radio, RadioGroup, Spinner, Table, Tabs, TextField } from "@heroui/react";
import { useEffect, useMemo, useState } from "react";
import type { EvalReport } from "@/lib/evaluate";
import type { Finding, ReconciliationResult, TraceEvent } from "@/lib/types";

interface SavedEval {
  fecha: string;
  dataset: { cfdi: number; movimientos: number; conciliacionesEsperadas: number; hallazgosEsperados: number };
  runs: { modo: string; descripcion: string; modelo: string | null; fecha?: string; ms: number; tokens?: { input: number; output: number }; costoUsd?: number; reporte: EvalReport }[];
}

type Status = { kind: "idle" } | { kind: "loading"; label: string } | { kind: "error"; message: string; trace?: TraceEvent[] } | { kind: "done"; result: ReconciliationResult; evalReport?: EvalReport };

const money = (n: number) => n.toLocaleString("es-MX", { style: "currency", currency: "MXN" });
const pct = (n: number) => `${(n * 100).toFixed(1)} %`;

const SEV_STATUS: Record<Finding["severidad"], "danger" | "warning" | "default"> = { alta: "danger", media: "warning", baja: "default" };
const TRACE_COLOR: Record<TraceEvent["status"], "success" | "warning" | "danger" | "default"> = { ok: "success", aviso: "warning", error: "danger", omitido: "default" };
const TRACE_LABEL: Record<TraceEvent["status"], string> = { ok: "ok", aviso: "aviso", error: "error", omitido: "omitido" };
const AGENTS = ["Parser CFDI", "Extractor bancario", "Conciliador", "Resolutor IA", "Auditor"];

const fileInputClass =
  "w-full rounded-lg border border-border bg-field px-3 py-2 text-sm text-field-foreground file:mr-3 file:rounded-md file:border-0 file:bg-default file:px-3 file:py-1 file:text-sm file:font-medium file:text-default-foreground";

export default function Reconciler({ savedEval }: { savedEval: SavedEval }) {
  const [status, setStatus] = useState<Status>({ kind: "idle" });
  const [llm, setLlm] = useState<{ llm: boolean; model: string | null; provider?: "claude" | "gemini" | null } | null>(null);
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
      // Si la plataforma corta la función (504) la respuesta no es JSON: mostramos el código.
      const data = await res.json().catch(() => ({}));
      if (!res.ok) setStatus({ kind: "error", message: data.error ?? `El servidor respondió ${res.status}. Intenta de nuevo o usa el CSV.`, trace: data.trace });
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
        <Card>
          <Card.Header>
            <Card.Title>Probar con datos de ejemplo</Card.Title>
            <Card.Description>
              Un mes de una freelancer ficticia: 17 CFDI (ingresos, gastos y un complemento de pago) y 19 movimientos bancarios con problemas reales
              sembrados. Sabemos la respuesta correcta, así que medimos la precisión en vivo.
            </Card.Description>
          </Card.Header>
          <Card.Content>
            <RadioGroup name="banco" value={banco} onChange={(v) => setBanco(v as "csv" | "text")}>
              <Label>Formato del estado de cuenta</Label>
              <Radio value="csv">
                <Radio.Content>
                  <Radio.Control>
                    <Radio.Indicator />
                  </Radio.Control>
                  CSV
                </Radio.Content>
                <Description>Lectura determinista, sin IA</Description>
              </Radio>
              <Radio value="text" isDisabled={!llm?.llm}>
                <Radio.Content>
                  <Radio.Control>
                    <Radio.Indicator />
                  </Radio.Control>
                  Texto copiado de un PDF
                </Radio.Content>
                <Description>El extractor con IA lee el documento y verifica los saldos</Description>
              </Radio>
            </RadioGroup>
          </Card.Content>
          <Card.Footer className="flex flex-col items-start gap-3">
            <div className="flex flex-wrap items-center gap-4">
              <Button onPress={runDemo} isPending={loading}>
                {({ isPending }) => (
                  <>
                    {isPending ? <Spinner color="current" size="sm" /> : null}
                    Conciliar datos de ejemplo
                  </>
                )}
              </Button>
              <Link href="/sample/estado-de-cuenta-nov-2026.csv" target="_blank">
                Ver archivos de ejemplo
                <Link.Icon />
              </Link>
            </div>
            <Chip size="sm" variant="soft" color={llm?.llm ? "success" : "default"}>
              {llm == null ? "Comprobando IA…" : llm.llm ? `IA activa · ${llm.model}` : "IA no configurada: los empates van a revisión humana"}
            </Chip>
          </Card.Footer>
        </Card>

        <Card>
          <Card.Header>
            <Card.Title>Conciliar tus archivos</Card.Title>
            <Card.Description>
              Los archivos se procesan en memoria y Mytro no los guarda.
              {llm?.provider === "gemini" && (
                <span className="mt-2 block text-warning">
                  La IA de esta demo usa la capa gratuita de Gemini: Google puede usar lo que se le envía para mejorar sus productos. Sube datos de prueba o
                  anonimizados, no facturas reales.
                </span>
              )}
            </Card.Description>
          </Card.Header>
          <Form onSubmit={onUpload} className="flex flex-1 flex-col gap-4">
            <Card.Content className="flex flex-col gap-4">
              <label className="flex flex-col gap-1.5 text-sm">
                <span className="font-medium">CFDI del mes (XML, varios)</span>
                <input name="cfdi" type="file" accept=".xml,text/xml" multiple required className={fileInputClass} />
              </label>
              <label className="flex flex-col gap-1.5 text-sm">
                <span className="font-medium">Estado de cuenta (CSV, PDF o TXT)</span>
                <input name="banco" type="file" accept=".csv,.pdf,.txt" required className={fileInputClass} />
              </label>
              <TextField name="rfc">
                <Label>Tu RFC</Label>
                <Input placeholder="LORM900101AB1" className="num uppercase" />
                <Description>Opcional; si no lo indicas, se infiere de los CFDI</Description>
              </TextField>
            </Card.Content>
            <Card.Footer className="mt-auto">
              <Button type="submit" variant="outline" isDisabled={loading}>
                Conciliar
              </Button>
            </Card.Footer>
          </Form>
        </Card>
      </section>

      {status.kind === "loading" && (
        <Alert status="accent">
          <Alert.Indicator>
            <Spinner size="sm" />
          </Alert.Indicator>
          <Alert.Content>
            <Alert.Title>{status.label}</Alert.Title>
            <Alert.Description>
              <span className="mt-2 flex flex-wrap gap-2">
                {AGENTS.map((a) => (
                  <Chip key={a} size="sm" variant="soft" color="accent">
                    {a}
                  </Chip>
                ))}
              </span>
            </Alert.Description>
          </Alert.Content>
        </Alert>
      )}

      {status.kind === "error" && (
        <div className="flex flex-col gap-3">
          <Alert status="danger">
            <Alert.Indicator />
            <Alert.Content>
              <Alert.Title>No se pudo completar la conciliación</Alert.Title>
              <Alert.Description>{status.message}</Alert.Description>
            </Alert.Content>
          </Alert>
          {status.trace && status.trace.length > 0 && <Trace trace={status.trace} />}
        </div>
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
  const matches = [...result.matches].sort((a, b) => (txById.get(a.txnId)!.fecha < txById.get(b.txnId)!.fecha ? -1 : 1));

  return (
    <section className="flex flex-col gap-6">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="text-xl font-semibold">Resultado</h2>
        <span className="num text-sm text-muted">
          RFC {result.rfcContribuyente} · periodo {result.periodo}
        </span>
      </div>

      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
        <Kpi label="CFDI leídos" value={r.cfdis} />
        <Kpi label="Movimientos" value={r.movimientos} />
        <Kpi label="Conciliados" value={r.conciliados} />
        <Kpi label="Por revisar" value={r.porRevisar} tone={r.porRevisar ? "warning" : undefined} />
        <Kpi label="Hallazgos" value={r.hallazgos} tone={r.hallazgos ? "danger" : undefined} />
        <Kpi label="Sin soporte" value={money(r.montoSinSoporte)} tone={r.montoSinSoporte ? "danger" : undefined} />
      </div>

      {evalReport && (
        <Alert status="success">
          <Alert.Indicator />
          <Alert.Content>
            <Alert.Title>Precisión medida en esta ejecución, contra la respuesta correcta</Alert.Title>
            <Alert.Description>
              <span className="mt-1 flex flex-col gap-1">
                <MetricLine label="Conciliación" m={evalReport.conciliacion} />
                <MetricLine label="Hallazgos" m={evalReport.hallazgos} />
                {evalReport.errores.map((e) => (
                  <span key={e} className="text-xs opacity-80">
                    · {e}
                  </span>
                ))}
              </span>
            </Alert.Description>
          </Alert.Content>
        </Alert>
      )}

      <Tabs className="w-full">
        <Tabs.ListContainer>
          <Tabs.List aria-label="Detalle del resultado">
            <Tabs.Tab id="hallazgos">
              Hallazgos ({result.findings.length})
              <Tabs.Indicator />
            </Tabs.Tab>
            <Tabs.Tab id="revision">
              Revisión ({result.review.length})
              <Tabs.Indicator />
            </Tabs.Tab>
            <Tabs.Tab id="conciliaciones">
              Conciliaciones ({result.matches.length})
              <Tabs.Indicator />
            </Tabs.Tab>
            <Tabs.Tab id="agentes">
              Qué hizo cada agente
              <Tabs.Indicator />
            </Tabs.Tab>
          </Tabs.List>
        </Tabs.ListContainer>

        <Tabs.Panel className="pt-4" id="hallazgos">
          {result.findings.length === 0 ? (
            <Alert status="success">
              <Alert.Indicator />
              <Alert.Content>
                <Alert.Title>Sin hallazgos. Todo cuadra.</Alert.Title>
              </Alert.Content>
            </Alert>
          ) : (
            <div className="grid gap-3 md:grid-cols-2">
              {result.findings.map((f, i) => (
                <Alert key={i} status={SEV_STATUS[f.severidad]}>
                  <Alert.Indicator />
                  <Alert.Content>
                    <Alert.Title className="flex items-center gap-2">
                      {f.titulo}
                      <Chip size="sm" variant="soft" color={SEV_STATUS[f.severidad]}>
                        {f.severidad}
                      </Chip>
                    </Alert.Title>
                    <Alert.Description>
                      {f.detalle}
                      <span className="num mt-2 block text-xs opacity-60">
                        {f.code}
                        {f.cfdiUuid ? ` · ${cfdiByUuid.get(f.cfdiUuid)?.fileName ?? f.cfdiUuid}` : ""}
                        {f.txnId ? ` · ${f.txnId}` : ""}
                      </span>
                    </Alert.Description>
                  </Alert.Content>
                </Alert>
              ))}
            </div>
          )}
        </Tabs.Panel>

        <Tabs.Panel className="pt-4" id="revision">
          {result.review.length === 0 ? (
            <p className="text-sm text-muted">Nada pendiente de revisión.</p>
          ) : (
            <div className="flex flex-col gap-3">
              {result.review.map((rv) => (
                <Card key={rv.id} variant="secondary">
                  <Card.Header>
                    <Card.Title>{rv.motivo}</Card.Title>
                    {rv.sugerencia && <Card.Description>Sugerencia de la IA: {rv.sugerencia}</Card.Description>}
                  </Card.Header>
                  <Card.Content className="grid gap-4 text-sm md:grid-cols-2">
                    <div>
                      <p className="mb-1 text-xs uppercase tracking-wide text-muted">Movimientos</p>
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
                      <p className="mb-1 text-xs uppercase tracking-wide text-muted">Facturas candidatas</p>
                      {rv.eventIds.map((id) => (
                        <p key={id}>
                          {evLabel(id)} · <span className="num">{money(evById.get(id)?.monto ?? 0)}</span> · {evById.get(id)?.concepto}
                        </p>
                      ))}
                    </div>
                  </Card.Content>
                </Card>
              ))}
            </div>
          )}
        </Tabs.Panel>

        <Tabs.Panel className="pt-4" id="conciliaciones">
          <Table>
            <Table.ScrollContainer>
              <Table.Content aria-label="Conciliaciones" className="min-w-[760px]">
                <Table.Header>
                  <Table.Column>Fecha</Table.Column>
                  <Table.Column isRowHeader>Movimiento</Table.Column>
                  <Table.Column className="text-right">Monto</Table.Column>
                  <Table.Column>Factura(s)</Table.Column>
                  <Table.Column>Método</Table.Column>
                  <Table.Column className="text-right">Confianza</Table.Column>
                </Table.Header>
                <Table.Body>
                  {matches.map((m) => {
                    const t = txById.get(m.txnId)!;
                    return (
                      <Table.Row key={m.txnId} id={m.txnId}>
                        <Table.Cell className="num whitespace-nowrap">{t.fecha}</Table.Cell>
                        <Table.Cell>
                          {t.descripcion}
                          <span className="mt-0.5 block text-xs text-muted">{m.razones.join(" · ")}</span>
                        </Table.Cell>
                        <Table.Cell className={`num whitespace-nowrap text-right ${t.tipo === "abono" ? "text-success" : ""}`}>
                          {t.tipo === "abono" ? "+" : "−"}
                          {money(t.monto)}
                        </Table.Cell>
                        <Table.Cell>
                          {m.eventIds.map((id) => (
                            <span key={id} className="block">
                              {evLabel(id)}
                            </span>
                          ))}
                        </Table.Cell>
                        <Table.Cell>
                          <Chip size="sm" variant="soft" color={m.method === "llm" ? "accent" : m.method === "suma" ? "warning" : "default"}>
                            {m.method === "llm" ? "IA" : m.method === "suma" ? "suma" : "reglas"}
                          </Chip>
                        </Table.Cell>
                        <Table.Cell className="num text-right">{Math.round(m.confidence * 100)} %</Table.Cell>
                      </Table.Row>
                    );
                  })}
                </Table.Body>
              </Table.Content>
            </Table.ScrollContainer>
          </Table>
        </Tabs.Panel>

        <Tabs.Panel className="pt-4" id="agentes">
          <Trace trace={result.trace} />
        </Tabs.Panel>
      </Tabs>
    </section>
  );
}

function Trace({ trace }: { trace: TraceEvent[] }) {
  return (
    <Table>
      <Table.ScrollContainer>
        <Table.Content aria-label="Traza de agentes" className="min-w-[640px]">
          <Table.Header>
            <Table.Column isRowHeader>Agente</Table.Column>
            <Table.Column>Paso</Table.Column>
            <Table.Column>Estado</Table.Column>
            <Table.Column className="text-right">Costo</Table.Column>
          </Table.Header>
          <Table.Body>
            {trace.map((t, i) => (
              <Table.Row key={i} id={i}>
                <Table.Cell className="whitespace-nowrap font-medium">{t.agent}</Table.Cell>
                <Table.Cell>
                  <span className="text-muted">{t.step}:</span> {t.detail}
                </Table.Cell>
                <Table.Cell>
                  <Chip size="sm" variant="soft" color={TRACE_COLOR[t.status]}>
                    {TRACE_LABEL[t.status]}
                  </Chip>
                </Table.Cell>
                <Table.Cell className="num whitespace-nowrap text-right text-xs text-muted">
                  {t.ms ? `${t.ms} ms` : "—"}
                  {t.llm ? ` · ${t.llm.inputTokens + t.llm.outputTokens} tokens` : ""}
                </Table.Cell>
              </Table.Row>
            ))}
          </Table.Body>
        </Table.Content>
      </Table.ScrollContainer>
    </Table>
  );
}

function Kpi({ label, value, tone }: { label: string; value: string | number; tone?: "danger" | "warning" }) {
  const color = tone === "danger" ? "text-danger" : tone === "warning" ? "text-warning" : "";
  return (
    <Card className="gap-1 p-4">
      <span className="text-xs text-muted">{label}</span>
      <span className={`num text-xl font-semibold ${color}`}>{value}</span>
    </Card>
  );
}

function MetricLine({ label, m }: { label: string; m: EvalReport["conciliacion"] }) {
  return (
    <span>
      <span className="font-medium">{label}:</span> precisión <span className="num">{pct(m.precision)}</span> · cobertura <span className="num">{pct(m.recall)}</span>{" "}
      <span className="num text-xs opacity-70">
        ({m.tp} correctos, {m.fp} incorrectos, {m.fn} faltantes)
      </span>
    </span>
  );
}

function EvalTable({ savedEval }: { savedEval: SavedEval }) {
  return (
    <section className="flex flex-col gap-3">
      <div>
        <h2 className="text-xl font-semibold">Evaluación reproducible</h2>
        <p className="mt-1 text-sm text-muted">
          Resultado de <code className="num rounded bg-default px-1">npm run eval</code> sobre el dataset de ejemplo ({savedEval.dataset.conciliacionesEsperadas} conciliaciones y{" "}
          {savedEval.dataset.hallazgosEsperados} hallazgos esperados). Última ejecución:{" "}
          {/* Zona fija: el servidor (UTC) y el navegador deben producir el mismo texto o React falla al hidratar. */}
          {new Date(savedEval.fecha).toLocaleString("es-MX", { timeZone: "America/Mexico_City", dateStyle: "medium", timeStyle: "short" })} (hora del centro de México).
        </p>
      </div>
      <Table>
        <Table.ScrollContainer>
          <Table.Content aria-label="Evaluación reproducible" className="min-w-[640px]">
            <Table.Header>
              <Table.Column isRowHeader>Modo</Table.Column>
              <Table.Column className="text-right">Conciliación P / R</Table.Column>
              <Table.Column className="text-right">Hallazgos P / R</Table.Column>
              <Table.Column className="text-right">A revisión</Table.Column>
              <Table.Column className="text-right">IDs inventados</Table.Column>
              <Table.Column className="text-right">Tiempo</Table.Column>
              <Table.Column className="text-right">Costo</Table.Column>
            </Table.Header>
            <Table.Body>
              {savedEval.runs.map((r) => (
                <Table.Row key={r.modo} id={r.modo}>
                  <Table.Cell>
                    {r.descripcion}
                    {r.modelo && <span className="num ml-2 text-xs text-muted">{r.modelo}</span>}
                  </Table.Cell>
                  <Table.Cell className="num text-right">
                    {pct(r.reporte.conciliacion.precision)} / {pct(r.reporte.conciliacion.recall)}
                  </Table.Cell>
                  <Table.Cell className="num text-right">
                    {pct(r.reporte.hallazgos.precision)} / {pct(r.reporte.hallazgos.recall)}
                  </Table.Cell>
                  <Table.Cell className="num text-right">{r.reporte.enRevision}</Table.Cell>
                  <Table.Cell className="num text-right">{r.reporte.idsInventados ?? 0}</Table.Cell>
                  <Table.Cell className="num text-right">{r.ms.toLocaleString("es-MX")} ms</Table.Cell>
                  <Table.Cell className="num text-right">{r.costoUsd != null ? `US$${r.costoUsd.toFixed(4)}` : "—"}</Table.Cell>
                </Table.Row>
              ))}
            </Table.Body>
          </Table.Content>
        </Table.ScrollContainer>
      </Table>
      <p className="text-xs text-muted">
        P = precisión (de lo que el sistema afirmó, cuánto es correcto). R = cobertura (de lo que debía encontrar, cuánto encontró). IDs inventados = referencias a CFDI o
        movimientos que no existen. Costo estimado con precios de lista.
      </p>
    </section>
  );
}
