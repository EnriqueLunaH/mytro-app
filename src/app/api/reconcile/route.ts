import { NextResponse } from "next/server";
import { createDeadline } from "@/lib/deadline";
import { evaluate } from "@/lib/evaluate";
import { checkAiQuota, clientIp, countPdfPages, MAX_PDF_PAGES, MAX_TEXT_CHARS } from "@/lib/limits";
import { createExtractor, createResolver, getProvider } from "@/lib/llm";
import { PipelineError, runPipeline, type BankInput, type PipelineOptions } from "@/lib/pipeline";
import { buildSampleDataset } from "@/lib/sample";

export const runtime = "nodejs";
export const maxDuration = 120;

/** Margen para serializar la respuesta antes de que la plataforma corte la función. */
const DEADLINE_MS = (maxDuration - 15) * 1000;

const MAX_FILES = 300;
const MAX_XML_BYTES = 2 * 1024 * 1024;
const MAX_BANK_BYTES = 10 * 1024 * 1024;

type Note = NonNullable<PipelineOptions["notes"]>[number];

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
function aiOptions(req: Request, kind: BankInput["kind"], wantAi: boolean, notes: Note[]): PipelineOptions | { limited: number } {
  const provider = getProvider();
  if (!wantAi || !provider) return { llmModel: null, notes };
  const quota = checkAiQuota(clientIp(req));
  if (!quota.ok) {
    if (kind !== "csv") return { limited: quota.retryAfterS };
    notes.push({ step: "Límite de uso de IA", detail: `Se alcanzó el límite de conciliaciones con IA; esta corre solo con reglas (reintenta en ${Math.ceil(quota.retryAfterS / 60)} min). Los empates van a revisión humana.` });
    return { llmModel: null, notes };
  }
  const deadline = createDeadline(DEADLINE_MS);
  const r = createResolver(provider, deadline);
  return { extractor: createExtractor(provider, deadline), resolver: r.resolver, resolverUsage: r.usage, llmModel: provider.model, notes };
}

const tooMany = (retryAfterS: number) =>
  NextResponse.json(
    { error: `Se alcanzó el límite de conciliaciones con IA. Intenta en ${Math.ceil(retryAfterS / 60)} min o sube el estado de cuenta en CSV (no necesita IA).` },
    { status: 429, headers: { "Retry-After": String(retryAfterS) } },
  );

export async function POST(req: Request) {
  try {
    const contentType = req.headers.get("content-type") ?? "";
    const notes: Note[] = [];

    // Modo demo: datos de ejemplo generados en el servidor + evaluación contra la respuesta correcta.
    if (contentType.includes("application/json")) {
      const body = (await req.json().catch(() => ({}))) as { banco?: "csv" | "text"; ia?: boolean };
      const ds = buildSampleDataset();
      const bank: BankInput = body.banco === "text" ? { name: ds.bankText.name, content: ds.bankText.content, kind: "text" } : { name: ds.bankCsv.name, content: ds.bankCsv.content, kind: "csv" };
      const opts = aiOptions(req, bank.kind, body.ia !== false, notes);
      if ("limited" in opts) return tooMany(opts.limited);
      const result = await runPipeline(ds.cfdiFiles, bank, opts);
      return NextResponse.json({ result, eval: evaluate(result, ds), demo: true });
    }

    // Modo real: archivos subidos por el usuario.
    const form = await req.formData();
    const xmlFiles = form.getAll("cfdi").filter((f): f is File => f instanceof File);
    const bankFile = form.get("banco");
    const rfc = String(form.get("rfc") ?? "").trim() || undefined;

    if (!xmlFiles.length) return NextResponse.json({ error: "Sube al menos un CFDI en XML." }, { status: 400 });
    if (xmlFiles.length > MAX_FILES) return NextResponse.json({ error: `Máximo ${MAX_FILES} CFDI por conciliación.` }, { status: 400 });
    if (!(bankFile instanceof File)) return NextResponse.json({ error: "Sube el estado de cuenta (CSV, PDF o TXT)." }, { status: 400 });
    const kind = bankKind(bankFile.name);
    if (!kind) return NextResponse.json({ error: "El estado de cuenta debe ser .csv, .pdf o .txt." }, { status: 400 });
    if (bankFile.size > MAX_BANK_BYTES) return NextResponse.json({ error: "El estado de cuenta pesa más de 10 MB." }, { status: 400 });
    if (rfc && !/^[A-ZÑ&]{3,4}\d{6}[A-Z0-9]{3}$/i.test(rfc)) return NextResponse.json({ error: "El RFC no tiene un formato válido." }, { status: 400 });

    let content: string;
    if (kind === "pdf") {
      const buf = Buffer.from(await bankFile.arrayBuffer());
      const pages = countPdfPages(buf);
      if (pages > MAX_PDF_PAGES) return NextResponse.json({ error: `El PDF tiene unas ${pages} páginas; el máximo es ${MAX_PDF_PAGES}. Sube un solo mes o el CSV del banco.` }, { status: 400 });
      content = buf.toString("base64");
    } else {
      content = await bankFile.text();
      if (kind === "text" && content.length > MAX_TEXT_CHARS) return NextResponse.json({ error: "El texto del estado de cuenta es demasiado largo. Sube un solo mes o el CSV del banco." }, { status: 400 });
    }

    const oversized = xmlFiles.filter((f) => f.size > MAX_XML_BYTES);
    if (oversized.length) notes.push({ step: "Validar archivos", detail: `Se omitieron ${oversized.length} XML de más de 2 MB: ${oversized.map((f) => f.name).join(", ")}` });
    const cfdiFiles = await Promise.all(xmlFiles.filter((f) => f.size <= MAX_XML_BYTES).map(async (f) => ({ name: f.name, content: await f.text() })));
    const bank: BankInput = { name: bankFile.name, kind, content };

    const opts = aiOptions(req, kind, true, notes);
    if ("limited" in opts) return tooMany(opts.limited);
    const result = await runPipeline(cfdiFiles, bank, { ...opts, rfc });
    return NextResponse.json({ result, demo: false });
  } catch (e) {
    if (e instanceof PipelineError) return NextResponse.json({ error: e.message, trace: e.trace }, { status: 422 });
    console.error(e);
    return NextResponse.json({ error: "Error inesperado al conciliar. Intenta de nuevo." }, { status: 500 });
  }
}

export async function GET() {
  const p = getProvider();
  return NextResponse.json({ llm: !!p, model: p?.model ?? null, provider: p?.name ?? null });
}
