"use client";

import { Alert, Button, Card, Chip, Description, Form, Input, Label, Link, Radio, RadioGroup, Spinner, Table, Tabs, TextField } from "@heroui/react";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { flushSync } from "react-dom";
import { contextoCarga, contextoMuestra } from "@/lib/contexto-memoria";
import type { EvalReport } from "@/lib/evaluate";
import { respaldadaPorAlias } from "@/lib/memoria";
import type { DecisionHumana } from "@/lib/revision";
import type { AgentName, Finding, ReconciliationResult, TraceEvent } from "@/lib/types";
import {
  translateAgent,
  translateEvalError,
  evalModeLabel,
  translateEvalMode,
  translateFinding,
  translateReason,
  translateStep,
  translateTraceDetail,
} from "@/i18n/analysis";
import { useI18n } from "@/i18n/language";
import { describirGrupos, resumirResolutor } from "@/i18n/resolutor";
import type { Lang, MessageKey } from "@/i18n/messages";
import { MemoryPanel } from "./MemoryPanel";
import { ReviewQueue } from "./ReviewQueue";
import { borrarLegado, hayLegado } from "./memoria-local";
import { abrirSesion, estadoDeAlias, estadoDelAprendizaje, type SesionMemoria, type VistaMemoria } from "./sesion-memoria";
import { confirmarGrupo, cuerpoCarga, cuerpoDemo, hayDecisiones, preguntaDeReemplazo, recibir, type Confirmacion, type Estado, type Solicitud } from "./solicitud";

interface SavedEval {
  fecha: string;
  dataset: { cfdi: number; movimientos: number; conciliacionesEsperadas: number; hallazgosEsperados: number };
  runs: { modo: string; descripcion: string; modelo: string | null; fecha?: string; ms: number; tokens?: { input: number; output: number }; costoUsd?: number; reporte: EvalReport }[];
}

/** src/data/eval-dificil.json: meses generados con semilla (npm run eval:dificil). */
interface HardEval {
  fecha: string;
  semillas: number[];
  datasets: { seed: number; escala: number; cfdi: number; movimientos: number }[];
  resumen: {
    modo: string;
    modelo: string | null;
    escala: number;
    corridas: number;
    fallidas: number;
    /** Corridas que la API rechazó por cuota: no miden al modelo. */
    sinMedir?: number;
    conciliacion: { precision: number | null; recall: number | null; falsas: number };
    hallazgos: { precision: number | null; recall: number | null };
    idsInventados: number;
    msPromedio: number | null;
    tokensPromedio?: number | null;
  }[];
}

const EJEMPLOS_RECURRENTES = ["recurrente-1", "recurrente-2", "recurrente-3"] as const;
type Ejemplo = "nov" | (typeof EJEMPLOS_RECURRENTES)[number];

const SEV_STATUS: Record<Finding["severidad"], "danger" | "warning" | "default"> = { alta: "danger", media: "warning", baja: "default" };
const SEV_KEY: Record<Finding["severidad"], MessageKey> = { alta: "sev.alta", media: "sev.media", baja: "sev.baja" };
const TRACE_COLOR: Record<TraceEvent["status"], "success" | "warning" | "danger" | "default"> = { ok: "success", aviso: "warning", error: "danger", omitido: "default" };
const TRACE_KEY: Record<TraceEvent["status"], MessageKey> = { ok: "trace.ok", aviso: "trace.notice", error: "trace.error", omitido: "trace.skipped" };
const AGENTS: AgentName[] = ["Parser CFDI", "Extractor bancario", "Conciliador", "Resolutor IA", "Auditor"];

const fileInputClass =
  "w-full rounded-lg border border-border bg-field px-3 py-2 text-sm text-field-foreground file:mr-3 file:rounded-md file:border-0 file:bg-default file:px-3 file:py-1 file:text-sm file:font-medium file:text-default-foreground";

// narrowSymbol: "$" en ambos idiomas, igual que los textos de hallazgos (en inglés "MX$" confunde).
const money = (n: number, locale: string) => n.toLocaleString(locale, { style: "currency", currency: "MXN", currencyDisplay: "narrowSymbol" });
const pct = (n: number, lang: Lang) => `${(n * 100).toFixed(1)}${lang === "es" ? " %" : "%"}`;
const roundPct = (ratio: number, lang: Lang) => `${Math.round(ratio * 100)}${lang === "es" ? " %" : "%"}`;

export default function Reconciler({ savedEval, hardEval }: { savedEval: SavedEval; hardEval: HardEval }) {
  const { t, lang } = useI18n();
  const [status, setStatus] = useState<Estado>({ kind: "idle" });
  const [llm, setLlm] = useState<{ llm: boolean; model: string | null; provider?: "claude" | "gemini" | "compat" | null; fallback?: string | null } | null>(null);
  const [banco, setBanco] = useState<"csv" | "text">("csv");
  const [ejemplo, setEjemplo] = useState<Ejemplo>("nov");
  const [rfc, setRfc] = useState("");
  // Lo último aplicado, aunque React no haya vuelto a pintar: dos confirmaciones seguidas no se pisan.
  const vigente = useRef<Estado>(status);
  const ultimaSolicitud = useRef(0);

  function cambiar(estado: Estado) {
    vigente.current = estado;
    setStatus(estado);
  }

  useEffect(() => {
    fetch("/api/reconcile")
      .then((r) => r.json())
      .then(setLlm)
      .catch(() => setLlm({ llm: false, model: null }));
  }, []);

  /** `armar` recibe la memoria del contexto capturado: lo que se cambie después en el formulario no influye. */
  async function enviar(datos: Omit<Solicitud, "id">, armar: (memoria: VistaMemoria["memoria"]) => RequestInit) {
    const id = ++ultimaSolicitud.current;
    cambiar({ kind: "loading", solicitud: { ...datos, id } });
    try {
      const sesion = await abrirSesion(datos.contexto);
      const res = await fetch("/api/reconcile", { method: "POST", ...armar(sesion.vista().memoria) });
      // Si la plataforma corta la función (504) la respuesta no es JSON: mostramos el código.
      const data = await res.json().catch(() => ({}));
      // El backend ya devuelve los errores en el idioma de la petición.
      cambiar(
        recibir(
          vigente.current,
          id,
          res.ok
            ? { kind: "done", result: data.result, evalReport: data.eval, sesion }
            : { kind: "error", message: data.error ?? t("status.serverError", { status: res.status }), trace: data.trace },
        ),
      );
    } catch {
      cambiar(recibir(vigente.current, id, { kind: "error", message: t("status.network") }));
    }
  }

  /** Solo pregunta si el reporte visible tiene trabajo sin terminar. Cancelar lo deja como está. */
  function puedeReemplazar(): boolean {
    const pregunta = preguntaDeReemplazo(vigente.current);
    return !pregunta || window.confirm(t(pregunta));
  }

  function runDemo() {
    if (!puedeReemplazar()) return;
    const contexto = contextoMuestra(ejemplo);
    enviar({ origen: "demo", contexto }, (memoria) => ({
      headers: { "content-type": "application/json" },
      body: cuerpoDemo({ banco, idioma: lang, ejemplo, contexto, memoria }),
    }));
  }

  function conciliarArchivos(formulario: FormData) {
    // Solo cuenta el RFC que la persona indicó; el inferido por el servidor nunca abre una memoria.
    const contexto = contextoCarga(formulario.get("rfc"));
    enviar({ origen: "carga", contexto, formulario }, (memoria) => ({ body: cuerpoCarga(formulario, { idioma: lang, contexto, memoria }) }));
  }

  function onUpload(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!puedeReemplazar()) return;
    conciliarArchivos(new FormData(e.currentTarget));
  }

  function conciliarConRfc(formulario: FormData, titular: string) {
    if (hayDecisiones(vigente.current) ? !window.confirm(t("inferred.confirm")) : !puedeReemplazar()) return;
    const otro = new FormData();
    formulario.forEach((valor, campo) => otro.append(campo, valor));
    otro.set("rfc", titular);
    setRfc(titular);
    conciliarArchivos(otro);
  }

  function onConfirm(id: number, itemId: string, decisiones: DecisionHumana[], autorizaciones: string[]) {
    // La memoria se pinta en cuanto cambia; el reporte y su aviso, en ese mismo momento y no en un cuadro posterior.
    const publicar = (estado: Estado) => flushSync(() => cambiar(estado));
    void confirmarGrupo({ leer: () => vigente.current, publicar }, id, itemId, decisiones, new Date().toISOString().slice(0, 10), autorizaciones);
  }

  const mes = ejemplo === "nov" ? null : ejemplo.slice(-1);
  const archivoEjemplo = mes === null
    ? "/sample/estado-de-cuenta-nov-2026.csv"
    : `/sample/recurrente/mes-${mes}/estado-de-cuenta-recurrente-s1-mes-${mes}.csv`;
  const loading = status.kind === "loading";

  return (
    <div className="flex flex-col gap-10">
      <section className="grid gap-5 md:grid-cols-2">
        <Card>
          <Card.Header className="gap-1.5">
            <span className="eyebrow">{t("demo.eyebrow")}</span>
            <Card.Title>{t("demo.title")}</Card.Title>
            <Card.Description>{t("demo.description")}</Card.Description>
          </Card.Header>
          <Card.Content>
            <RadioGroup
              name="ejemplo"
              value={ejemplo}
              onChange={(v) => {
                setEjemplo(v as Ejemplo);
                if (v !== "nov") setBanco("csv");
              }}
            >
              <Label>{t("demo.dataset")}</Label>
              <Radio value="nov">
                <Radio.Content>
                  <Radio.Control>
                    <Radio.Indicator />
                  </Radio.Control>
                  {t("demo.dataset.nov")}
                </Radio.Content>
              </Radio>
              {EJEMPLOS_RECURRENTES.map((valor, i) => (
                <Radio key={valor} value={valor}>
                  <Radio.Content>
                    <Radio.Control>
                      <Radio.Indicator />
                    </Radio.Control>
                    {t("demo.dataset.recurring", { n: i + 1 })}
                  </Radio.Content>
                </Radio>
              ))}
              <Description>{t("demo.dataset.recurring.help")}</Description>
            </RadioGroup>
            <RadioGroup className="mt-5" name="banco" value={banco} onChange={(v) => setBanco(v as "csv" | "text")}>
              <Label>{t("demo.format")}</Label>
              <Radio value="csv">
                <Radio.Content>
                  <Radio.Control>
                    <Radio.Indicator />
                  </Radio.Control>
                  {t("demo.csv")}
                </Radio.Content>
                <Description>{t("demo.csv.help")}</Description>
              </Radio>
              <Radio value="text" isDisabled={!llm?.llm || ejemplo !== "nov"}>
                <Radio.Content>
                  <Radio.Control>
                    <Radio.Indicator />
                  </Radio.Control>
                  {t("demo.pdf")}
                </Radio.Content>
                <Description>{t("demo.pdf.help")}</Description>
              </Radio>
            </RadioGroup>
            {ejemplo === "nov" && (
              <dl className="mt-5 grid grid-cols-3 divide-x divide-border/70 overflow-hidden rounded-xl border border-border/70 bg-background/50">
                <DatasetStat label={t("demo.stat.cfdi")} value={savedEval.dataset.cfdi} />
                <DatasetStat label={t("demo.stat.movements")} value={savedEval.dataset.movimientos} />
                <DatasetStat label={t("demo.stat.findings")} value={savedEval.dataset.hallazgosEsperados} />
              </dl>
            )}
          </Card.Content>
          <Card.Footer className="flex flex-col items-start gap-3">
            <div className="flex flex-wrap items-center gap-4">
              <Button size="lg" onPress={runDemo} isPending={loading}>
                {({ isPending }) => (
                  <>
                    {isPending ? <Spinner color="current" size="sm" /> : null}
                    {t("demo.run")}
                  </>
                )}
              </Button>
              <Link href={archivoEjemplo} target="_blank">
                {t("demo.files")}
                <Link.Icon />
              </Link>
            </div>
            <Chip size="sm" variant="soft" color={llm?.llm ? "success" : "default"}>
              {llm == null
                ? t("ai.checking")
                : !llm.llm
                  ? t("ai.off")
                  : llm.fallback
                    ? t("ai.activeFallback", { model: llm.model ?? "", fallback: llm.fallback })
                    : t("ai.active", { model: llm.model ?? "" })}
            </Chip>
          </Card.Footer>
        </Card>

        <Card>
          <Card.Header className="gap-1.5">
            <span className="eyebrow">{t("upload.eyebrow")}</span>
            <Card.Title>{t("upload.title")}</Card.Title>
            <Card.Description>{t("upload.privacy")}</Card.Description>
            {llm?.provider === "gemini" && (
              <span className="mt-2 block rounded-lg border border-warning/40 bg-warning/10 px-3 py-2.5 text-sm leading-5 text-foreground/90">{t("upload.gemini")}</span>
            )}
          </Card.Header>
          <Form onSubmit={onUpload} className="flex flex-1 flex-col gap-4">
            <Card.Content className="flex flex-col gap-4">
              <label className="flex flex-col gap-1.5 text-sm">
                <span className="font-medium">{t("upload.cfdi")}</span>
                <input name="cfdi" type="file" accept=".xml,text/xml" multiple required className={fileInputClass} />
              </label>
              <label className="flex flex-col gap-1.5 text-sm">
                <span className="font-medium">{t("upload.bank")}</span>
                <input name="banco" type="file" accept=".csv,.pdf,.txt" required className={fileInputClass} />
              </label>
              <TextField name="rfc" value={rfc} onChange={setRfc}>
                <Label>{t("upload.rfc")}</Label>
                <Input placeholder="LORM900101AB1" className="num uppercase" />
                <Description>{t("upload.rfc.help")}</Description>
              </TextField>
            </Card.Content>
            <Card.Footer className="mt-auto">
              <Button type="submit" variant="outline" isDisabled={loading}>
                {t("upload.submit")}
              </Button>
            </Card.Footer>
          </Form>
        </Card>
      </section>

      <PrivacyNote />
      <LegacyNotice />

      {status.kind === "loading" && (
        <Alert status="accent">
          <Alert.Indicator>
            <Spinner size="sm" />
          </Alert.Indicator>
          <Alert.Content>
            <Alert.Title>{t(status.solicitud.origen === "demo" ? "status.loadingDemo" : "status.loadingFiles")}</Alert.Title>
            <Alert.Description>
              <span className="mt-2 flex flex-wrap gap-2">
                {AGENTS.map((a) => (
                  <Chip key={a} size="sm" variant="soft" color="accent">
                    {translateAgent(a, lang)}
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
              <Alert.Title>{t("status.errorTitle")}</Alert.Title>
              <Alert.Description>{status.message}</Alert.Description>
            </Alert.Content>
          </Alert>
          {status.trace && status.trace.length > 0 && <Trace trace={status.trace} />}
        </div>
      )}

      {status.kind === "done" && (
        // La clave reinicia selecciones y pestañas: nada de un reporte pasa al siguiente.
        <Results
          key={status.solicitud.id}
          solicitud={status.solicitud}
          sesion={status.sesion}
          result={status.result}
          evalReport={status.evalReport}
          confirmacion={status.confirmacion}
          onConfirm={(...confirmacion) => onConfirm(status.solicitud.id, ...confirmacion)}
          onReconcileWithRfc={conciliarConRfc}
        />
      )}

      <EvalTable savedEval={savedEval} />
      <HardEvalTable hardEval={hardEval} />
    </div>
  );
}

/** Qué se guarda en el navegador y qué viaja al servidor. */
function PrivacyNote() {
  const { t } = useI18n();
  return (
    <section className="flex flex-col gap-2 text-sm text-muted">
      <h2 className="font-medium text-foreground">{t("privacy.title")}</h2>
      <p>{t("privacy.local")}</p>
      <p>{t("privacy.sent")}</p>
      <p>{t("privacy.shared")}</p>
    </section>
  );
}

/** Memoria anterior a los contextos: solo se informa de que existe, sin mostrar su contenido. */
function LegacyNotice() {
  const { t } = useI18n();
  const [estado, setEstado] = useState<"no" | "hay" | "error">("no");
  useEffect(() => {
    const legado = hayLegado();
    if (legado.ok && legado.valor) setEstado("hay");
  }, []);
  if (estado === "no") return null;
  return (
    <Alert status="warning">
      <Alert.Indicator />
      <Alert.Content>
        <Alert.Title>{t("legacy.title")}</Alert.Title>
        <Alert.Description>{t("legacy.text")}</Alert.Description>
        {estado === "error" && <p role="alert" className="mt-2 text-sm text-danger">{t("legacy.error")}</p>}
        <Button
          className="mt-3"
          size="sm"
          variant="outline"
          onPress={() => {
            if (window.confirm(t("legacy.confirm"))) setEstado(borrarLegado().ok ? "no" : "error");
          }}
        >
          {t("legacy.delete")}
        </Button>
      </Alert.Content>
    </Alert>
  );
}

const APRENDIZAJE = ["guardados", "pendientes", "temporales", "noGuardados", "olvidados"] as const;

/** Qué enseñaron las confirmaciones y qué está guardado de verdad. */
function LearningStatus({ vista, onRetry }: { vista: VistaMemoria; onRetry: () => void }) {
  const { t } = useI18n();
  if (!vista.aprendidos.length) return null;
  const estado = estadoDelAprendizaje(vista);
  return (
    <section className="flex flex-col items-start gap-1 text-sm">
      <div role="status">
        <h3 className="font-medium">{t("learning.title")}</h3>
        <p>{t("learning.learned", { n: vista.aprendidos.length })}</p>
        {APRENDIZAJE.filter((clave) => estado[clave] > 0).map((clave) => (
          <p key={clave} className="text-muted">
            {t(`learning.${clave}`, { n: estado[clave] })}
          </p>
        ))}
      </div>
      {vista.reintentable && (
        <Button className="mt-2" size="sm" variant="outline" isDisabled={vista.ocupada} onPress={onRetry}>
          {t("learning.retry")}
        </Button>
      )}
    </section>
  );
}

/** Qué decidió la persona, qué resolvió Mytro después y con qué aprendizaje. */
function ConfirmationNotice({ confirmacion, result, vista }: { confirmacion: Confirmacion; result: ReconciliationResult; vista: VistaMemoria }) {
  const { t, locale } = useI18n();
  const { decididos, sinFactura, automaticasExtra, atribuciones, pasada, noAprendidos } = confirmacion;
  const folio = (id: string) => {
    const ev = result.events.find((e) => e.id === id)!;
    return ev.folio ?? ev.sourceUuid.slice(0, 8);
  };
  const aprendizajes = [...new Set(automaticasExtra.map((m) => atribuciones[m.txnId]))];
  return (
    <Alert status={pasada === "fallida" ? "warning" : "success"}>
      <Alert.Indicator />
      <Alert.Content>
        <Alert.Title>{t("confirmation.title")}</Alert.Title>
        <div className="flex flex-col gap-2 text-sm">
          <p>{t(sinFactura ? "confirmation.humanNone" : "confirmation.human", { n: decididos, none: sinFactura })}</p>
          {pasada === "fallida" ? <p>{t("confirmation.failed")}</p> : <p>{t("confirmation.automatic", { n: automaticasExtra.length })}</p>}
          {aprendizajes.map((alias) => (
            <div key={`${alias.rfc}/${alias.tokens.join(" ")}`} className="flex flex-col gap-1">
              <ul className="flex flex-col gap-1">
                {automaticasExtra.filter((m) => atribuciones[m.txnId] === alias).map((m) => {
                  const tx = result.txns.find((x) => x.id === m.txnId)!;
                  return (
                    <li key={m.txnId} className="num">
                      {tx.id} · {tx.fecha} · {money(tx.monto, locale)} → {m.eventIds.map(folio).join(" + ")}
                    </li>
                  );
                })}
              </ul>
              <p>{t("confirmation.because", { words: alias.tokens.join(" "), client: alias.nombre })}</p>
              <p className="text-muted">{t(`confirmation.scope.${estadoDeAlias(vista, alias)}`)}</p>
            </div>
          ))}
          {noAprendidos.map(({ alias, huella }) => (
            <p key={huella}>{t("confirmation.notLearned", { words: alias.tokens.join(" "), client: alias.nombre === alias.rfc ? t("learn.unnamed") : alias.nombre })}</p>
          ))}
        </div>
      </Alert.Content>
    </Alert>
  );
}

/** Aprendizaje, avisos y panel de la memoria del reporte visible. Todo actúa sobre el contexto de su solicitud. */
function ReportMemory({ sesion, vista }: { sesion: SesionMemoria; vista: VistaMemoria }) {
  const { t } = useI18n();
  const { contexto, memoria, guardada, aviso, ocupada } = vista;
  const aprendizaje = <LearningStatus vista={vista} onRetry={() => sesion.reintentar()} />;
  if (!contexto) return aprendizaje;
  const context = contexto.tipo === "carga" ? t("memory.context.carga", { rfc: contexto.rfc }) : t(`memory.context.${contexto.serie}`);
  return (
    <>
      {aviso && (
        <Alert status="warning" role="alert">
          <Alert.Indicator />
          <Alert.Content>
            <Alert.Title>{t("memory.notice.title")}</Alert.Title>
            <Alert.Description>{t(`memory.notice.${aviso}`, { context })}</Alert.Description>
            {(aviso === "conflicto" || aviso === "recarga") && (
              <Button className="mt-3" size="sm" variant="outline" isDisabled={ocupada} onPress={() => sesion.recargar()}>
                {t("memory.reload")}
              </Button>
            )}
            {aviso === "danada" && (
              <Button
                className="mt-3"
                size="sm"
                variant="outline"
                isDisabled={ocupada}
                onPress={() => {
                  if (window.confirm(t("memory.resetConfirm", { context }))) sesion.restablecer();
                }}
              >
                {t("memory.reset")}
              </Button>
            )}
          </Alert.Content>
        </Alert>
      )}
      {aprendizaje}
      {memoria.alias.length > 0 && (
        <MemoryPanel memoria={memoria} guardada={guardada} ocupada={ocupada} contexto={context} onForget={sesion.olvidar} onForgetAll={sesion.olvidarTodo} />
      )}
    </>
  );
}

/** Carga sin RFC explícito apto: la persona puede revisar el inferido y volver a conciliar con él. */
function InferredRfc({ inferido, onSubmit }: { inferido: string; onSubmit: (rfc: string) => void }) {
  const { t } = useI18n();
  const [rfc, setRfc] = useState(inferido);
  const [invalido, setInvalido] = useState(false);
  return (
    <Alert status="accent">
      <Alert.Indicator />
      <Alert.Content>
        <Alert.Title>{t("inferred.title")}</Alert.Title>
        <Alert.Description>{t("inferred.text")}</Alert.Description>
        <Form
          className="mt-3 flex flex-wrap items-end gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            const contexto = contextoCarga(rfc);
            setInvalido(!contexto);
            if (contexto?.tipo === "carga") onSubmit(contexto.rfc);
          }}
        >
          <TextField value={rfc} onChange={setRfc}>
            <Label>{t("upload.rfc")}</Label>
            <Input className="num uppercase" />
          </TextField>
          <Button type="submit" size="sm" variant="outline">
            {t("inferred.submit")}
          </Button>
        </Form>
        {invalido && <p role="alert" className="mt-2 text-sm text-danger">{t("inferred.invalid")}</p>}
      </Alert.Content>
    </Alert>
  );
}

function Results({ solicitud, sesion, result, evalReport, confirmacion, onConfirm, onReconcileWithRfc }: {
  solicitud: Solicitud;
  sesion: SesionMemoria;
  result: ReconciliationResult;
  evalReport?: EvalReport;
  confirmacion?: Confirmacion;
  onConfirm: (itemId: string, decisiones: DecisionHumana[], autorizaciones: string[]) => void;
  onReconcileWithRfc: (formulario: FormData, rfc: string) => void;
}) {
  const { t, lang, locale } = useI18n();
  const r = result.resumen;
  const vista = useSyncExternalStore(sesion.suscribir, sesion.vista, sesion.vista);
  const txById = useMemo(() => new Map(result.txns.map((tx) => [tx.id, tx])), [result]);
  const evById = useMemo(() => new Map(result.events.map((e) => [e.id, e])), [result]);
  const cfdiByUuid = useMemo(() => new Map(result.cfdis.map((c) => [c.uuid, c])), [result]);
  const evLabel = (id: string) => {
    const e = evById.get(id);
    if (!e) return id;
    return `${e.kind === "PAGO" ? `${t("evidence.complement")} ` : ""}${e.folio ?? e.sourceUuid.slice(0, 8)} · ${e.contraparteNombre}`;
  };
  const matches = [...result.matches].sort((a, b) => (txById.get(a.txnId)!.fecha < txById.get(b.txnId)!.fecha ? -1 : 1));

  return (
    <section className="flex flex-col gap-6">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="text-title">{t("results.title")}</h2>
        <span className="num text-sm text-muted">{t("results.rfcPeriod", { rfc: result.rfcContribuyente, period: result.periodo })}</span>
      </div>

      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
        <Kpi label={t("kpi.read")} value={r.cfdis} />
        <Kpi label={t("kpi.movements")} value={r.movimientos} />
        <Kpi label={t("kpi.reconciled")} value={r.conciliados} />
        <Kpi label={t("kpi.review")} value={r.porRevisar} tone={r.porRevisar ? "warning" : undefined} />
        <Kpi label={t("kpi.findings")} value={r.hallazgos} tone={r.hallazgos ? "danger" : undefined} />
        <Kpi label={t("kpi.unsupported")} value={money(r.montoSinSoporte, locale)} tone={r.montoSinSoporte ? "danger" : undefined} />
      </div>

      {evalReport && (
        <Alert status="success">
          <Alert.Indicator />
          <Alert.Content>
            <Alert.Title>{t("accuracy.title")}</Alert.Title>
            <Alert.Description>
              <span className="mt-1 flex flex-col gap-1">
                <MetricLine label={t("accuracy.reconciliation")} m={evalReport.conciliacion} />
                <MetricLine label={t("accuracy.findings")} m={evalReport.hallazgos} />
                {evalReport.errores.map((e) => (
                  <span key={e} className="text-xs text-foreground/80">
                    · {translateEvalError(e, lang)}
                  </span>
                ))}
              </span>
            </Alert.Description>
          </Alert.Content>
        </Alert>
      )}

      {solicitud.formulario && !solicitud.contexto && (
        <InferredRfc inferido={result.rfcContribuyente} onSubmit={(rfc) => onReconcileWithRfc(solicitud.formulario!, rfc)} />
      )}
      <ReportMemory sesion={sesion} vista={vista} />
      {/* La región existe antes que el aviso: así los lectores de pantalla lo anuncian. */}
      <div role="status">{confirmacion && <ConfirmationNotice confirmacion={confirmacion} result={result} vista={vista} />}</div>

      <Tabs variant="secondary" className="w-full">
        <Tabs.ListContainer>
          <Tabs.List aria-label={t("tabs.label")}>
            <Tabs.Tab className="whitespace-nowrap" id="hallazgos">
              {t("tabs.findings", { n: result.findings.length })}
              <Tabs.Indicator />
            </Tabs.Tab>
            <Tabs.Tab className="whitespace-nowrap" id="revision">
              {t("tabs.review", { n: result.review.length })}
              <Tabs.Indicator />
            </Tabs.Tab>
            <Tabs.Tab className="whitespace-nowrap" id="conciliaciones">
              {t("tabs.matches", { n: result.matches.length })}
              <Tabs.Indicator />
            </Tabs.Tab>
            <Tabs.Tab className="whitespace-nowrap" id="agentes">
              {t("tabs.agents")}
              <Tabs.Indicator />
            </Tabs.Tab>
          </Tabs.List>
        </Tabs.ListContainer>

        <Tabs.Panel className="pt-4" id="hallazgos">
          {result.findings.length === 0 ? (
            <Alert status="success">
              <Alert.Indicator />
              <Alert.Content>
                <Alert.Title>{t("findings.none")}</Alert.Title>
              </Alert.Content>
            </Alert>
          ) : (
            <div className="grid gap-3 md:grid-cols-2">
              {result.findings.map((f, i) => {
                const text = translateFinding(f, result, lang);
                return (
                  <Alert key={i} status={SEV_STATUS[f.severidad]}>
                    <Alert.Indicator />
                    <Alert.Content>
                      <Alert.Title className="flex items-center gap-2">
                        {text.titulo}
                        <Chip size="sm" variant="soft" color={SEV_STATUS[f.severidad]}>
                          {t(SEV_KEY[f.severidad])}
                        </Chip>
                      </Alert.Title>
                      <Alert.Description>
                        {text.detalle}
                        <span className="num mt-2 block text-meta text-muted">
                          {f.code}
                          {f.cfdiUuid ? ` · ${cfdiByUuid.get(f.cfdiUuid)?.fileName ?? f.cfdiUuid}` : ""}
                          {f.txnId ? ` · ${f.txnId}` : ""}
                        </span>
                      </Alert.Description>
                    </Alert.Content>
                  </Alert>
                );
              })}
            </div>
          )}
        </Tabs.Panel>

        <Tabs.Panel className="pt-4" id="revision">
          <ReviewQueue result={result} evLabel={evLabel} vista={vista} onConfirm={onConfirm} />
        </Tabs.Panel>

        <Tabs.Panel className="pt-4" id="conciliaciones">
          <Table>
            <Table.ScrollContainer>
              <Table.Content aria-label={t("table.matches")} className="min-w-[760px]">
                <Table.Header>
                  <Table.Column>{t("table.date")}</Table.Column>
                  <Table.Column isRowHeader>{t("table.movement")}</Table.Column>
                  <Table.Column className="text-right">{t("table.amount")}</Table.Column>
                  <Table.Column>{t("table.invoices")}</Table.Column>
                  <Table.Column>{t("table.method")}</Table.Column>
                  <Table.Column className="text-right">{t("table.confidence")}</Table.Column>
                </Table.Header>
                <Table.Body>
                  {matches.map((m) => {
                    const tx = txById.get(m.txnId)!;
                    return (
                      <Table.Row key={m.txnId} id={m.txnId}>
                        <Table.Cell className="num whitespace-nowrap">{tx.fecha}</Table.Cell>
                        <Table.Cell>
                          {tx.descripcion}
                          <span className="mt-0.5 block text-xs text-muted">{m.razones.map((razon) => translateReason(razon, lang)).join(" · ")}</span>
                        </Table.Cell>
                        <Table.Cell className={`num whitespace-nowrap text-right ${tx.tipo === "abono" ? "text-success" : ""}`}>
                          {tx.tipo === "abono" ? "+" : "−"}
                          {money(tx.monto, locale)}
                        </Table.Cell>
                        <Table.Cell>
                          {m.eventIds.map((id) => (
                            <span key={id} className="block">
                              {evLabel(id)}
                            </span>
                          ))}
                        </Table.Cell>
                        <Table.Cell>
                          <Chip size="sm" variant="soft" color={m.method === "humano" ? "success" : m.method === "llm" ? "accent" : m.method === "suma" ? "warning" : "default"}>
                            {m.method === "humano" ? t("method.human") : m.method === "llm" ? t("method.llm") : m.method === "suma" ? t("method.sum") : t("method.rules")}
                          </Chip>
                          {respaldadaPorAlias(m) && (
                            <Chip className="ml-1" size="sm" variant="soft" color="accent">
                              {t("method.memory")}
                            </Chip>
                          )}
                        </Table.Cell>
                        <Table.Cell className="num whitespace-nowrap text-right">{roundPct(m.confidence, lang)}</Table.Cell>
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
  const { t, lang } = useI18n();
  const etapas = trace.flatMap((row) => (row.resolutor?.grupos.length ? [row.resolutor] : []));
  return (
    <div className="flex flex-col gap-3">
      <Table>
        <Table.ScrollContainer>
          <Table.Content aria-label={t("trace.label")} className="min-w-[640px]">
            <Table.Header>
              <Table.Column isRowHeader>{t("trace.agent")}</Table.Column>
              <Table.Column>{t("trace.step")}</Table.Column>
              <Table.Column>{t("trace.status")}</Table.Column>
              <Table.Column className="text-right">{t("trace.cost")}</Table.Column>
            </Table.Header>
            <Table.Body>
              {trace.map((row, i) => (
                <Table.Row key={i} id={i}>
                  <Table.Cell className="whitespace-nowrap font-medium">{translateAgent(row.agent, lang)}</Table.Cell>
                  <Table.Cell>
                    <span className="text-muted">{translateStep(row.step, lang)}:</span> {translateTraceDetail(row.detail, lang)}
                    {row.resolutor && (
                      <span className="mt-1 block text-xs text-muted">
                        {resumirResolutor(row.resolutor, row.llm, t).map((linea) => (
                          <span key={linea} className="block">
                            {linea}
                          </span>
                        ))}
                      </span>
                    )}
                  </Table.Cell>
                  <Table.Cell>
                    <Chip size="sm" variant="soft" color={TRACE_COLOR[row.status]}>
                      {t(TRACE_KEY[row.status])}
                    </Chip>
                  </Table.Cell>
                  <Table.Cell className="num whitespace-nowrap text-right text-xs text-muted">
                    {row.ms ? `${row.ms} ${t("unit.ms")}` : "—"}
                    {row.llm ? ` · ${row.llm.inputTokens + row.llm.outputTokens} ${t("unit.tokens")}` : ""}
                    {row.consumoParcial ? ` ${t(row.resolutor ? "resolver.partial" : "trace.partial")}` : ""}
                    {row.resolutor?.consumo === "desconocido" ? ` · ${t("resolver.unknown")}` : ""}
                    {row.llm?.fallback ? ` · ${t("trace.fallback", { model: row.llm.model })}` : ""}
                  </Table.Cell>
                </Table.Row>
              ))}
            </Table.Body>
          </Table.Content>
        </Table.ScrollContainer>
      </Table>
      {etapas.map((etapa, i) => (
        <details key={i} className="rounded-xl border border-border/70 bg-background/50 px-4 py-3 text-sm">
          <summary className="cursor-pointer font-medium">{t("resolver.details")}</summary>
          <ul className="mt-3 flex flex-col gap-3">
            {describirGrupos(etapa, t).map(({ grupo, movimientos, estado, detalles }) => (
              <li key={grupo}>
                <span className="num font-medium">{grupo}</span> <span className="num text-xs text-muted">{movimientos}</span>
                <span className="block">{estado}</span>
                {detalles && <span className="num block text-xs text-muted">{detalles}</span>}
              </li>
            ))}
          </ul>
        </details>
      ))}
    </div>
  );
}

function Kpi({ label, value, tone }: { label: string; value: string | number; tone?: "danger" | "warning" }) {
  const color = tone === "danger" ? "text-danger" : tone === "warning" ? "text-warning" : "text-foreground";
  const dot = tone === "danger" ? "bg-danger" : tone === "warning" ? "bg-warning" : "bg-muted";
  return (
    <Card className="gap-2 p-4">
      <span className="flex items-center gap-2 text-meta text-muted">
        <span aria-hidden className={`size-1.5 rounded-full ${dot}`} />
        {label}
      </span>
      <span className={`num text-title ${color}`}>{value}</span>
    </Card>
  );
}

function DatasetStat({ label, value }: { label: string; value: number }) {
  return (
    <div className="flex flex-col gap-0.5 px-4 py-3">
      <dt className="text-meta text-muted">{label}</dt>
      <dd className="num text-title">{value}</dd>
    </div>
  );
}

function MetricLine({ label, m }: { label: string; m: EvalReport["conciliacion"] }) {
  const { t, lang } = useI18n();
  return (
    <span>
      <span className="font-medium">{label}:</span> {t("accuracy.precision")} <span className="num">{pct(m.precision, lang)}</span> · {t("accuracy.coverage")}{" "}
      <span className="num">{pct(m.recall, lang)}</span>{" "}
      <span className="num text-xs text-muted">{t("accuracy.counts", { tp: m.tp, fp: m.fp, fn: m.fn })}</span>
    </span>
  );
}

function EvalTable({ savedEval }: { savedEval: SavedEval }) {
  const { t, lang, locale } = useI18n();
  return (
    <section className="flex flex-col gap-3">
      <div>
        <h2 className="text-title">{t("eval.title")}</h2>
        <p className="mt-1 text-sm text-muted">
          {t("eval.intro1")} <code className="num rounded bg-default px-1">npm run eval</code>{" "}
          {t("eval.intro2", { conc: savedEval.dataset.conciliacionesEsperadas, findings: savedEval.dataset.hallazgosEsperados })}{" "}
          {/* Zona fija: el servidor (UTC) y el navegador deben producir el mismo texto o React falla al hidratar. */}
          {new Date(savedEval.fecha).toLocaleString(locale, { timeZone: "America/Mexico_City", dateStyle: "medium", timeStyle: "short" })} {t("eval.intro3")}
        </p>
      </div>
      <Table>
        <Table.ScrollContainer>
          <Table.Content aria-label={t("eval.label")} className="min-w-[640px]">
            <Table.Header>
              <Table.Column isRowHeader>{t("eval.col.mode")}</Table.Column>
              <Table.Column className="text-right">{t("eval.col.reconciliation")}</Table.Column>
              <Table.Column className="text-right">{t("eval.col.findings")}</Table.Column>
              <Table.Column className="text-right">{t("eval.col.review")}</Table.Column>
              <Table.Column className="text-right">{t("eval.col.invented")}</Table.Column>
              <Table.Column className="text-right">{t("eval.col.time")}</Table.Column>
              <Table.Column className="text-right">{t("eval.col.tokens")}</Table.Column>
            </Table.Header>
            <Table.Body>
              {savedEval.runs.map((r) => (
                <Table.Row key={r.modo} id={r.modo}>
                  <Table.Cell>
                    {translateEvalMode(r.modo, r.descripcion, lang)}
                    {r.modelo && <span className="num ml-2 text-xs text-muted">{r.modelo}</span>}
                  </Table.Cell>
                  <Table.Cell className="num whitespace-nowrap text-right">
                    {pct(r.reporte.conciliacion.precision, lang)} / {pct(r.reporte.conciliacion.recall, lang)}
                  </Table.Cell>
                  <Table.Cell className="num whitespace-nowrap text-right">
                    {pct(r.reporte.hallazgos.precision, lang)} / {pct(r.reporte.hallazgos.recall, lang)}
                  </Table.Cell>
                  <Table.Cell className="num whitespace-nowrap text-right">{r.reporte.enRevision}</Table.Cell>
                  <Table.Cell className="num whitespace-nowrap text-right">{r.reporte.idsInventados ?? 0}</Table.Cell>
                  <Table.Cell className="num whitespace-nowrap text-right">
                    {r.ms.toLocaleString(locale)} {t("unit.ms")}
                  </Table.Cell>
                  <Table.Cell className="num whitespace-nowrap text-right">
                    {r.tokens ? (r.tokens.input + r.tokens.output).toLocaleString(locale) : "—"}
                    {/* Solo con modelos de pago: en la capa gratis de Gemini el costo es 0 y no dice nada. */}
                    {r.costoUsd ? <span className="block text-xs text-muted">~US${r.costoUsd.toFixed(4)}</span> : null}
                  </Table.Cell>
                </Table.Row>
              ))}
            </Table.Body>
          </Table.Content>
        </Table.ScrollContainer>
      </Table>
      <p className="text-sm text-muted">{t("eval.note")}</p>
    </section>
  );
}

const MODE_ORDER: Record<string, number> = { reglas: 0, "ia-csv": 1, "llm-solo": 2 };

function HardEvalTable({ hardEval }: { hardEval: HardEval }) {
  const { t, lang, locale } = useI18n();
  const avgCfdi = (escala: number) => {
    const ds = hardEval.datasets.filter((d) => d.escala === escala);
    return Math.round(ds.reduce((s, d) => s + d.cfdi, 0) / Math.max(1, ds.length));
  };
  const rows = [...hardEval.resumen].sort((a, b) => a.escala - b.escala || (a.modelo ?? "").localeCompare(b.modelo ?? "") || MODE_ORDER[a.modo] - MODE_ORDER[b.modo]);
  const p = (n: number | null) => (n == null ? "—" : pct(n, lang));
  return (
    <section className="flex flex-col gap-3">
      <div>
        <h2 className="text-title">{t("hard.title")}</h2>
        <p className="mt-1 text-sm text-muted">
          {t("hard.intro", { seeds: hardEval.semillas.length })} <code className="num rounded bg-default px-1">npm run eval:dificil</code>.{" "}
          {t("hard.lastRun")} {new Date(hardEval.fecha).toLocaleString(locale, { timeZone: "America/Mexico_City", dateStyle: "medium", timeStyle: "short" })} {t("eval.intro3")}
        </p>
      </div>
      <Table>
        <Table.ScrollContainer>
          <Table.Content aria-label={t("hard.title")} className="min-w-[860px]">
            <Table.Header>
              <Table.Column isRowHeader>{t("hard.col.size")}</Table.Column>
              <Table.Column>{t("eval.col.mode")}</Table.Column>
              <Table.Column className="text-right">{t("eval.col.reconciliation")}</Table.Column>
              <Table.Column className="text-right">{t("hard.col.false")}</Table.Column>
              <Table.Column className="text-right">{t("eval.col.findings")}</Table.Column>
              <Table.Column className="text-right">{t("eval.col.invented")}</Table.Column>
              <Table.Column className="text-right">{t("hard.col.failed")}</Table.Column>
              <Table.Column className="text-right">{t("hard.col.time")}</Table.Column>
              <Table.Column className="text-right">{t("hard.col.tokens")}</Table.Column>
            </Table.Header>
            <Table.Body>
              {rows.map((r) => {
                // Sin ninguna corrida con respuesta válida, las sumas valen 0 pero no miden nada: se muestra "—".
                const sinDatos = r.corridas - (r.sinMedir ?? 0) - r.fallidas <= 0;
                const suma = (n: number) => (sinDatos ? "—" : n);
                return (
                  <Table.Row key={`${r.escala}-${r.modo}-${r.modelo}`} id={`${r.escala}-${r.modo}-${r.modelo}`}>
                    <Table.Cell className="num whitespace-nowrap">{t("hard.size", { cfdi: avgCfdi(r.escala) })}</Table.Cell>
                    <Table.Cell>
                      {evalModeLabel(r.modo, lang)}
                      {r.modelo && <span className="num ml-2 text-xs text-muted">{r.modelo}</span>}
                    </Table.Cell>
                    <Table.Cell className="num whitespace-nowrap text-right">
                      {p(r.conciliacion.precision)} / {p(r.conciliacion.recall)}
                    </Table.Cell>
                    <Table.Cell className="num whitespace-nowrap text-right">{suma(r.conciliacion.falsas)}</Table.Cell>
                    <Table.Cell className="num whitespace-nowrap text-right">
                      {p(r.hallazgos.precision)} / {p(r.hallazgos.recall)}
                    </Table.Cell>
                    <Table.Cell className="num whitespace-nowrap text-right">{suma(r.idsInventados)}</Table.Cell>
                    <Table.Cell className="num whitespace-nowrap text-right">
                      {r.fallidas} / {r.corridas - (r.sinMedir ?? 0)}
                      {!!r.sinMedir && <span className="block text-xs text-muted">{t("hard.unmeasured", { n: r.sinMedir })}</span>}
                    </Table.Cell>
                    <Table.Cell className="num whitespace-nowrap text-right">
                      {r.msPromedio == null ? "—" : `${(r.msPromedio / 1000).toLocaleString(locale, { maximumFractionDigits: 1 })} ${t("unit.s")}`}
                    </Table.Cell>
                    <Table.Cell className="num whitespace-nowrap text-right">{r.tokensPromedio == null ? "—" : r.tokensPromedio.toLocaleString(locale)}</Table.Cell>
                  </Table.Row>
                );
              })}
            </Table.Body>
          </Table.Content>
        </Table.ScrollContainer>
      </Table>
      <p className="text-sm text-muted">{t("hard.note")}</p>
    </section>
  );
}
