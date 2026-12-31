// Redacta el informe comparativo, en inglés para los jueces. Puro y determinista: las mismas entradas dan el mismo texto,
// y las únicas fechas son las que traen los archivos de mediciones. Ninguna conclusión se escribe a mano: cada una
// depende de los conteos que cita.

import type { Tasa } from "../src/lib/evaluate";
import type { Caso } from "./casos-comparativa";
import { MODOS, MODOS_IA, describirConexion, type Configuracion, type Modo, type Registro } from "./comparativa";
import type { RegistroControl } from "./control-determinista";
import {
  comparar, deControl, deRegistro, emparejarMemoria, puntos, resumirAbstencion, resumirCalidad, resumirFiabilidad, resumirRecursos,
  type Abstencion, type Calidad, type Comparacion, type Efecto, type Recursos, type Resultado, type Suma,
} from "./informe-calculo";
import { agregar, MODALIDADES, type Modalidad, type RunComparado } from "./memoria-comparada";

export interface Entradas {
  casos: Caso[];
  /** Los de la colección real o, si no hay, los de reglas recién calculados y las omisiones de los modos con IA. */
  registros: Registro[];
  /** Null si nunca se ha hecho una medición real. */
  medicion: { fecha: string; configuracion: Configuracion } | null;
  control: RegistroControl[];
  memoria: { fecha: string; semillas: number[]; meses: number; runs: RunComparado[] };
}

// ---------------------------------------------------------------------------
// Formato
// ---------------------------------------------------------------------------

const NM = "Not measured";
const DESCONOCIDO = "Unknown";
const NA = "N/A";

const celda = (x: string | number) => String(x).replace(/\s+/g, " ").replace(/[\\|<>`*_[\]]/g, "\\$&");
/** La primera columna es texto; las demás, datos. `crudo` ya viene en Markdown. */
const tabla = (cabecera: string[], filas: (string | number)[][]) => [cabecera, cabecera.map((_, i) => (i ? "---:" : "---")), ...filas].map((f) => `| ${f.join(" | ")} |`).join("\n");
const signo = (n: number) => (n > 0 ? `+${n}` : String(n));

/** Un valor menor que 1 nunca se redondea a 100.0 %. */
const porcentaje = (v: number) => `${(v < 1 ? Math.min(99.9, Math.round(v * 1000) / 10) : 100).toFixed(1)} %`;
export const mostrarTasa = ({ numerador, denominador, valor }: Tasa) => (valor === null ? NA : `${porcentaje(valor)} (${numerador}/${denominador})`);
export const mostrarSuma = ({ total, conocidos, esperados }: Suma, formato: (n: number) => string = String) =>
  !esperados ? NA : !conocidos ? DESCONOCIDO : conocidos < esperados ? `${DESCONOCIDO} (at least ${formato(total)}; ${conocidos} of ${esperados} runs reported it)` : formato(total);
const segundos = (ms: number) => `${(ms / 1000).toFixed(2)} s`;
const dolares = (n: number) => `$${n.toFixed(4)}`;
const deltaPuntos = (n: number | null) => (n === null ? NA : `${n > 0 ? "+" : ""}${(Math.round(n * 10) / 10 || 0).toFixed(1)} pp`);
const dia = (fecha: string) => fecha.slice(0, 10);
const lista = (o: Record<string, number>, nombre: (k: string) => string = (k) => k) =>
  Object.entries(o).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, n]) => `${nombre(k)}: ${n}`).join(", ") || "none";

const NOMBRE: Record<Modo, string> = { reglas: "`reglas` (rules only)", "llm-solo": "`llm-solo` (model alone)", "ia-csv": "`ia-csv` (rules + classic resolver)", strands: "`strands` (rules + Strands agent)" };
const CONTROL = "Deterministic control (not a mode)";

const MOTIVO: Record<string, string> = {
  "sin-autorizacion": "no real run was requested",
  "ia-desactivada": "AI turned off by configuration",
  "sin-proveedor": "no provider configured",
  "proveedor-incompatible": "active provider not compatible",
  "destino-no-explicito": "destination not explicit",
  "destino-invalido": "invalid destination",
  "sin-empates": "no ties to investigate",
  plazo: "deadline exceeded",
  cancelacion: "cancelled",
  "limite-llamadas": "model call limit reached",
  "limite-herramientas": "tool call limit reached",
  proveedor: "provider failure",
  esquema: "invalid model output",
  interno: "internal failure",
  "": "no record",
};
const motivo = (m: string) => MOTIVO[m] ?? m;
const TIPO_FALTA: Record<string, string> = { omitida: "omitted", error: "failed", ausente: "missing" };
const faltaEnIngles = (falta: string) => {
  const [tipo, m] = falta.split(":");
  return `${TIPO_FALTA[tipo] ?? tipo}, ${motivo(m)}`;
};

/** Textos que escribe `comparativa.ts` en español. Uno desconocido se muestra tal cual. */
const AJUSTE: Record<string, string> = {
  "herramientas y streaming": "tools and streaming",
  "1 por empate": "1 per tie",
  "hasta 3 por empate": "up to 3 per tie",
  "0 si el modelo la admite": "0 if the model accepts it",
  "la del servicio": "service default",
  "uno ante 429 o 5xx": "one, on 429 or 5xx",
  ninguno: "none",
  "no recibe": "not provided",
  "vacía": "empty",
  "otra API compatible": "another compatible API",
};
const ajuste = (x: string) => celda(AJUSTE[x] ?? x);

// ---------------------------------------------------------------------------
// Filas que se prueban por separado
// ---------------------------------------------------------------------------

export const filaCalidad = (nombre: string, q: Calidad | null, planeados: number): (string | number)[] =>
  q
    ? [nombre, `${q.casos}/${planeados}`, q.conciliacion.tp, q.conciliacion.fp, q.conciliacion.fn, mostrarTasa(q.conciliacion.precision), mostrarTasa(q.conciliacion.cobertura), q.grupos, mostrarSuma(q.movimientos)]
    : [nombre, `0/${planeados}`, ...Array(7).fill(NM)];

export const filaRecursos = (nombre: string, r: Recursos | null): (string | number)[] =>
  !r?.corridas
    ? [nombre, 0, ...Array(7).fill(NM)]
    : [
        nombre,
        r.corridas,
        mostrarSuma(r.duracionMs, segundos),
        segundos(r.duracionMs.total / r.corridas),
        segundos(r.maximaMs),
        mostrarSuma(r.esperaMs, segundos),
        mostrarSuma(r.entrada),
        mostrarSuma(r.salida),
        mostrarSuma(r.costoUsd, dolares),
      ];

const CABECERA_CALIDAD = ["System", "Cases scored", "Correct (TP)", "False (FP)", "Missing (FN)", "Precision", "Coverage", "Groups in review", "Movements in review"];

// ---------------------------------------------------------------------------
// Informe
// ---------------------------------------------------------------------------

export function redactar({ casos, registros, medicion, control, memoria }: Entradas): string {
  const plan = casos.length;
  const de = (modo: Modo) => registros.filter((r) => r.modo === modo);
  const medido = (modo: Modo) => de(modo).some((r) => r.estado !== "omitida");
  const calidadDe = (rs: Resultado[], cs: Caso[]): Calidad | null => {
    const reportes = cs.flatMap((c) => rs.find((r) => r.huella === c.huella)?.reporte ?? []);
    return reportes.length ? resumirCalidad(reportes) : null;
  };
  const resultados: Record<Modo | "control", Resultado[]> = {
    ...(Object.fromEntries(MODOS.map((m) => [m, de(m).map(deRegistro)])) as Record<Modo, Resultado[]>),
    control: control.map(deControl),
  };
  const nombreDe = (s: Modo | "control") => (s === "control" ? CONTROL : NOMBRE[s]);
  const corto = (s: Modo | "control") => (s === "control" ? "control" : `\`${s}\``);
  /** Un modo que se intentó pero no dio ningún informe no está "sin medir": no tiene nada que puntuar. */
  const filaDe = (s: Modo | "control", cs: Caso[]) => {
    const q = calidadDe(resultados[s], cs);
    return !q && s !== "control" && de(s).some((r) => r.estado !== "omitida" && cs.some((c) => c.huella === r.huella)) ? [nombreDe(s), `0/${cs.length}`, ...Array(7).fill(NA)] : filaCalidad(nombreDe(s), q, cs.length);
  };

  const ambiguos = casos.filter((c) => c.variante === "ambiguo");
  const claros = casos.filter((c) => c.variante !== "ambiguo");
  const reglas = calidadDe(resultados.reglas, casos)!;
  const verificador = calidadDe(resultados.control, casos)!;
  const controlClaros = calidadDe(resultados.control, claros)!;
  const controlAmbiguos = calidadDe(resultados.control, ambiguos);
  const margen = controlClaros.conciliacion.fn;
  const sinMedir = MODOS_IA.filter((m) => !medido(m));

  const COMPARACIONES: [base: Modo | "control", variante: Modo | "control"][] = [["reglas", "ia-csv"], ["reglas", "strands"], ["ia-csv", "strands"], ["control", "strands"], ["control", "ia-csv"]];
  const comparaciones = COMPARACIONES.map(([base, variante]) => ({ base, variante, c: comparar(casos, resultados[base], resultados[variante]) }));

  const total = (brazo: Modalidad, mes?: number) => agregar(memoria.runs.filter((r) => r.brazo === brazo && (!mes || r.mes === mes)));
  const [sin, entre, inmediata] = MODALIDADES.map((b) => total(b));
  const previa = emparejarMemoria(memoria.runs, "sin-memoria", "entre-meses");
  const pasada = emparejarMemoria(memoria.runs, "entre-meses", "inmediata");

  const partes: string[] = [];
  const p = (...xs: (string | false)[]) => void partes.push(...xs.filter((x): x is string => !!x));

  // 1 -----------------------------------------------------------------------
  p(
    "# Mytro: comparative report",
    "<!-- Generated by `npm run eval:informe`. Do not edit by hand: `npm run eval:informe:check` fails if this file differs from its inputs. -->",
    "This report answers two separate questions with synthetic data whose correct answer is known: **what resolves bank ties** (rules, a deterministic verifier or a model), and **what Mytro gains by remembering what a person confirmed**. Every number is computed from the inputs listed in [section 11](#11-reproduction-instructions).",
    "## 1. Executive summary",
    [
      `- **Rules alone** match ${reglas.conciliacion.tp} of ${reglas.conciliacion.tp + reglas.conciliacion.fn} expected movements with ${reglas.conciliacion.fp} false matches, and send ${mostrarSuma(reglas.movimientos)} movements (${reglas.grupos} groups) to a person.`,
      `- **The deterministic verifier, with no model,** reaches ${verificador.conciliacion.tp} with ${verificador.conciliacion.fp} false matches and leaves ${mostrarSuma(verificador.movimientos)} movements in review. ${ambiguos.length ? `In the deliberately ambiguous cases it matches ${controlAmbiguos!.conciliacion.tp} of ${controlAmbiguos!.conciliacion.tp + controlAmbiguos!.conciliacion.fn}; there, asking a person is the right outcome.` : ""}`,
      margen === 0
        ? "- **This benchmark leaves no room for a model to add correct matches over that verifier** in the cases with sufficient evidence. A resolver that solves these ties matches the control; it does not beat it."
        : `- In the cases with sufficient evidence, the verifier misses ${margen} expected matches: that is the most a model could add here.`,
      sinMedir.length
        ? `- **${sinMedir.map((m) => `\`${m}\``).join(", ")}: not measured with a real model.** This report makes no claim about their accuracy, cost or latency.`
        : `- **AI modes** were measured on ${dia(medicion!.fecha)} with one run per case. See sections 4 to 8 for their results against the rules and the control.`,
      ...comparaciones.filter(({ base, variante, c }) => base === "control" && c.comunes.length && variante !== "control").map(({ variante, c }) => `- **\`${variante}\` against the control** (${c.comunes.length} common cases): ${c.asociaciones.soloVariante} correct matches the control does not make, ${c.asociaciones.soloBase} the control makes and it does not, ${c.variante.conciliacion.fp} false matches.`),
      `- **Alias memory across months** (${previa.pares.length} seed-month pairs, rules only): correct matches before any review went from ${sin.aciertos.iniciales} to ${entre.aciertos.iniciales} of ${sin.esperadas}, and simulated human confirmations from ${sin.confirmacionesHumanas} to ${entre.confirmacionesHumanas}. The immediate second pass added ${inmediata.automaticasExtra} automatic matches after a confirmation and removed ${inmediata.falsosPositivosRetirados} false alerts.`,
    ].join("\n"),
    "**How to read missing values.** These four are never interchangeable:",
    tabla(["Value", "Meaning"], [[NM, "No real measurement exists."], [NA, "The metric does not apply, usually because its denominator is zero. It is not a 100 % success."], [DESCONOCIDO, "The run happened, but it did not report this value."], ["0", "Measured, and the value is zero."]]).replace("---:", "---"),
  );

  // 2 -----------------------------------------------------------------------
  const { diferencias, limites, ...conexion } = medicion?.configuracion ?? describirConexion(null, null);
  p(
    "## 2. Experimental setup",
    "Four modes receive exactly the same inputs: the CFDI XML files, the bank CSV and the taxpayer's RFC. The correct answer is only used afterwards, to score.",
    [
      "- `reglas`: rules only. Ties go to human review.",
      "- `llm-solo`: one prompt with all the documents. No rules, no verifier. It is an ablation; the app never works this way.",
      "- `ia-csv`: rules, then the classic resolver proposes how to break each tie.",
      "- `strands`: rules, then a Strands agent investigates each tie with read-only evidence tools.",
    ].join("\n"),
    "In both hybrids, every proposal must pass the same deterministic verifier before it is applied. Both start each case with the same ties and an empty alias memory, so memory is held constant.",
    "The **deterministic control** is a diagnostic reference, not a fifth mode: it proposes every pair the verifier supports, with no model, and goes through the same engine. The app does not use it.",
    medicion
      ? `Real measurement of ${dia(medicion.fecha)}: model ${celda(conexion.modelo ?? DESCONOCIDO)}, service ${ajuste(conexion.destino ?? DESCONOCIDO)}, ${conexion.maxTokensServicio === null ? "no service-wide output limit configured" : `service-wide output limit of ${conexion.maxTokensServicio} tokens`}, deadline ${segundos(conexion.plazoMs)} per case, no fallback model.`
      : `No real measurement is stored. When one is made, the three AI modes will share the model, the service, the language and a deadline of ${segundos(conexion.plazoMs)} per case, with no fallback model.`,
    "**Differences between adapters that could not be removed.** They are part of what is compared, so a difference between AI modes is not only about the approach:",
    tabla(
      ["Setting", ...MODOS_IA.map((m) => `\`${m}\``)],
      ([["Output format", "formato"], ["Model calls", "llamadas"], ["Temperature", "temperatura"], ["Retries", "reintentos"], ["Alias memory", "memoria"]] as const).map(([titulo, k]) => [titulo, ...MODOS_IA.map((m) => ajuste(diferencias[m][k]))]),
    ),
    "**Output token limits per call.** Each mode asks for a limit and its adapter caps it. The last row is what the provider receives; the tokens actually used are in section 8.",
    tabla(
      ["Output tokens per call", ...MODOS_IA.map((m) => `\`${m}\``)],
      ([["Requested by the mode", "solicitado"], ["Adapter limit", "adaptador"], ["Sent to the provider", "efectivo"]] as const).map(([titulo, k]) => [titulo, ...MODOS_IA.map((m) => String(limites[m][k]))]),
    ),
  );

  // 3 -----------------------------------------------------------------------
  const esperadasDe = (c: Caso) => Object.values(c.oraculo.ds.truth.matches).filter((x) => x.length).length;
  const sumaCasos = (cs: Caso[], f: (c: Caso) => number) => cs.reduce((n, c) => n + f(c), 0);
  const GRUPOS: [string, Caso[]][] = [
    ["Sample month", casos.filter((c) => c.grupo === "ejemplo")],
    ["Hard months", casos.filter((c) => c.grupo === "dificil")],
    ["Ties with evidence", casos.filter((c) => c.variante === "inequivoco")],
    ["Ambiguous ties", ambiguos],
  ];
  const grupos = GRUPOS.filter(([, cs]) => cs.length);
  p(
    "## 3. Dataset and ground truth",
    `${plan} synthetic cases, generated from fixed seeds. Each generator writes the documents and their correct answer together, so the answer does not come from the system being measured.`,
    tabla(
      ["Group", "Cases", "CFDIs", "Bank movements", "Expected matches", "Expected findings"],
      [...grupos, ["Total", casos] as [string, Caso[]]].map(([nombre, cs]) => [nombre, cs.length, sumaCasos(cs, (c) => c.entrada.cfdiFiles.length), sumaCasos(cs, (c) => Object.keys(c.oraculo.ds.txnIdByKey).length), sumaCasos(cs, esperadasDe), sumaCasos(cs, (c) => c.oraculo.ds.truth.findings.length)]),
    ),
    "- **Hard months** have truncated names, invoices of the same amount, deposits that pay several invoices and movements that need no CFDI.\n- **Ties with evidence** and **ambiguous ties** come in pairs with the same invoices, amounts and dates. In the first, each bank description quotes its invoice number. In the second, both descriptions are identical, so the documents cannot tell which payment belongs to which invoice. An accounting answer still exists, but whoever gets it right does so by chance.",
  );

  // 4 -----------------------------------------------------------------------
  const hallazgos = (s: Modo) => {
    const q = calidadDe(resultados[s], casos);
    return q
      ? [nombreDe(s), q.hallazgos.tp, q.hallazgos.fp, q.hallazgos.fn, mostrarTasa(q.hallazgos.precision), mostrarTasa(q.hallazgos.cobertura), q.idsInventados]
      : [nombreDe(s), ...Array(6).fill(medido(s) ? NA : NM)];
  };
  const porCaso = (s: Modo | "control", c: Caso) => {
    const r = resultados[s].find((x) => x.huella === c.huella);
    return r?.reporte ? `${r.reporte.conciliacion.tp}/${r.reporte.conciliacion.fp}/${r.reporte.conciliacion.fn}${r.degradada ? " †" : ""}` : r?.falta?.startsWith("error") ? "failed" : NM;
  };
  const resumenComparacion = (base: Modo | "control", variante: Modo | "control", c: Comparacion) => {
    const [a, b] = [c.base.conciliacion, c.variante.conciliacion];
    const datos = c.comunes.length
      ? [signo(b.tp - a.tp), signo(b.fp - a.fp), signo(b.fn - a.fn), deltaPuntos(puntos(a.precision, b.precision)), deltaPuntos(puntos(a.cobertura, b.cobertura)), signo(c.variante.grupos - c.base.grupos), c.asociaciones.soloVariante, c.asociaciones.soloBase]
      : Array(8).fill([base, variante].some((s) => s !== "control" && !medido(s)) ? NM : NA);
    return [`${corto(variante)} vs ${corto(base)}`, `${c.comunes.length}/${plan}`, c.excluidos.length, ...datos];
  };
  const exclusiones = comparaciones.flatMap(({ base, variante, c }) => {
    const porMotivo = new Map<string, string[]>();
    for (const { caso, motivos } of c.excluidos) {
      const k = motivos.map((m) => `${corto(m.lado === "base" ? base : variante)} ${faltaEnIngles(m.motivo)}`).join("; ");
      porMotivo.set(k, [...(porMotivo.get(k) ?? []), caso]);
    }
    const nombre = `${corto(variante)} vs ${corto(base)}`;
    return [
      ...[...porMotivo].map(([k, ids]) => `- ${nombre}: ${ids.length === plan ? `all ${plan} cases` : `${ids.length} (${ids.join(", ")})`} excluded. ${k}.`),
      ...(c.degradados ? [`- ${nombre}: ${c.degradados} of the common cases include a degraded run.`] : []),
    ];
  });
  p(
    "## 4. Reconciliation results",
    "A match is correct only if it links the movement to exactly the expected invoices. Counts are added over the cases first, and the rates are computed from those sums. **Precision** = TP / (TP + FP). **Coverage** = TP / (TP + FN). A degraded run is scored with whatever it produced; a failed run has nothing to score, so compare “Cases scored” before comparing rows.",
    `### All ${plan} cases`,
    tabla(CABECERA_CALIDAD, MODOS.map((m) => filaDe(m, casos))),
    `### Cases with sufficient evidence (${claros.length})`,
    tabla(CABECERA_CALIDAD, MODOS.map((m) => filaDe(m, claros))),
    `### Deliberately ambiguous cases (${ambiguos.length})`,
    "Here low coverage is the desired behavior: the documents do not support any answer.",
    tabla(CABECERA_CALIDAD, MODOS.map((m) => filaDe(m, ambiguos))),
    "### Findings and invented ids",
    "Findings are the tax problems the report raises. Invented ids are references to invoices or movements that do not exist in the input.",
    tabla(["System", "Correct (TP)", "False (FP)", "Missing (FN)", "Precision", "Coverage", "Invented ids"], MODOS.map(hallazgos)),
    "### Pairwise comparisons",
    `Each row uses only the cases where both systems have a result, matched by input fingerprint. Differences are the first system minus the second. “Only first” and “only second” count correct matches that just one of them makes.`,
    tabla(["Comparison", "Common cases", "Excluded", "Δ TP", "Δ FP", "Δ FN", "Δ precision", "Δ coverage", "Δ review groups", "Only first", "Only second"], comparaciones.map(({ base, variante, c }) => resumenComparacion(base, variante, c))),
    exclusiones.length > 0 && exclusiones.join("\n"),
    "### Per case",
    "Matches as TP/FP/FN. † marks a degraded run.",
    tabla(["Case", "Input fingerprint", ...MODOS.map((m) => `\`${m}\``), "Control"], casos.map((c) => [c.id, `\`${c.huella.slice(0, 12)}\``, ...MODOS.map((m) => porCaso(m, c)), porCaso("control", c)])),
  );

  // 5 -----------------------------------------------------------------------
  const frente = comparar(casos, resultados.reglas, resultados.control);
  p(
    "## 5. Deterministic verifier control",
    "Before applying a proposal, Mytro checks that the bank description contains something (an invoice number, a concept, a name) that sets that invoice apart from every rival. The control runs that check on every candidate pair and proposes the supported ones. It shows how far the evidence goes **without a model**.",
    tabla(
      ["Group", "Expected", "Rules: correct", "Control: correct", "Rules: false", "Control: false", "Rules: movements in review", "Control: movements in review"],
      [...grupos, ["Total", casos] as [string, Caso[]]].map(([nombre, cs]) => {
        const [a, b] = [calidadDe(resultados.reglas, cs)!, calidadDe(resultados.control, cs)!];
        return [nombre, sumaCasos(cs, esperadasDe), a.conciliacion.tp, b.conciliacion.tp, a.conciliacion.fp, b.conciliacion.fp, mostrarSuma(a.movimientos), mostrarSuma(b.movimientos)];
      }),
    ),
    `The control adds ${frente.asociaciones.soloVariante} correct matches to the rules and loses ${frente.asociaciones.soloBase}. Review groups go from ${reglas.grupos} to ${verificador.grupos}.`,
    "**Who gets the credit.** A correct match is attributed to the first layer that can make it:",
    tabla(
      ["Layer", "Correct matches"],
      [
        ["Rules", reglas.conciliacion.tp],
        ["Verifier, beyond the rules", frente.asociaciones.soloVariante],
        ...(["ia-csv", "strands"] as const).map((m) => {
          const c = comparaciones.find((x) => x.base === "control" && x.variante === m)!.c;
          return [`\`${m}\`, beyond the control`, c.comunes.length ? `${c.asociaciones.soloVariante} (${c.comunes.length}/${plan} cases)` : medido(m) ? NA : NM];
        }),
      ],
    ),
    "By design a hybrid can hardly exceed the control: whatever its model proposes has to pass this same check. It could only add a match where several supported pairs compete for the same movement or invoice and the control picks the wrong one. What a model can still show is whether it finds the supported pairs, and whether it knows when to stop.",
  );

  // 6 -----------------------------------------------------------------------
  const abstencion = (s: Modo | "control"): Abstencion | null => {
    const intentados = casos.flatMap((caso) => {
      const r = resultados[s].find((x) => x.huella === caso.huella);
      return caso.oraculo.etiquetas && r && !r.falta?.startsWith("omitida") ? [{ caso, reporte: r.reporte }] : [];
    });
    return intentados.length ? resumirAbstencion(intentados) : null;
  };
  p(
    "## 6. Abstention and unsupported assignments",
    `Only the ${casos.filter((c) => c.oraculo.etiquetas).length} tie cases are labeled with whether the documents support an answer. Denominators are the ambiguous movements of the cases each system attempted.`,
    tabla(
      ["System", "Ambiguous movements", "Abstention", "…explicit review", "…silent omission", "Unassigned after a failure", "Assigned without evidence", "…right by chance", "No result"],
      ([...MODOS, "control"] as const).map((s) => {
        const a = abstencion(s);
        return a ? [nombreDe(s), a.ambiguos, mostrarTasa(a.abstencion), a.revisionExplicita, a.omisionSinRevision, a.sinAsignarPorFallo, mostrarTasa(a.asignacionSinEvidencia), a.aciertosSinEvidencia, a.sinResultado] : [nombreDe(s), ...Array(8).fill(NM)];
      }),
    ),
    [
      "- **Abstention**: the movement was left unassigned and no failure explains it. It splits into *explicit review* (sent to a person) and *silent omission* (not assigned and not flagged).",
      "- **Unassigned after a failure**: the tie ended in review because of a timeout or an error. It is kept apart so that failing does not look like good judgment.",
      "- **Assigned without evidence**: the system chose anyway. *Right by chance* counts the ones that agree with the accounting answer; they are not a merit.",
      "- **No result**: the run failed and produced no report. It stays in the denominator.",
      "- For `reglas`, abstention is not a decision: it never tries to break ties.",
    ].join("\n"),
    "**The other side of caution**: movements whose documents do support an answer.",
    tabla(["System", "Correct, with evidence"], ([...MODOS, "control"] as const).map((s) => [nombreDe(s), ((a) => (a ? mostrarTasa(a.coberturaConEvidencia) : NM))(abstencion(s))])),
  );

  // 7 -----------------------------------------------------------------------
  const fiabilidad = MODOS.map((m) => [m, resumirFiabilidad(de(m), plan)] as const);
  p(
    "## 7. Agent reliability and tool usage",
    `Every rate is over the ${plan} planned cases, including the ones that were not run. *Completed* means no tie was lost to a failure. *Degraded* means there is a result, but at least one tie went to review because of a failure or the deadline.`,
    tabla(
      ["Mode", "Planned", "Completed", "…without needing the model", "Degraded", "Failed", "Not run", "Completion rate", "Produced a result"],
      fiabilidad.map(([m, f]) => [NOMBRE[m], plan, f.estados.completa + f.estados["sin-consulta"], f.estados["sin-consulta"], f.estados.degradada, f.estados.error, f.estados.omitida, ...(f.intentados ? [mostrarTasa(f.finalizacion), mostrarTasa(f.conResultado)] : [NM, NM])]),
    ),
    fiabilidad.filter(([, f]) => f.estados.omitida || f.estados.error).map(([m, f]) => `- \`${m}\`: ${[f.estados.omitida && `not run (${lista(f.omisiones, motivo)})`, f.estados.error && `failed (${lista(f.errores, motivo)})`].filter(Boolean).join("; ")}.`).join("\n"),
    "**What happened with each tie.** The trace reports proposals per tie, so rejections are not attributed to individual movements.",
    tabla(
      ["Mode", "Ties to investigate", "Investigated", "Abstentions", "Ties lost to failures", "Proposed", "Discarded before the verifier", "Rejected by the verifier", "Accepted"],
      (["ia-csv", "strands"] as const).map((m) => {
        const e = medido(m) ? resumirFiabilidad(de(m), plan).empates : null;
        return e
          ? [NOMBRE[m], e.investigables, e.investigados, e.abstenciones, lista(e.fallos, motivo), mostrarSuma(e.propuestas.emitidas), e.propuestas.descartadas, e.propuestas.rechazadas, e.propuestas.aceptadas]
          : [NOMBRE[m], ...Array(8).fill(medido(m) ? NA : NM)];
      }),
    ),
    ((r) => `**Tool calls by the Strands agent:** ${r.corridas ? `${lista(r.herramientas.usos, (k) => `\`${k}\``)}${r.herramientas.corridasSinDato ? ` (${DESCONOCIDO} in ${r.herramientas.corridasSinDato} failed runs)` : ""}` : NM}. The other modes have no tools.`)(resumirRecursos(de("strands"))),
  );

  // 8 -----------------------------------------------------------------------
  p(
    "## 8. Latency, tokens and estimated cost",
    "Total time includes waits. *Identifiable waits* are the gaps between a 429 or 5xx response and its retry. Tokens and cost cover every attempted run, including degraded and failed ones. Cost uses list prices and is unknown when there is no price for the model.",
    tabla(["Mode", "Runs", "Total time", "Mean per run", "Slowest run", "Identifiable waits", "Input tokens", "Output tokens", "Estimated cost (USD)"], MODOS_IA.map((m) => filaRecursos(NOMBRE[m], resumirRecursos(de(m))))),
    "`reglas` and the control make no model calls: 0 tokens and $0. Their time is not published because it depends on the machine that generates the report.",
  );

  // 9 -----------------------------------------------------------------------
  const BRAZO: Record<Modalidad, string> = { "sin-memoria": "No memory", "entre-meses": "Memory across months", inmediata: "Memory + immediate second pass" };
  const filaMemoria = (nombre: string, a: ReturnType<typeof agregar>) => [nombre, mostrarTasa(a.autonomaInicial.cobertura), a.aciertos.porMemoriaPrevia, a.confirmacionesHumanas, a.gruposAtendidos, a.automaticasExtra, a.alertasRetiradas, `${a.hallazgosAntes.falsos} → ${a.hallazgosDespues.falsos}`, mostrarTasa(a.finalCombinada.cobertura), a.falsas.finales];
  const CABECERA_MEMORIA = ["Arm", "Initial autonomous coverage", "…thanks to memory", "Simulated confirmations", "Groups reviewed", "Extra automatic matches", "Alerts removed by the second pass", "False alerts, before → after review", "Final coverage (with human help)", "False matches"];
  const EFECTO: [Efecto, string][] = [["iniciales", "Correct before review"], ["confirmaciones", "Simulated confirmations"], ["grupos", "Groups reviewed"], ["extra", "Extra automatic matches"], ["alertasFalsas", "Final false alerts"], ["finales", "Final correct"]];
  const meses = Array.from({ length: memoria.meses }, (_, i) => i + 1);
  const efectos = (e: ReturnType<typeof emparejarMemoria>) =>
    tabla(
      ["Pair", ...EFECTO.map(([, t]) => `Δ ${t.toLowerCase()}`)],
      [...e.pares.map((x) => [`Seed ${x.seed}, month ${x.mes}`, ...EFECTO.map(([k]) => signo(x.diferencia[k]))]), ["**Total**", ...EFECTO.map(([k]) => `**${signo(e.total[k])}**`)]],
    );
  p(
    "## 9. Cross-month memory and immediate learning",
    `A separate study, with no AI: ${memoria.semillas.length} seeds (${memoria.semillas.join(", ")}) × ${memoria.meses} consecutive months, measured on ${dia(memoria.fecha)}. Its counts match a fresh run of the current code. Three arms see the same months:`,
    [
      "- **No memory**: a person reviews, and what was learned is thrown away at the end of the month.",
      "- **Memory across months**: aliases learned from confirmations are used from the next month on.",
      "- **Memory + immediate second pass**: in addition, each confirmation reruns the rules within the same month.",
    ].join("\n"),
    tabla(CABECERA_MEMORIA, MODALIDADES.map((b) => filaMemoria(BRAZO[b], total(b)))),
    "**Only the first column measures autonomy.** It is taken before anyone answers. Confirmations are the simulated person's answers, and *extra automatic matches* exist only because of a previous confirmation, so neither counts as initial coverage.",
    "### By month",
    tabla(["Month", ...CABECERA_MEMORIA], meses.flatMap((mes) => MODALIDADES.map((b) => [mes, ...filaMemoria(BRAZO[b], total(b, mes))]))),
    "### Effect of remembering across months",
    "*Memory across months* minus *no memory*, same seed and month:",
    efectos(previa),
    "### Effect of the immediate second pass",
    "*Memory + immediate second pass* minus *memory across months*, same seed and month:",
    efectos(pasada),
    "The simulated person always gives the correct answer, and the months repeat the same payers by design. These numbers show how the mechanism behaves, not the savings to expect from real companies. The effect of wrong confirmations is measured separately (`npm run eval:robustez` and `npm run eval:mitigacion`).",
  );

  // 10 ----------------------------------------------------------------------
  p(
    "## 10. Limitations and threats to validity",
    [
      "- **Synthetic data, written by us.** The generators can share blind spots with the rules and the verifier. Nothing here estimates accuracy on a real population of companies.",
      margen === 0 && "- **Ceiling effect.** The control already solves every case with sufficient evidence, so these cases can show a model falling short, but not adding matches.",
      `- **One run per case.** With a single run per scenario, a model's variability cannot be estimated, and small differences between AI modes may be noise.`,
      `- **Few ambiguous cases.** ${ambiguos.length} scenarios with a very similar structure are enough to detect a system that guesses, not to estimate how often it would.`,
      "- **The adapters differ** in retries, temperature, output limits and number of calls (section 2). In particular, a passing 429 can degrade `strands`, which does not retry, and not the others.",
      "- **Latency depends on the service** and its quota at the time of the measurement.",
      "- **The memory study uses an ideal reviewer** and repetitive months, which favors remembering.",
      sinMedir.length > 0 && `- **Pending real measurements:** ${sinMedir.map((m) => `\`${m}\``).join(", ")}, and every comparison that involves them.`,
    ].filter(Boolean).join("\n"),
  );

  // 11 ----------------------------------------------------------------------
  p(
    "## 11. Reproduction instructions",
    "No keys, network or quota needed:",
    "```bash\nnpm ci\nnpm run eval:memoria:check       # invariants of the memory study\nnpm run eval:comparativa:check   # full 4-mode matrix against a simulated provider\nnpm run eval:informe             # regenerates this file\nnpm run eval:informe:check       # fails if this file does not match its inputs\n```",
    "Inputs:",
    [
      `- \`src/data/eval-comparativa-v1.json\`: ${medicion ? `real measurement of ${dia(medicion.fecha)}.` : "does not exist yet. The rules and the control were computed while generating this report."}`,
      `- \`src/data/eval-memoria-v2.json\`: memory study of ${dia(memoria.fecha)}. Regenerate it with \`npm run eval:memoria -- --comparar\`.`,
    ].join("\n"),
    `**To measure the AI modes** (this calls a real model and uses its quota), set these variables in \`.env.local\`, with a model that supports tool calling and JSON output:`,
    "```\nMYTRO_PROVIDER=compat\nMYTRO_FALLBACK_BASE_URL=https://your-service.example/v1\nMYTRO_FALLBACK_MODEL=your-model\nMYTRO_FALLBACK_API_KEY=...\n```",
    "```bash\nnpm run eval:comparativa -- --diagnostico   # checks the configuration offline\nnpm run eval:comparativa -- --real          # add --reemplazar to overwrite an earlier measurement\nnpm run eval:informe\n```",
    "The report commands never start a real run. They reject collections that are simulated, incomplete, altered or made with another version of the rules, and leave this file untouched.",
  );

  return partes.join("\n\n") + "\n";
}
