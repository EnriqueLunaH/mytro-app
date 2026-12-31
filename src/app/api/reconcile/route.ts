import { NextResponse } from "next/server";
import { claveContexto, contextoCarga, contextoMuestra, type ContextoMemoria } from "@/lib/contexto-memoria";
import { createDeadline } from "@/lib/deadline";
import { evaluate } from "@/lib/evaluate";
import { parseIdioma, pick, type Idioma } from "@/lib/idioma";
import { checkAiQuota, clientIp, countPdfPages, MAX_PDF_PAGES, MAX_TEXT_CHARS } from "@/lib/limits";
import { createExtractor, createResolver, getProvider } from "@/lib/llm";
import { parseMemoria, type MemoriaAlias } from "@/lib/memoria";
import { PipelineError, runPipeline, type BankInput, type PipelineOptions } from "@/lib/pipeline";
import { buildRecurringMonths } from "@/lib/recurrente";
import { buildSampleDataset } from "@/lib/sample";

export const runtime = "nodejs";
export const maxDuration = 120;

/** Margen para serializar la respuesta antes de que la plataforma corte la función. */
const DEADLINE_MS = (maxDuration - 15) * 1000;

const MAX_FILES = 300;
const MAX_XML_BYTES = 2 * 1024 * 1024;
const MAX_BANK_BYTES = 10 * 1024 * 1024;

type Note = NonNullable<PipelineOptions["notes"]>[number];

/** ¿La memoria enviada es del contribuyente o del ejemplo que se va a conciliar? */
function mismoContexto(valor: unknown, esperado: ContextoMemoria | null): boolean {
  try {
    const recibido = claveContexto(typeof valor === "string" && valor.length <= 200 ? JSON.parse(valor) : valor);
    return recibido !== null && recibido === claveContexto(esperado);
  } catch {
    return false;
  }
}

function leerMemoria(valor: unknown, contexto: unknown, esperado: ContextoMemoria | null, notes: Note[], idioma: Idioma): MemoriaAlias | undefined {
  if (valor === undefined || valor === null) return undefined;
  if (!mismoContexto(contexto, esperado)) {
    notes.push({
      step: pick(idioma, "Memoria de alias", "Alias memory"),
      detail: pick(
        idioma,
        "La memoria de alias enviada no corresponde a este contribuyente o ejemplo; se ignoró.",
        "The alias memory that was sent does not belong to this taxpayer or sample; it was ignored.",
      ),
      status: "aviso",
    });
    return undefined;
  }
  try {
    const datos: unknown = typeof valor === "string" && valor.length <= 200_000 ? JSON.parse(valor) : valor;
    const memoria = parseMemoria(datos);
    if (memoria) return memoria;
  } catch {
    // El JSON inválido se reporta igual que cualquier memoria fuera del esquema.
  }
  notes.push({
    step: pick(idioma, "Memoria de alias", "Alias memory"),
    detail: pick(idioma, "La memoria de alias enviada no es válida; se ignoró.", "The alias memory that was sent is not valid; it was ignored."),
    status: "aviso",
  });
  return undefined;
}

function bankKind(name: string): BankInput["kind"] | null {
  const ext = name.toLowerCase().split(".").pop();
  if (ext === "csv") return "csv";
  if (ext === "txt") return "text";
  if (ext === "pdf") return "pdf";
  return null;
}

/**
 * Decide si esta petición usa IA. Sin clave, o si se pidió sin IA, corre solo con reglas.
 * Si se agotó la cuota: un CSV degrada a solo reglas (con aviso en la traza); un PDF o
 * texto no se puede leer sin IA, así que se responde 429.
 */
function aiOptions(req: Request, kind: BankInput["kind"], wantAi: boolean, notes: Note[], idioma: Idioma): PipelineOptions | { limited: number } {
  const provider = getProvider();
  if (!wantAi || !provider) return { llmModel: null, notes, idioma };
  const quota = checkAiQuota(clientIp(req));
  if (!quota.ok) {
    if (kind !== "csv") return { limited: quota.retryAfterS };
    const min = Math.ceil(quota.retryAfterS / 60);
    notes.push({
      step: pick(idioma, "Límite de uso de IA", "AI usage limit"),
      detail: pick(
        idioma,
        `Se alcanzó el límite de conciliaciones con IA; esta corre solo con reglas (reintenta en ${min} min). Los empates van a revisión humana.`,
        `The AI reconciliation limit has been reached; this one runs on rules only (retry in ${min} min). Ties go to human review.`,
      ),
    });
    return { llmModel: null, notes, idioma };
  }
  const deadline = createDeadline(DEADLINE_MS);
  const r = createResolver(provider, deadline, idioma);
  return { extractor: createExtractor(provider, deadline, idioma), resolver: r.resolver, resolverUsage: r.usage, llmModel: provider.model, notes, idioma };
}

const tooMany = (retryAfterS: number, idioma: Idioma) => {
  const min = Math.ceil(retryAfterS / 60);
  return NextResponse.json(
    {
      error: pick(
        idioma,
        `Se alcanzó el límite de conciliaciones con IA. Intenta en ${min} min o sube el estado de cuenta en CSV (no necesita IA).`,
        `The AI reconciliation limit has been reached. Try again in ${min} min or upload the bank statement as CSV (no AI needed).`,
      ),
    },
    { status: 429, headers: { "Retry-After": String(retryAfterS) } },
  );
};

const badRequest = (idioma: Idioma, es: string, en: string) => NextResponse.json({ error: pick(idioma, es, en) }, { status: 400 });

export async function POST(req: Request) {
  // Idioma de los mensajes de esta petición: la interfaz lo envía; sin dato, español.
  let idioma: Idioma = "es";
  try {
    const contentType = req.headers.get("content-type") ?? "";
    const notes: Note[] = [];

    // Modo demo: datos de ejemplo generados en el servidor + evaluación contra la respuesta correcta.
    if (contentType.includes("application/json")) {
      const body = (await req.json().catch(() => ({}))) as { banco?: "csv" | "text"; ia?: boolean; idioma?: unknown; ejemplo?: unknown; contextoMemoria?: unknown; memoria?: unknown };
      idioma = parseIdioma(body.idioma);
      const ejemplo = body.ejemplo === "recurrente-1" || body.ejemplo === "recurrente-2" || body.ejemplo === "recurrente-3" ? body.ejemplo : "nov";
      const ds = ejemplo === "nov" ? buildSampleDataset() : buildRecurringMonths({ seed: 1, meses: 3 })[Number(ejemplo.slice(-1)) - 1];
      const bank: BankInput = ejemplo === "nov" && body.banco === "text" ? { name: ds.bankText.name, content: ds.bankText.content, kind: "text" } : { name: ds.bankCsv.name, content: ds.bankCsv.content, kind: "csv" };
      const memoria = leerMemoria(body.memoria, body.contextoMemoria, contextoMuestra(body.ejemplo), notes, idioma);
      const opts = aiOptions(req, bank.kind, body.ia !== false, notes, idioma);
      if ("limited" in opts) return tooMany(opts.limited, idioma);
      const result = await runPipeline(ds.cfdiFiles, bank, { ...opts, memoria });
      return NextResponse.json({ result, eval: evaluate(result, ds), demo: true });
    }

    // Modo real: archivos subidos por el usuario.
    const form = await req.formData();
    idioma = parseIdioma(form.get("idioma"));
    const xmlFiles = form.getAll("cfdi").filter((f): f is File => f instanceof File);
    const bankFile = form.get("banco");
    const rfc = String(form.get("rfc") ?? "").trim() || undefined;

    if (!xmlFiles.length) return badRequest(idioma, "Sube al menos un CFDI en XML.", "Upload at least one CFDI (XML file).");
    if (xmlFiles.length > MAX_FILES)
      return badRequest(idioma, `Máximo ${MAX_FILES} CFDI por conciliación.`, `Maximum of ${MAX_FILES} CFDI per reconciliation.`);
    if (!(bankFile instanceof File)) return badRequest(idioma, "Sube el estado de cuenta (CSV, PDF o TXT).", "Upload the bank statement (CSV, PDF or TXT).");
    const kind = bankKind(bankFile.name);
    if (!kind) return badRequest(idioma, "El estado de cuenta debe ser .csv, .pdf o .txt.", "The bank statement must be a .csv, .pdf or .txt file.");
    if (bankFile.size > MAX_BANK_BYTES) return badRequest(idioma, "El estado de cuenta pesa más de 10 MB.", "The bank statement is larger than 10 MB.");
    if (rfc && !/^[A-ZÑ&]{3,4}\d{6}[A-Z0-9]{3}$/i.test(rfc)) return badRequest(idioma, "El RFC no tiene un formato válido.", "The RFC does not have a valid format.");

    let content: string;
    if (kind === "pdf") {
      const buf = Buffer.from(await bankFile.arrayBuffer());
      const pages = countPdfPages(buf);
      if (pages > MAX_PDF_PAGES)
        return badRequest(
          idioma,
          `El PDF tiene unas ${pages} páginas; el máximo es ${MAX_PDF_PAGES}. Sube un solo mes o el CSV del banco.`,
          `The PDF has about ${pages} pages; the maximum is ${MAX_PDF_PAGES}. Upload a single month or the bank's CSV.`,
        );
      content = buf.toString("base64");
    } else {
      content = await bankFile.text();
      if (kind === "text" && content.length > MAX_TEXT_CHARS)
        return badRequest(
          idioma,
          "El texto del estado de cuenta es demasiado largo. Sube un solo mes o el CSV del banco.",
          "The bank statement text is too long. Upload a single month or the bank's CSV.",
        );
    }

    const oversized = xmlFiles.filter((f) => f.size > MAX_XML_BYTES);
    if (oversized.length)
      notes.push({
        step: pick(idioma, "Validar archivos", "Validate files"),
        detail: pick(
          idioma,
          `Se omitieron ${oversized.length} XML de más de 2 MB: ${oversized.map((f) => f.name).join(", ")}`,
          `Skipped ${oversized.length} XML file(s) larger than 2 MB: ${oversized.map((f) => f.name).join(", ")}`,
        ),
      });
    const cfdiFiles = await Promise.all(xmlFiles.filter((f) => f.size <= MAX_XML_BYTES).map(async (f) => ({ name: f.name, content: await f.text() })));
    const bank: BankInput = { name: bankFile.name, kind, content };

    const memoria = leerMemoria(form.get("memoria"), form.get("contextoMemoria"), contextoCarga(rfc), notes, idioma);
    const opts = aiOptions(req, kind, true, notes, idioma);
    if ("limited" in opts) return tooMany(opts.limited, idioma);
    const result = await runPipeline(cfdiFiles, bank, { ...opts, rfc, memoria });
    return NextResponse.json({ result, demo: false });
  } catch (e) {
    if (e instanceof PipelineError) return NextResponse.json({ error: e.message, trace: e.trace }, { status: 422 });
    console.error(e);
    return NextResponse.json({ error: pick(idioma, "Error inesperado al conciliar. Intenta de nuevo.", "Unexpected error while reconciling. Try again.") }, { status: 500 });
  }
}

export async function GET() {
  const p = getProvider();
  return NextResponse.json({ llm: !!p, model: p?.model ?? null, provider: p?.name ?? null, fallback: p?.fallback?.model ?? null });
}
