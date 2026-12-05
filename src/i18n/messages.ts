// Textos de la interfaz en inglés (predeterminado) y español.
// Las claves de `en` y `es` deben coincidir: TypeScript marca cualquier clave que falte en español.

export const LANGS = ["en", "es"] as const;
export type Lang = (typeof LANGS)[number];

export const DEFAULT_LANG: Lang = "en";
export const LANG_COOKIE = "mytro-lang";

export const LOCALE: Record<Lang, string> = { en: "en-US", es: "es-MX" };

export function isLang(value: unknown): value is Lang {
  return value === "en" || value === "es";
}

const en = {
  "nav.language": "Language",
  "nav.theme.toLight": "Switch to light theme",
  "nav.theme.toDark": "Switch to dark theme",

  "meta.title": "Mytro — CFDI reconciliation with AI agents",
  "meta.description": "Reconcile your electronic invoices (CFDI) against your bank statement and catch tax problems before you file.",

  "hero.eyebrow": "CFDI reconciliation with AI agents",
  "hero.title": "Reconcile your invoices with your bank statement",
  "hero.lead":
    "Upload your electronic invoices (CFDI, issued through the SAT) and your bank statement. Mytro matches each invoice with its bank movement and tells you what to fix before filing: expenses without an invoice, income that was never invoiced, missing payment complements and more.",
  "footer.note": "Sample data is fictional. Mytro does not replace an accountant's advice. Built for the Zyrelyx Global AI Hackathon 2026.",

  "demo.eyebrow": "Start here",
  "demo.title": "Try it with sample data",
  "demo.description": "One fictional freelancer's month, with real problems planted in it. We know the right answer, so we measure accuracy live.",
  "demo.format": "Bank statement format",
  "demo.csv": "CSV",
  "demo.csv.help": "Deterministic reading, no AI",
  "demo.pdf": "Text copied from a PDF",
  "demo.pdf.help": "The AI extractor reads the document and checks the balances",
  "demo.stat.cfdi": "CFDI",
  "demo.stat.movements": "Movements",
  "demo.stat.findings": "Expected findings",
  "demo.run": "Reconcile sample data",
  "demo.files": "View sample files",
  "ai.checking": "Checking AI…",
  "ai.active": "AI active · {model}",
  "ai.off": "AI not configured: ties go to human review",

  "upload.eyebrow": "With your own files",
  "upload.title": "Reconcile your files",
  "upload.privacy": "Files are processed in memory and Mytro does not store them.",
  "upload.gemini":
    "This demo's AI uses Gemini's free tier, and Google may use what is sent to it to improve its products. Upload test or anonymized data, not real invoices.",
  "upload.cfdi": "Month's CFDI (XML, several files)",
  "upload.bank": "Bank statement (CSV, PDF or TXT)",
  "upload.rfc": "Your RFC (tax ID)",
  "upload.rfc.help": "Optional; if you leave it blank, it is inferred from the CFDI",
  "upload.submit": "Reconcile",

  "status.loadingDemo": "Reconciling the sample data…",
  "status.loadingFiles": "Reconciling your files…",
  "status.errorTitle": "Reconciliation could not be completed",
  "status.serverError": "The server responded {status}. Try again or use the CSV.",
  "status.network": "Could not reach the server.",

  "results.title": "Result",
  "results.rfcPeriod": "RFC {rfc} · period {period}",
  "kpi.read": "CFDI read",
  "kpi.movements": "Movements",
  "kpi.reconciled": "Reconciled",
  "kpi.review": "To review",
  "kpi.findings": "Findings",
  "kpi.unsupported": "Unsupported",
  "accuracy.title": "Accuracy measured in this run against the correct answer",
  "accuracy.reconciliation": "Reconciliation",
  "accuracy.findings": "Findings",
  "accuracy.precision": "precision",
  "accuracy.coverage": "coverage",
  "accuracy.counts": "({tp} correct, {fp} incorrect, {fn} missing)",

  "tabs.label": "Result details",
  "tabs.findings": "Findings ({n})",
  "tabs.review": "Review ({n})",
  "tabs.matches": "Matches ({n})",
  "tabs.agents": "What each agent did",
  "findings.none": "No findings. Everything adds up.",
  "sev.alta": "high",
  "sev.media": "medium",
  "sev.baja": "low",
  "review.none": "Nothing pending review.",
  "review.suggestion": "AI suggestion: {text}",
  "review.movements": "Movements",
  "review.candidates": "Candidate invoices",
  "evidence.complement": "Payment complement",

  "table.matches": "Matches",
  "table.date": "Date",
  "table.movement": "Movement",
  "table.amount": "Amount",
  "table.invoices": "Invoice(s)",
  "table.method": "Method",
  "table.confidence": "Confidence",
  "method.llm": "AI",
  "method.sum": "sum",
  "method.rules": "rules",

  "trace.label": "Agent trace",
  "trace.agent": "Agent",
  "trace.step": "Step",
  "trace.status": "Status",
  "trace.cost": "Cost",
  "trace.ok": "ok",
  "trace.notice": "notice",
  "trace.error": "error",
  "trace.skipped": "skipped",
  "unit.ms": "ms",
  "unit.tokens": "tokens",

  "eval.title": "Reproducible evaluation",
  "eval.label": "Reproducible evaluation",
  "eval.intro1": "Result of",
  "eval.intro2": "on the sample dataset ({conc} reconciliations and {findings} expected findings). Last run:",
  "eval.intro3": "(Mexico City time).",
  "eval.col.mode": "Mode",
  "eval.col.reconciliation": "Reconciliation P / R",
  "eval.col.findings": "Findings P / R",
  "eval.col.review": "To review",
  "eval.col.invented": "Invented IDs",
  "eval.col.time": "Time",
  "eval.col.cost": "Cost",
  "eval.note":
    "P = precision (of what the system claimed, how much is correct). R = coverage (of what it had to find, how much it found). Invented IDs = references to CFDI or movements that do not exist. Cost estimated at list prices.",
};

type Dictionary = Record<keyof typeof en, string>;

const es: Dictionary = {
  "nav.language": "Idioma",
  "nav.theme.toLight": "Cambiar a tema claro",
  "nav.theme.toDark": "Cambiar a tema oscuro",

  "meta.title": "Mytro — Conciliación CFDI con agentes de IA",
  "meta.description": "Concilia tus facturas electrónicas (CFDI) contra tu estado de cuenta y detecta problemas fiscales antes de declarar.",

  "hero.eyebrow": "Conciliación CFDI con agentes de IA",
  "hero.title": "Concilia tus facturas con tu estado de cuenta",
  "hero.lead":
    "Sube tus facturas electrónicas (XML del SAT) y tu estado de cuenta. Mytro empareja cada factura con su movimiento bancario y te dice qué corregir antes de declarar: gastos sin factura, cobros sin facturar, complementos de pago faltantes y más.",
  "footer.note": "Datos de ejemplo ficticios. Mytro no sustituye la asesoría de un contador. Hecho para el Zyrelyx Global AI Hackathon 2026.",

  "demo.eyebrow": "Empieza aquí",
  "demo.title": "Probar con datos de ejemplo",
  "demo.description": "Un mes de una freelancer ficticia con problemas reales sembrados. Sabemos la respuesta correcta, así que medimos la precisión en vivo.",
  "demo.format": "Formato del estado de cuenta",
  "demo.csv": "CSV",
  "demo.csv.help": "Lectura determinista, sin IA",
  "demo.pdf": "Texto copiado de un PDF",
  "demo.pdf.help": "El extractor con IA lee el documento y verifica los saldos",
  "demo.stat.cfdi": "CFDI",
  "demo.stat.movements": "Movimientos",
  "demo.stat.findings": "Hallazgos esperados",
  "demo.run": "Conciliar datos de ejemplo",
  "demo.files": "Ver archivos de ejemplo",
  "ai.checking": "Comprobando IA…",
  "ai.active": "IA activa · {model}",
  "ai.off": "IA no configurada: los empates van a revisión humana",

  "upload.eyebrow": "Con tus propios archivos",
  "upload.title": "Conciliar tus archivos",
  "upload.privacy": "Los archivos se procesan en memoria y Mytro no los guarda.",
  "upload.gemini":
    "La IA de esta demo usa la capa gratuita de Gemini: Google puede usar lo que se le envía para mejorar sus productos. Sube datos de prueba o anonimizados, no facturas reales.",
  "upload.cfdi": "CFDI del mes (XML, varios)",
  "upload.bank": "Estado de cuenta (CSV, PDF o TXT)",
  "upload.rfc": "Tu RFC",
  "upload.rfc.help": "Opcional; si no lo indicas, se infiere de los CFDI",
  "upload.submit": "Conciliar",

  "status.loadingDemo": "Conciliando los datos de ejemplo…",
  "status.loadingFiles": "Conciliando tus archivos…",
  "status.errorTitle": "No se pudo completar la conciliación",
  "status.serverError": "El servidor respondió {status}. Intenta de nuevo o usa el CSV.",
  "status.network": "No se pudo contactar al servidor.",

  "results.title": "Resultado",
  "results.rfcPeriod": "RFC {rfc} · periodo {period}",
  "kpi.read": "CFDI leídos",
  "kpi.movements": "Movimientos",
  "kpi.reconciled": "Conciliados",
  "kpi.review": "Por revisar",
  "kpi.findings": "Hallazgos",
  "kpi.unsupported": "Sin soporte",
  "accuracy.title": "Precisión medida en esta ejecución, contra la respuesta correcta",
  "accuracy.reconciliation": "Conciliación",
  "accuracy.findings": "Hallazgos",
  "accuracy.precision": "precisión",
  "accuracy.coverage": "cobertura",
  "accuracy.counts": "({tp} correctos, {fp} incorrectos, {fn} faltantes)",

  "tabs.label": "Detalle del resultado",
  "tabs.findings": "Hallazgos ({n})",
  "tabs.review": "Revisión ({n})",
  "tabs.matches": "Conciliaciones ({n})",
  "tabs.agents": "Qué hizo cada agente",
  "findings.none": "Sin hallazgos. Todo cuadra.",
  "sev.alta": "alta",
  "sev.media": "media",
  "sev.baja": "baja",
  "review.none": "Nada pendiente de revisión.",
  "review.suggestion": "Sugerencia de la IA: {text}",
  "review.movements": "Movimientos",
  "review.candidates": "Facturas candidatas",
  "evidence.complement": "Complemento",

  "table.matches": "Conciliaciones",
  "table.date": "Fecha",
  "table.movement": "Movimiento",
  "table.amount": "Monto",
  "table.invoices": "Factura(s)",
  "table.method": "Método",
  "table.confidence": "Confianza",
  "method.llm": "IA",
  "method.sum": "suma",
  "method.rules": "reglas",

  "trace.label": "Traza de agentes",
  "trace.agent": "Agente",
  "trace.step": "Paso",
  "trace.status": "Estado",
  "trace.cost": "Costo",
  "trace.ok": "ok",
  "trace.notice": "aviso",
  "trace.error": "error",
  "trace.skipped": "omitido",
  "unit.ms": "ms",
  "unit.tokens": "tokens",

  "eval.title": "Evaluación reproducible",
  "eval.label": "Evaluación reproducible",
  "eval.intro1": "Resultado de",
  "eval.intro2": "sobre el dataset de ejemplo ({conc} conciliaciones y {findings} hallazgos esperados). Última ejecución:",
  "eval.intro3": "(hora del centro de México).",
  "eval.col.mode": "Modo",
  "eval.col.reconciliation": "Conciliación P / R",
  "eval.col.findings": "Hallazgos P / R",
  "eval.col.review": "A revisión",
  "eval.col.invented": "IDs inventados",
  "eval.col.time": "Tiempo",
  "eval.col.cost": "Costo",
  "eval.note":
    "P = precisión (de lo que el sistema afirmó, cuánto es correcto). R = cobertura (de lo que debía encontrar, cuánto encontró). IDs inventados = referencias a CFDI o movimientos que no existen. Costo estimado con precios de lista.",
};

export type MessageKey = keyof typeof en;

export const messages: Record<Lang, Record<MessageKey, string>> = { en, es };
