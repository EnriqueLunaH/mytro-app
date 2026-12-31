// Traducción al inglés de los textos que escribe el backend (hallazgos, motivos de revisión, razones
// de conciliación, traza y evaluación). El backend escribe estos textos en español: en español se
// devuelve el original sin cambios.
//
// Los errores y las razones de la IA ya llegan en el idioma pedido (ver src/lib/idioma.ts), así que
// aquí no se traducen. No se traducen tampoco los datos del XML y del banco (conceptos, nombres,
// descripciones): siguen en el idioma en que llegaron.

import type { AgentName, Cfdi, Finding, ReconciliationResult } from "@/lib/types";
import type { Lang } from "./messages";

const GENERAL_PUBLIC_RFC = "XAXX010101000";

const money = (n: number) => `$${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/** Mismo criterio de nombre que el auditor: serie + folio, o los primeros 8 caracteres del UUID. */
const cfdiName = (c: Cfdi) => (c.folio ? (c.serie && !c.folio.startsWith(c.serie) ? c.serie + c.folio : c.folio) : c.uuid.slice(0, 8));

// ---------------------------------------------------------------------------
// Hallazgos (src/lib/audit.ts): título y detalle según el código del hallazgo.
// Los datos se toman del resultado (movimiento, CFDI) para no depender del texto en español.
// ---------------------------------------------------------------------------

export function translateFinding(f: Finding, result: ReconciliationResult, lang: Lang): { titulo: string; detalle: string } {
  const original = { titulo: f.titulo, detalle: f.detalle };
  if (lang === "es") return original;

  const txn = f.txnId ? result.txns.find((t) => t.id === f.txnId) : undefined;
  const cfdi = f.cfdiUuid ? result.cfdis.find((c) => c.uuid === f.cfdiUuid) : undefined;
  // El contribuyente emitió el CFDI: es ingreso; si no, es gasto.
  const income = !!cfdi && cfdi.emisor.rfc === result.rfcContribuyente;
  const other = cfdi ? (income ? cfdi.receptor.nombre : cfdi.emisor.nombre) : "";
  const name = cfdi ? cfdiName(cfdi) : "";

  switch (f.code) {
    case "GASTO_SIN_CFDI":
      if (!txn) return original;
      return {
        titulo: "Expense without invoice",
        detalle: `"${txn.descripcion}" for ${money(txn.monto)} has no CFDI. If it is a business expense, ask the supplier for the invoice; without it, it is not deductible.`,
      };
    case "INGRESO_SIN_CFDI":
      if (!txn) return original;
      return {
        titulo: "Income without invoice",
        detalle: `"${txn.descripcion}" for ${money(txn.monto)} does not match any CFDI you issued. If it is a payment you received, you must invoice it; if it is a loan or a capital contribution, document it.`,
      };
    case "CFDI_SIN_PAGO":
      if (!cfdi || f.monto === undefined) return original;
      return {
        titulo: income ? "PUE invoice with no bank receipt" : "PUE invoice with no bank payment",
        detalle: `${name} (${other}) for ${money(f.monto)} was issued as a single payment (PUE), but it does not appear in the bank statement. If it is paid in another month, it should have been issued as PPD with a payment complement.`,
      };
    case "PPD_SIN_COMPLEMENTO":
      if (!cfdi || f.monto === undefined) return original;
      return {
        titulo: "PPD invoice paid without payment complement",
        detalle: income
          ? `${name} (${other}) for ${money(f.monto)} has been collected, but there is no payment complement. You must issue it no later than the 5th day of the month after collection.`
          : `${name} from ${other} has been paid, but the supplier has not issued the payment complement. Without it, the VAT is not creditable.`,
      };
    case "PUE_PAGADO_OTRO_MES":
      if (!cfdi || !txn) return original;
      return {
        titulo: "PUE invoice paid in another month",
        detalle: `${name} was issued in ${cfdi.fecha.slice(0, 7)} as PUE, but it was paid on ${txn.fecha}. It should have been PPD with a payment complement.`,
      };
    case "DIFERENCIA_MONTO":
      if (!txn || f.monto === undefined) return original;
      return {
        titulo: "Difference between invoice and bank movement",
        detalle: `"${txn.descripcion}" differs by ${money(Math.abs(f.monto))} from the invoiced total. Check whether it is a fee, a tip or a data-entry error.`,
      };
    case "EFECTIVO_MAYOR_2000":
      if (!cfdi) return original;
      return {
        titulo: "Expense over $2,000 paid in cash",
        detalle: `${name} from ${cfdi.emisor.nombre} for ${money(cfdi.total)} was paid in cash. Expenses over $2,000 must be paid by transfer, check or card to be deductible (LISR art. 27, fr. III).`,
      };
    case "USO_SIN_EFECTOS_FISCALES":
      if (!cfdi) return original;
      return {
        titulo: "Invoice with use “No tax effects”",
        detalle: `${name} from ${cfdi.emisor.nombre} has CFDI use S01, so it is not deductible. If it was a business expense, ask for it to be reissued with G03 (general expenses).`,
      };
    case "CFDI_AJENO":
      if (!cfdi) return original;
      return {
        titulo: "Expense invoice issued to another RFC",
        detalle: `${name} from ${cfdi.emisor.nombre} is issued to ${cfdi.receptor.rfc}${cfdi.receptor.rfc === GENERAL_PUBLIC_RFC ? " (general public)" : ""}, not to your RFC. It is not deductible: ask the supplier to cancel it and reissue it.`,
      };
    default:
      return original;
  }
}

// ---------------------------------------------------------------------------
// Revisión, razones de conciliación y motivos.
// ---------------------------------------------------------------------------

const MOTIVOS: Record<string, string> = {
  "Varias combinaciones de facturas suman el mismo monto": "Several invoice combinations add up to the same amount",
  "Empate entre una factura individual y una suma de facturas": "Tie between a single invoice and a sum of invoices",
  "Otro movimiento también puede pagar estas facturas": "Another movement could also pay these invoices",
  "La descripción nombra a otra contraparte; confirma a quién corresponde el pago": "The description names another counterparty; confirm who this payment belongs to",
  "El nombre en la descripción no coincide con el de la factura; confirma quién hizo el pago": "The name in the description does not match the invoice; confirm who made the payment",
  "La descripción cita un folio que no es el de la factura candidata; confirma a qué factura corresponde el pago": "The description cites an invoice number that is not the candidate invoice's; confirm which invoice this payment belongs to",
  "La descripción indica un periodo distinto al de la factura candidata; confirma a qué factura corresponde el pago": "The description states a different period from the candidate invoice's; confirm which invoice this payment belongs to",
  "Solo coinciden el monto y la fecha; confirma quién hizo el pago": "Only the amount and the date match; confirm who made the payment",
  "El nombre en la descripción no basta para confirmar la suma": "The name in the description is not enough to confirm the sum",
  "Hay demasiadas facturas candidatas para asegurar que la opción sea única": "Too many candidate invoices to be sure that the option is the only one",
  "Parte de las facturas candidatas ya se asignó; confirma entre las opciones que quedan": "Some of the candidate invoices were already assigned; confirm among the remaining options",
  "El folio mencionado en la descripción ya se asignó a otro movimiento; confirma la combinación que queda o elige ninguna": "The invoice number in the description was already assigned to another movement; confirm the remaining combination or choose none",
  "La factura con mejor evidencia ya se asignó a otro movimiento; confirma la combinación que queda o elige ninguna": "The invoice with the best evidence was already assigned to another movement; confirm the remaining combination or choose none",
  "Empate entre candidatos; la IA no alcanzó la confianza mínima": "Tie between candidates; the AI did not reach the minimum confidence",
  "Empate entre candidatos; la descripción no trae evidencia que distinga la propuesta de la IA": "Tie between candidates; the description has no evidence that sets the AI's proposal apart",
  "Empate entre candidatos; la IA respondió sin proponer ninguna factura": "Tie between candidates; the AI answered without proposing any invoice",
  "Empate entre candidatos; la IA no propuso una factura para estos movimientos": "Tie between candidates; the AI did not propose an invoice for these movements",
  "Empate entre candidatos; se descartó una propuesta de la IA que no se contrastó antes con los datos": "Tie between candidates; an AI proposal was discarded because it was not checked against the data first",
  "Empate entre candidatos; la IA propuso una opción que no pertenece a este empate": "Tie between candidates; the AI proposed an option that does not belong to this tie",
  "Empate entre candidatos; la IA propuso una factura que ya se asignó": "Tie between candidates; the AI proposed an invoice that was already assigned",
  "Empate entre candidatos; la propuesta de la IA solo la puede confirmar una persona": "Tie between candidates; only a person can confirm the AI's proposal",
  "Empate entre candidatos con el mismo monto (IA no disponible)": "Tie between candidates with the same amount (AI unavailable)",
};

export function translateMotivo(motivo: string, lang: Lang): string {
  if (lang === "es") return motivo;
  if (MOTIVOS[motivo]) return MOTIVOS[motivo];
  // El error entre paréntesis ya llega en inglés desde el backend.
  const failed = motivo.match(/^Empate entre candidatos; el resolutor IA falló \((.*)\)$/);
  if (failed) return `Tie between candidates; the AI resolver failed (${failed[1]})`;
  return motivo;
}

const REASONS: Record<string, string> = {
  "monto exacto": "exact amount",
  "misma fecha": "same date",
  "contraparte reconocida en la descripción": "counterparty recognized in the description",
  "contraparte parcialmente reconocida": "counterparty partly recognized",
  "contraparte no aparece en la descripción": "counterparty not in the description",
  "confirmado por una persona": "confirmed by a person",
  "resuelto en la segunda pasada, tras la confirmación de una persona": "matched in the second pass, after a person's confirmation",
};

const EVIDENCE: Record<string, string> = {
  "RFC o alias": "RFC or alias",
  "nombre completo o folio": "full name or invoice number",
  "monto exacto": "exact amount",
  folio: "invoice number",
};

export function translateReason(razon: string, lang: Lang): string {
  if (lang === "es") return razon;
  if (REASONS[razon]) return REASONS[razon];

  const amount = razon.match(/^diferencia de \$(.+)$/);
  if (amount) return `difference of $${amount[1]}`;

  const days = razon.match(/^(\d+) día\(s\) (después|antes) de la (fecha de pago|factura)$/);
  if (days) return `${days[1]} day(s) ${days[2] === "después" ? "after" : "before"} the ${days[3] === "factura" ? "invoice date" : "payment date"}`;

  const folio = razon.match(/^folio (.+) en la descripción$/);
  if (folio) return `invoice number ${folio[1]} in the description`;

  const combo = razon.match(/^un solo movimiento paga (\d+) facturas \((.*)\)$/);
  if (combo) return `one payment covers ${combo[1]} invoices (${combo[2]})`;

  const alias = razon.match(/^contraparte reconocida por un alias aprendido \((.+)\)$/);
  if (alias) return `counterparty recognized by a learned alias (${alias[1]})`;

  const discarded = razon.match(/^se descartaron (\d+) alternativa\(s\) con evidencia más débil \((.+)\)$/);
  if (discarded) return `${discarded[1]} alternative(s) with weaker evidence discarded (${discarded[2].split(", ").map((c) => EVIDENCE[c] ?? c).join(", ")})`;

  // Las señales son palabras del banco: se muestran como las escribió.
  const factura = razon.match(/^la factura(?: (.+))? que liquida el complemento coincide en servicio y periodo \((.+)\)$/);
  if (factura) return `the invoice${factura[1] ? ` ${factura[1]}` : ""} settled by the payment complement matches in service and period (${factura[2]})`;

  // El texto después de "IA:" lo escribió el modelo, ya en inglés si se pidió: se conserva tal cual.
  const ai = razon.match(/^IA: (.*)$/);
  if (ai) return `AI: ${ai[1]}`;

  return razon;
}

// ---------------------------------------------------------------------------
// Agentes, pasos y detalles de la traza.
// ---------------------------------------------------------------------------

const AGENTS_EN: Record<AgentName, string> = {
  Orquestador: "Orchestrator",
  "Parser CFDI": "CFDI parser",
  "Extractor bancario": "Bank extractor",
  Conciliador: "Reconciler",
  "Resolutor IA": "AI resolver",
  "Clasificador IA": "AI classifier",
  "Revisión humana": "Human review",
  Auditor: "Auditor",
};

export function translateAgent(agent: AgentName, lang: Lang): string {
  return lang === "es" ? agent : AGENTS_EN[agent];
}

const STEPS_EN: Record<string, string> = {
  "Leer XML timbrados": "Read stamped XML files",
  "Identificar contribuyente": "Identify the taxpayer",
  "Leer CSV del banco": "Read the bank CSV",
  "Extraer movimientos de PDF con IA": "Extract movements from the PDF with AI",
  "Extraer movimientos de texto con IA": "Extract movements from the text with AI",
  "Verificar cadena de saldos": "Verify the balance chain",
  "Revisar la autocorrección": "Review the self-correction",
  "Construir pagos esperados": "Build the expected payments",
  "Emparejar facturas ↔ movimientos": "Match invoices ↔ movements",
  "Usar memoria de alias": "Use the alias memory",
  "Memoria de alias": "Alias memory",
  "Desempatar candidatos": "Break ties between candidates",
  "Configuración del resolutor": "Resolver configuration",
  "Aplicar reglas fiscales": "Apply tax rules",
  "Confirmar candidatos": "Confirm candidates",
  "Actualizar la cola": "Update the queue",
  "Confirmar sin recordar": "Confirm without remembering",
  "Segunda pasada tras la revisión": "Second pass after the review",
};

export function translateStep(step: string, lang: Lang): string {
  if (lang === "es") return step;
  return STEPS_EN[step] ?? step;
}

const BALANCES: Record<string, string> = {
  "el saldo inicial": "the opening balance",
  "el saldo final": "the closing balance",
  "los saldos inicial y final": "the opening and closing balances",
};

/** Por qué no se ejecutó el resolutor (src/lib/traza-resolutor.ts). */
const NOT_RUN: Record<string, string> = {
  "Se pidió conciliar sin IA": "The request asked for no AI",
  "IA desactivada en el servidor": "AI is turned off on the server",
  "IA no configurada": "AI not configured",
  "Se alcanzó el límite de uso de IA": "The AI usage limit was reached",
  "El agente de Strands no se ejecutó porque el proveedor de IA activo no es compatible": "The Strands agent did not run because the active AI provider is not compatible",
  "El agente de Strands no se ejecutó porque falta indicar su destino": "The Strands agent did not run because its endpoint is missing",
  "El agente de Strands no se ejecutó porque su destino no es válido": "The Strands agent did not run because its endpoint is not valid",
};

const TRANSPORT: Record<string, string> = {
  "el proveedor de IA activo no es compatible con él": "the active AI provider is not compatible with it",
  "falta indicar su destino en MYTRO_FALLBACK_BASE_URL": "its endpoint is missing from MYTRO_FALLBACK_BASE_URL",
  "el destino de MYTRO_FALLBACK_BASE_URL no es una URL válida": "the endpoint in MYTRO_FALLBACK_BASE_URL is not a valid URL",
};

const DETAIL_PATTERNS: [RegExp, (m: RegExpMatchArray) => string][] = [
  [
    /^(\d+) CFDI válidos \((.*?)\)(?:; (\d+) con error: (.*))?$/,
    (m) => `${m[1]} valid CFDI (${m[2].replace(/tipo/g, "type")})${m[3] ? `; ${m[3]} with error: ${m[4]}` : ""}`,
  ],
  [/^RFC del contribuyente: (\S+) \(indicado\)$/, (m) => `Taxpayer RFC: ${m[1]} (provided)`],
  [/^RFC del contribuyente: (\S+) \(inferido: aparece en más CFDI\)$/, (m) => `Taxpayer RFC: ${m[1]} (inferred: appears on the most CFDI)`],
  [/^(\d+) movimientos leídos sin IA \(formato tabular\)$/, (m) => `${m[1]} movements read without AI (tabular format)`],
  [
    /^(\d+) movimientos extraídos en (\d+) intento\(s\), validados con esquema$/,
    (m) => `${m[1]} movements extracted in ${m[2]} attempt(s), validated against the schema`,
  ],
  [/^El estado de cuenta no trae saldos; no se puede verificar$/, () => "The statement has no balances, so it cannot be verified"],
  [/^Los (\d+) saldos cuadran movimiento por movimiento$/, (m) => `All ${m[1]} balances match, movement by movement`],
  [
    /^Saldos por fila: (?:(\d+) de (\d+) filas contrastadas, todas cuadran|omitidos, no hay saldos suficientes para contrastar)\. Cierre global: (?:cuadra|omitido, faltan? (.+))$/,
    (m) =>
      `Row balances: ${m[1] ? `${m[1]} of ${m[2]} rows checked, all match` : "skipped, not enough balances to compare"}. ` +
      `Overall closing: ${m[3] ? `skipped, missing ${BALANCES[m[3]] ?? m[3]}` : "matches"}`,
  ],
  [
    /^El segundo intento agregó o corrigió movimientos sin cambiar los saldos inicial ni final$/,
    () => "The second attempt added or corrected movements without changing the opening or closing balance",
  ],
  [
    /^El segundo intento cambió (.+?) (y también|sin cambiar) los movimientos: se rele(yó|yeron) durante la autocorrección\. .*$/,
    (m) => {
      const [were, them] = m[3] === "yó" ? ["it was", "it"] : ["they were", "them"];
      return `The second attempt changed ${BALANCES[m[1]] ?? m[1]} ${m[2] === "y también" ? "and also" : "without changing"} the movements: ${were} reread during self-correction. Check ${them} against the original document`;
    },
  ],
  [/^La cadena de saldos se rompe en (\d+) fila\(s\): (.*)$/, (m) => `The balance chain breaks in ${m[1]} row(s): ${m[2]}`],
  [
    /^(\d+) pagos esperados en el banco \((\d+) PUE, (\d+) de complementos, (\d+) PPD sin complemento\)$/,
    (m) => `${m[1]} expected bank payments (${m[2]} PUE, ${m[3]} from payment complements, ${m[4]} PPD without complement)`,
  ],
  [
    /^(\d+) por reglas, (\d+) por suma de facturas, (\d+) grupo\(s\) empatado\(s\) → (\d+) resuelto\(s\) por IA, (\d+) a revisión humana$/,
    (m) => `${m[1]} by rules, ${m[2]} by invoice sum, ${m[3]} tied group(s) → ${m[4]} resolved by AI, ${m[5]} sent to human review`,
  ],
  [
    /^(\d+) conciliación\(es\) usaron un alias aprendido; (\d+) alias en memoria, (\d+) en conflicto$/,
    (m) => `${m[1]} match(es) used a learned alias; ${m[2]} alias(es) in memory, ${m[3]} in conflict`,
  ],
  [/^La memoria de alias enviada no es válida; se ignoró\.$/, () => "The alias memory that was sent is not valid; it was ignored."],
  [
    /^La memoria de alias enviada no corresponde a este contribuyente o ejemplo; se ignoró\.$/,
    () => "The alias memory that was sent does not belong to this taxpayer or sample; it was ignored.",
  ],
  [/^(\d+) decisión\(es\) aceptada\(s\) con confianza ≥ 75 %$/, (m) => `${m[1]} decision(s) accepted with confidence ≥ 75%`],
  [
    /^(\d+) decisión\(es\) aceptada\(s\) con confianza ≥ 75 % y evidencia en los datos, (\d+) rechazada\(s\)(?:; (\d+) propuesta\(s\) descartada\(s\) antes de llegar al verificador)?(?:; (\d+) abstención\(es\): la IA respondió sin proponer)?(?:; (\d+) empate\(s\) sin terminar por un fallo)?$/,
    (m) =>
      `${m[1]} decision(s) accepted with confidence ≥ 75% and evidence in the data, ${m[2]} rejected` +
      (m[3] ? `; ${m[3]} proposal(s) discarded before reaching the verifier` : "") +
      (m[4] ? `; ${m[4]} abstention(s): the AI answered without proposing` : "") +
      (m[5] ? `; ${m[5]} tie(s) not finished because of a failure` : ""),
  ],
  [/^(.+): los empates se enviaron a revisión humana$/, (m) => `${NOT_RUN[m[1]] ?? m[1]}: ties were sent to human review`],
  [/^No hubo empates por investigar(?:; (\d+) solo los puede decidir una persona)?$/, (m) => `There were no ties to investigate${m[1] ? `; ${m[1]} can only be decided by a person` : ""}`],
  [/^MYTRO_RESOLVER tiene un valor desconocido; se usa el resolutor clásico\.$/, () => "MYTRO_RESOLVER has an unknown value; the classic resolver is used."],
  [/^MYTRO_FALLBACK_PERFIL tiene un valor desconocido; no se aplica\.$/, () => "MYTRO_FALLBACK_PERFIL has an unknown value; it is not applied."],
  [
    /^Se pidió el agente de Strands, pero (.+)\. No se cambió de proveedor ni de resolutor: los empates van a revisión humana\.$/,
    (m) => `The Strands agent was requested, but ${TRANSPORT[m[1]] ?? m[1]}. Neither the provider nor the resolver was switched: ties go to human review.`,
  ],
  [/^(\d+) hallazgo\(s\), (\d+) de severidad alta$/, (m) => `${m[1]} finding(s), ${m[2]} high severity`],
  [
    /^(\d+) movimiento\(s\) conciliado\(s\) por una persona, (\d+) sin factura; (\d+) alias aprendido\(s\)$/,
    (m) => `${m[1]} movement(s) matched by a person, ${m[2]} with no invoice; ${m[3]} alias(es) learned`,
  ],
  [
    /^(\d+) alias con evidencia en contra no se recordaron: la persona confirmó solo la conciliación$/,
    (m) => `${m[1]} alias(es) with contradicting evidence not remembered: the person confirmed only the match`,
  ],
  [
    /^(\d+) movimiento\(s\) salieron de la revisión porque ya no tienen facturas disponibles$/,
    (m) => `${m[1]} movement(s) left the review because they have no available invoices`,
  ],
  [
    /^(\d+) movimiento\(s\) más conciliado\(s\) con lo que se acaba de aprender: (.+)$/,
    (m) => `${m[1]} more movement(s) matched with what was just learned: ${m[2]}`,
  ],
  [
    /^No se pudo completar la segunda pasada; se conservó la revisión de la persona, sin cambios automáticos$/,
    () => "The second pass could not be completed; the person's review was kept, with no automatic changes",
  ],
];

export function translateTraceDetail(detail: string, lang: Lang): string {
  if (lang === "es") return detail;
  for (const [pattern, make] of DETAIL_PATTERNS) {
    const m = detail.match(pattern);
    if (m) return make(m);
  }
  return detail;
}

// ---------------------------------------------------------------------------
// Evaluación reproducible (src/lib/evaluate.ts y scripts/eval.ts).
// ---------------------------------------------------------------------------

const MODES_EN: Record<string, string> = {
  reglas: "Rules only, bank statement as CSV",
  "ia-csv": "Rules + AI resolver, bank statement as CSV",
  "ia-texto": "AI extractor (PDF text) + AI resolver",
  "llm-solo": "Ablation: one prompt with the raw XML reconciles and audits, without rules or verification",
};

const MODES_ES: Record<string, string> = {
  reglas: "Solo reglas deterministas, estado de cuenta en CSV",
  "ia-csv": "Reglas + resolutor IA, estado de cuenta en CSV",
  "ia-texto": "Extractor IA (texto de PDF) + resolutor IA",
  "llm-solo": "Ablación: un solo prompt con los XML crudos concilia y audita, sin reglas ni verificación",
};

/** Nombre de un modo de evaluación sin descripción guardada (tabla de meses difíciles). */
export function evalModeLabel(modo: string, lang: Lang): string {
  const m = modo.split("@")[0];
  return (lang === "es" ? MODES_ES : MODES_EN)[m] ?? modo;
}

/** El identificador de modo lleva el modelo después de "@"; la descripción se busca solo por el modo. */
export function translateEvalMode(modo: string, descripcion: string, lang: Lang): string {
  if (lang === "es") return descripcion;
  return MODES_EN[modo.split("@")[0]] ?? descripcion;
}

export function translateEvalError(error: string, lang: Lang): string {
  if (lang === "es") return error;
  const wrong = error.match(/^Conciliación incorrecta: (\S+) → (.+) \(esperado: (.+)\)$/);
  if (wrong) return `Incorrect match: ${wrong[1]} → ${wrong[2]} (expected: ${wrong[3] === "sin factura" ? "no invoice" : wrong[3]})`;
  const missingMatch = error.match(/^Conciliación faltante: (\S+) → (.+)$/);
  if (missingMatch) return `Missing match: ${missingMatch[1]} → ${missingMatch[2]}`;
  const extra = error.match(/^Hallazgo de más: (.+)$/);
  if (extra) return `Extra finding: ${extra[1]}`;
  const missing = error.match(/^Hallazgo faltante: (.+)$/);
  if (missing) return `Missing finding: ${missing[1]}`;
  const invented = error.match(/^(\d+) referencia\(s\) a CFDI o movimientos que no existen$/);
  if (invented) return `${invented[1]} reference(s) to CFDI or movements that do not exist`;
  return error;
}
