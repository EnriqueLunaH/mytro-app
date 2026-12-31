// Adaptador para APIs compatibles con OpenAI (/chat/completions): Groq en la nube u Ollama
// en local, con el mismo código. Se usa sobre todo como respaldo cuando Gemini está saturado.
// Estas APIs no leen PDF y su modo JSON no siempre acepta un esquema, así que el esquema va
// en el prompt y la garantía, como en los demás adaptadores, es la validación con Zod.

import { pick, type Idioma } from "../idioma";
import { ajustesChat, esAzure, type PerfilAzure } from "./azure";
import { topeCompat, topeEfectivo } from "./limites";
import { ensureTime, errorSeguro, LlmError, toJsonSchema, type LlmProvider, type StructuredRequest, type StructuredResponse, type Turn } from "./types";

export const GROQ_BASE_URL = "https://api.groq.com/openai/v1";

export interface CompatOptions {
  model: string;
  /** Raíz de la API, p. ej. https://api.groq.com/openai/v1 o http://localhost:11434/v1 (Ollama). */
  baseURL: string;
  apiKey?: string;
  /** Tope de tokens de salida que acepta el modelo; se recorta lo que pidan los agentes. */
  maxOutputTokens?: number;
  /** Qué acepta el modelo de un despliegue de Azure con nombre propio. No se aplica a otros destinos. */
  perfil?: PerfilAzure;
  /** Un solo intento: ni 429 ni 5xx se repiten. */
  sinReintentos?: true;
  /** Sustituye a la red (prueba de Azure). */
  fetch?: (url: string | URL | Request, init?: RequestInit) => Promise<Response>;
}

const leerUrl = (baseURL: string) => (URL.canParse(baseURL) ? new URL(baseURL) : null);

/** Groq por su nombre de host exacto: es lo que decide si se le envía GROQ_API_KEY. */
export function esGroq(baseURL: string): boolean {
  const url = leerUrl(baseURL);
  return url?.protocol === "https:" && url.hostname === new URL(GROQ_BASE_URL).hostname;
}

/** Destino al que se puede llamar agregando la ruta. Sin credenciales, consulta ni fragmento en la URL. */
export function destinoValido(baseURL: string): boolean {
  const url = leerUrl(baseURL);
  return !!url && /^https?:$/.test(url.protocol) && !url.username && !url.password && !/[?#]/.test(baseURL);
}

/** Nombre legible del servicio para los mensajes de error. */
export function serviceLabel(baseURL: string): string {
  if (esGroq(baseURL)) return "Groq";
  // Su host lleva el nombre del recurso, que es privado.
  if (esAzure(baseURL)) return "Azure";
  const url = leerUrl(baseURL);
  if (url?.port === "11434") return "Ollama";
  return url?.host || "la API compatible";
}

function jsonInstruction(req: StructuredRequest<unknown>, idioma: Idioma): string {
  const schema = JSON.stringify(toJsonSchema(req.schema));
  return pick(
    idioma,
    `Responde únicamente con un objeto JSON, sin texto adicional ni bloques de código, que cumpla este JSON Schema:\n${schema}`,
    `Reply only with a JSON object, with no extra text or code fences, that matches this JSON Schema:\n${schema}`,
  );
}

function toMessages(req: StructuredRequest<unknown>, idioma: Idioma, label: string) {
  const text = (t: Turn) =>
    t.parts
      .map((p) => {
        if (p.type === "pdf") throw new LlmError(pick(idioma, `${label} no lee PDF; usa el texto del documento`, `${label} cannot read PDFs; use the document text`));
        return p.text;
      })
      .join("\n\n");
  return [{ role: "system", content: `${req.system}\n\n${jsonInstruction(req, idioma)}` }, ...req.turns.map((t) => ({ role: t.role, content: text(t) }))];
}

/**
 * Saca el JSON de la respuesta: los modelos con razonamiento (Qwen3) pueden dejar un bloque
 * <think>…</think> y algunos envuelven el JSON en ```json aunque se les pida que no.
 */
export function extractJson(content: string): unknown {
  const clean = content
    .replace(/<think>[\s\S]*?<\/think>/g, "")
    .replace(/^\s*```(?:json)?\s*|\s*```\s*$/g, "")
    .trim();
  try {
    return JSON.parse(clean);
  } catch {
    const start = clean.indexOf("{");
    const end = clean.lastIndexOf("}");
    if (start >= 0 && end > start) return JSON.parse(clean.slice(start, end + 1));
    throw new SyntaxError("no JSON");
  }
}

/**
 * Traduce el estado HTTP a un mensaje claro; incluye el código para que las evaluaciones reconozcan 429/503. No incluye
 * la respuesta del servicio, que puede repetir la petición.
 */
export function compatError(status: number, label: string, model: string, idioma: Idioma = "es"): LlmError {
  if (status === 401 || status === 403)
    return new LlmError(pick(idioma, `la clave de la API de ${label} no es válida o no tiene acceso a este modelo`, `the ${label} API key is not valid or does not have access to this model`));
  if (status === 404)
    return new LlmError(pick(idioma, `el modelo ${model} no existe en ${label}; revisa MYTRO_FALLBACK_MODEL`, `model ${model} does not exist on ${label}; check MYTRO_FALLBACK_MODEL`));
  if (status === 429) return new LlmError(pick(idioma, `${label} está limitando peticiones (429); intenta más tarde`, `${label} is rate-limiting requests (429); try again later`));
  return new LlmError(pick(idioma, `la API de ${label} respondió con un error (${status})`, `the ${label} API responded with an error (${status})`));
}

/** Espera antes de reintentar un 429/5xx: lo que pida el servidor, con tope. */
const RETRY_CAP_MS = 5_000;
const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => (clearTimeout(t), reject(signal.reason)), { once: true });
  });

export function createCompatProvider(opts: CompatOptions): LlmProvider {
  const { model, apiKey } = opts;
  const baseURL = opts.baseURL.replace(/\/+$/, "");
  const label = serviceLabel(baseURL);
  const isGroq = label === "Groq";
  const maxOutput = topeCompat(opts.maxOutputTokens);
  const { tope = "max_tokens", sinTemperatura } = ajustesChat({ baseURL, model, perfil: opts.perfil });

  return {
    name: "compat",
    model,
    textOnly: true,
    async generate<T>(req: StructuredRequest<T>): Promise<StructuredResponse<T>> {
      const idioma = req.idioma ?? "es";
      const messages = toMessages(req as StructuredRequest<unknown>, idioma, label);
      // En Groq, Qwen 3.8 acepta reasoning_effort "none"/"default"; "hidden" deja fuera el
      // razonamiento para que el contenido sea solo el JSON. Si el modelo no los acepta (400),
      // se reintenta sin ellos.
      let reasoning: Record<string, string> | null = isGroq ? { reasoning_format: "hidden", reasoning_effort: req.effort === "low" ? "none" : "default" } : null;

      for (let intento = 1; ; intento++) {
        const timeout = ensureTime(req.deadline, idioma);
        let res: Response;
        try {
          res = await (opts.fetch ?? fetch)(`${baseURL}/chat/completions`, {
            method: "POST",
            headers: { "content-type": "application/json", ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}) },
            body: JSON.stringify({
              model,
              messages,
              response_format: { type: "json_object" },
              [tope]: topeEfectivo(req.maxTokens, maxOutput),
              ...(sinTemperatura ? {} : { temperature: 0 }),
              ...reasoning,
            }),
            // La clave y los datos no salen del recurso configurado.
            ...(esAzure(baseURL) ? { redirect: "error" as const } : {}),
            signal: AbortSignal.any([req.deadline.signal, AbortSignal.timeout(timeout)]),
          });
        } catch (e) {
          if (e instanceof Error && (e.name === "AbortError" || e.name === "TimeoutError"))
            throw new LlmError(pick(idioma, "se agotó el tiempo de la IA para esta petición", "the AI ran out of time for this request"), "plazo");
          throw new LlmError(pick(idioma, `no se pudo conectar con ${label}`, `could not connect to ${label}`));
        }

        if (!res.ok) {
          const body = await res.text().catch(() => "");
          if (res.status === 400 && reasoning && /reasoning/i.test(body)) {
            reasoning = null;
            continue;
          }
          const retryable = res.status === 429 || res.status >= 500;
          const wait = Math.min(Number(res.headers.get("retry-after")) * 1000 || 1_000, RETRY_CAP_MS);
          if (retryable && !opts.sinReintentos && intento < 2 && req.deadline.remaining() > wait + 5_000) {
            await sleep(wait, req.deadline.signal);
            continue;
          }
          throw compatError(res.status, label, model, idioma);
        }

        let data: {
          model?: string;
          choices?: { message?: { content?: string | null }; finish_reason?: string }[];
          usage?: { prompt_tokens?: number; completion_tokens?: number };
        };
        try {
          data = await res.json();
        } catch (e) {
          if (e instanceof SyntaxError) throw new LlmError(pick(idioma, `la respuesta de ${label} no es JSON válido`, `the ${label} response is not valid JSON`), "esquema");
          throw errorSeguro(e, idioma);
        }
        const choice = data.choices?.[0];
        if (choice?.finish_reason === "length") throw new LlmError(pick(idioma, "la respuesta se cortó por longitud", "the response was cut off for length"), "esquema");

        let json: unknown;
        try {
          json = extractJson(choice?.message?.content ?? "");
        } catch {
          throw new LlmError(pick(idioma, "la salida del modelo no es JSON válido", "the model output is not valid JSON"), "esquema");
        }
        const parsed = req.schema.safeParse(json);
        if (!parsed.success) throw new LlmError(pick(idioma, "la salida del modelo no cumplió el esquema", "the model output did not match the schema"), "esquema");

        return {
          data: parsed.data,
          usage: { model: data.model ?? model, inputTokens: data.usage?.prompt_tokens ?? 0, outputTokens: data.usage?.completion_tokens ?? 0, ...(data.usage ? {} : { sinInformar: true as const }) },
        };
      }
    },
  };
}
