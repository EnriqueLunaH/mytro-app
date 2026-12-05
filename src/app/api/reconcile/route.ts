import { NextResponse } from "next/server";
import { evaluate } from "@/lib/evaluate";
import { createResolver, extractBankStatement, llmAvailable, MODEL } from "@/lib/llm";
import { PipelineError, runPipeline, type BankInput } from "@/lib/pipeline";
import { buildSampleDataset } from "@/lib/sample";

export const runtime = "nodejs";
export const maxDuration = 120;

const MAX_FILES = 300;
const MAX_XML_BYTES = 2 * 1024 * 1024;
const MAX_BANK_BYTES = 10 * 1024 * 1024;

function bankKind(name: string): BankInput["kind"] | null {
  const ext = name.toLowerCase().split(".").pop();
  if (ext === "csv") return "csv";
  if (ext === "txt") return "text";
  if (ext === "pdf") return "pdf";
  return null;
}

function pipelineOptions(rfc?: string) {
  if (!llmAvailable()) return { rfc, llmModel: null };
  const r = createResolver();
  return { rfc, extractor: extractBankStatement, resolver: r.resolver, resolverUsage: r.usage, llmModel: MODEL };
}

export async function POST(req: Request) {
  try {
    const contentType = req.headers.get("content-type") ?? "";

    // Modo demo: datos de ejemplo generados en el servidor + evaluación contra la respuesta correcta.
    if (contentType.includes("application/json")) {
      const body = (await req.json().catch(() => ({}))) as { banco?: "csv" | "text"; ia?: boolean };
      const ds = buildSampleDataset();
      const bank: BankInput = body.banco === "text" ? { name: ds.bankText.name, content: ds.bankText.content, kind: "text" } : { name: ds.bankCsv.name, content: ds.bankCsv.content, kind: "csv" };
      const opts = body.ia === false ? { llmModel: null } : pipelineOptions();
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

    const cfdiFiles = await Promise.all(
      xmlFiles.filter((f) => f.size <= MAX_XML_BYTES).map(async (f) => ({ name: f.name, content: await f.text() })),
    );
    const bank: BankInput = {
      name: bankFile.name,
      kind,
      content: kind === "pdf" ? Buffer.from(await bankFile.arrayBuffer()).toString("base64") : await bankFile.text(),
    };

    const result = await runPipeline(cfdiFiles, bank, pipelineOptions(rfc));
    return NextResponse.json({ result, demo: false });
  } catch (e) {
    if (e instanceof PipelineError) return NextResponse.json({ error: e.message, trace: e.trace }, { status: 422 });
    console.error(e);
    return NextResponse.json({ error: "Error inesperado al conciliar. Intenta de nuevo." }, { status: 500 });
  }
}

export async function GET() {
  return NextResponse.json({ llm: llmAvailable(), model: llmAvailable() ? MODEL : null });
}
