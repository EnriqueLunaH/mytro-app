// Lee un error HTTP de Azure sin repetir lo que dice. Todo lo que sale de aquí pertenece a una lista cerrada: un código,
// un tipo o un nombre de parámetro desconocido se informa como «no reconocido», nunca con su texto. El mensaje solo se
// usa para buscar en él nombres de esas listas.

/** Tope de lo que se lee del cuerpo de un error. */
const MAX_CUERPO = 64 * 1024;
const MAX_CAMPO = 200;

export type CausaHttp =
  | "autenticacion" | "acceso" | "despliegue" | "no-encontrado" | "cuota" | "servicio" | "filtro"
  | "parametro-no-admitido" | "valor-no-admitido" | "esquema-herramienta" | "esquema-json" | "herramientas-rechazadas" | "streaming-rechazado" | "operacion-no-admitida"
  | "peticion-invalida" | "http-sin-diagnostico";

/** Códigos y tipos que se pueden mostrar, y la causa que identifican. `null`: son demasiado generales para identificarla. */
const CODIGOS: Record<string, CausaHttp | null> = {
  unsupported_parameter: "parametro-no-admitido",
  unknown_parameter: "parametro-no-admitido",
  unsupported_value: "valor-no-admitido",
  invalid_value: "valor-no-admitido",
  invalid_function_parameters: "esquema-herramienta",
  invalid_json_schema: "esquema-json",
  OperationNotSupported: "operacion-no-admitida",
  DeploymentNotFound: "despliegue",
  model_not_found: "despliegue",
  content_filter: "filtro",
  ResponsibleAIPolicyViolation: "filtro",
  missing_required_parameter: "peticion-invalida",
  invalid_type: "peticion-invalida",
  context_length_exceeded: "peticion-invalida",
  invalid_request_error: null,
  BadRequest: null,
  invalid_api_key: null,
  Unauthorized: null,
  PermissionDenied: null,
  Forbidden: null,
  NotFound: null,
  insufficient_quota: null,
  rate_limit_exceeded: null,
  RateLimitReached: null,
  too_many_requests: null,
  server_error: null,
  internal_error: null,
  InternalServerError: null,
  service_unavailable: null,
};
const CANONICOS = new Map(Object.keys(CODIGOS).map((c) => [c.toLowerCase(), c]));

/** Marca de un campo que venía en la respuesta y no se puede mostrar. */
export const NO_RECONOCIDO = "(no reconocido)";

function codigoSeguro(valor: unknown): string | undefined {
  if (valor === undefined || valor === null || valor === "") return undefined;
  // Algunas respuestas repiten el estado HTTP como código.
  if (/^[1-5]\d\d$/.test(String(valor)) && typeof valor !== "object") return String(valor);
  return (typeof valor === "string" && valor.length <= MAX_CAMPO && CANONICOS.get(valor.toLowerCase())) || NO_RECONOCIDO;
}

/** Parámetros de la raíz de una petición de Chat Completions. */
const RAICES = new Set([
  "model", "messages", "tools", "tool_choice", "parallel_tool_calls", "response_format", "stream", "stream_options", "max_completion_tokens", "max_tokens",
  "temperature", "top_p", "reasoning_effort", "verbosity", "store", "metadata", "seed", "stop", "n", "frequency_penalty", "presence_penalty", "logprobs", "top_logprobs", "logit_bias",
]);
/** Nombres que pueden seguir a una raíz: los de la API, los de JSON Schema y los campos que define Mytro. */
const SEGMENTOS = new Set([
  "role", "content", "type", "text", "name", "tool_calls", "tool_call_id", "id", "function", "arguments", "description", "parameters", "strict", "include_usage", "json_schema", "schema",
  "$schema", "properties", "items", "required", "additionalProperties", "enum", "minLength", "maxLength", "minimum", "maximum", "anyOf",
  "txnId", "eventId", "decisiones", "confidence", "razon",
]);

/**
 * Forma canónica de una ruta como `tools.0.function.parameters` → `tools[0].function.parameters`. Desde el primer
 * segmento desconocido se corta con «…». Devuelve undefined si ni la raíz se reconoce.
 */
export function normalizarParametro(valor: unknown): string | undefined {
  if (typeof valor !== "string" || !valor || valor.length > MAX_CAMPO) return undefined;
  const [raiz, ...resto] = valor.replace(/\[(\d+)\]/g, ".$1").split(".");
  if (!RAICES.has(raiz)) return undefined;
  let ruta = raiz;
  for (const s of resto) {
    if (/^\d{1,2}$/.test(s)) ruta += `[${Number(s)}]`;
    else if (SEGMENTOS.has(s)) ruta += `.${s}`;
    else return `${ruta}.…`;
  }
  return ruta;
}

export interface DetalleError {
  estado: number;
  causa: CausaHttp;
  /** Qué se recibió, para saber si faltaba el detalle o no se pudo leer. */
  cuerpo: "json" | "json-sin-error" | "no-json" | "vacio";
  codigo?: string;
  tipo?: string;
  interno?: string;
  parametro?: string;
  /** El parámetro se encontró nombrado en el mensaje, no en su campo. */
  parametroPorMensaje?: true;
  /** Herramienta de Mytro a la que se refiere el error. */
  herramienta?: string;
  /** UUID con el que Azure identifica la petición, para soporte. */
  solicitud?: string;
}

const objeto = (v: unknown): Record<string, unknown> | undefined => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined);

const CABECERAS_SOLICITUD = ["apim-request-id", "x-ms-request-id", "x-request-id"];
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** Primer código interno que identifique algo; si ninguno lo hace, el primero presente. */
function codigoInterno(error: Record<string, unknown>): string | undefined {
  const vistos: string[] = [];
  let nivel: Record<string, unknown> | undefined = error;
  for (let i = 0; i < 4 && nivel; i++) {
    nivel = objeto(nivel.innererror) ?? objeto(nivel.innerError) ?? objeto(nivel.inner_error) ?? objeto(Array.isArray(nivel.details) ? nivel.details[0] : undefined);
    const codigo = codigoSeguro(nivel?.code);
    if (codigo) vistos.push(codigo);
  }
  return vistos.find((c) => CODIGOS[c]) ?? vistos.find((c) => c !== NO_RECONOCIDO) ?? vistos[0];
}

function clasificar(estado: number, codigos: (string | undefined)[], parametro: string | undefined): CausaHttp {
  const especifica = codigos.map((c) => (c ? CODIGOS[c] : null)).find((c) => c);
  if (especifica === "filtro") return "filtro";
  if (estado === 401) return "autenticacion";
  if (estado === 403) return "acceso";
  if (estado === 429) return "cuota";
  if (estado >= 500) return "servicio";
  if (estado === 404 && !especifica) return "no-encontrado";
  if (especifica === "parametro-no-admitido" || especifica === "valor-no-admitido") {
    if (/^tools\[\d+\]\.function\.parameters/.test(parametro ?? "")) return "esquema-herramienta";
    if (/^(tools|tool_choice|parallel_tool_calls)\b/.test(parametro ?? "")) return "herramientas-rechazadas";
    if (/^stream(_options)?\b/.test(parametro ?? "")) return "streaming-rechazado";
  }
  // Sin código específico, saber qué parámetro nombró Azure localiza el rechazo pero no dice su motivo.
  return especifica ?? (parametro ? "peticion-invalida" : "http-sin-diagnostico");
}

/** `herramientas`: nombres enviados, en su orden. Es lo único de la petición que puede aparecer en el resultado. */
export function interpretarError(estado: number, cabeceras: Headers, texto: string, herramientas: string[] = []): DetalleError {
  let raiz: Record<string, unknown> | undefined;
  let cuerpo: DetalleError["cuerpo"] = texto.trim() ? "no-json" : "vacio";
  try {
    raiz = objeto(JSON.parse(texto));
    cuerpo = "json-sin-error";
  } catch {
    // Queda como «no-json» o «vacio».
  }
  // La mayoría lo trae en `error`; algunas pasarelas ponen los campos en la raíz.
  const error = objeto(raiz?.error) ?? (raiz && ("code" in raiz || "message" in raiz) ? raiz : undefined);
  if (error) cuerpo = "json";

  const codigo = codigoSeguro(error?.code);
  const tipo = codigoSeguro(error?.type);
  const interno = error && codigoInterno(error);
  const citados = typeof error?.message === "string" ? [...error.message.slice(0, 4_000).matchAll(/['"`]([^'"`\s]{1,200})['"`]/g)].map((m) => m[1]) : [];

  const declarado = normalizarParametro(error?.param);
  // El primero que se cita es el rechazado; los siguientes suelen ser la alternativa que se propone.
  const deMensaje = error?.param ? undefined : citados.map(normalizarParametro).find((p) => p && !p.endsWith("…"));
  const parametro = declarado ?? deMensaje ?? (error?.param ? NO_RECONOCIDO : undefined);
  const indice = /^tools\[(\d+)\]/.exec(parametro ?? "")?.[1];
  const herramienta = (indice !== undefined ? herramientas[Number(indice)] : undefined) ?? herramientas.find((h) => citados.includes(h));
  const solicitud = CABECERAS_SOLICITUD.map((c) => cabeceras.get(c)?.trim()).find((v) => v && UUID.test(v));

  return {
    estado,
    causa: clasificar(estado, [codigo, interno, tipo], parametro === NO_RECONOCIDO ? undefined : parametro),
    cuerpo,
    ...(codigo ? { codigo } : {}),
    ...(tipo ? { tipo } : {}),
    ...(interno ? { interno } : {}),
    ...(parametro ? { parametro } : {}),
    ...(deMensaje ? { parametroPorMensaje: true as const } : {}),
    ...(herramienta ? { herramienta } : {}),
    ...(solicitud ? { solicitud: solicitud.toLowerCase() } : {}),
  };
}

/** Lee el cuerpo con un tope y lo interpreta. Nada del original se conserva. */
export async function leerError(res: Response, herramientas: string[]): Promise<DetalleError> {
  let texto = "";
  try {
    const lector = res.body?.getReader();
    const decodificador = new TextDecoder();
    while (lector && texto.length < MAX_CUERPO) {
      const { done, value } = await lector.read();
      if (done) break;
      texto += decodificador.decode(value, { stream: true });
    }
    void lector?.cancel().catch(() => {});
  } catch {
    // Con lo que haya llegado basta: el estado HTTP ya se conoce.
  }
  return interpretarError(res.status, res.headers, texto, herramientas);
}

/** Una línea para el informe. */
export function describirError(d: DetalleError): string {
  const sinDetalle = { json: "", "json-sin-error": "respuesta JSON sin detalle de error", "no-json": "respuesta que no es JSON", vacio: "respuesta sin cuerpo" }[d.cuerpo];
  return [
    `HTTP ${d.estado}`,
    ...(sinDetalle ? [sinDetalle] : [`código ${d.codigo ?? "ausente"}`, `tipo ${d.tipo ?? "ausente"}`, `código interno ${d.interno ?? "ausente"}`]),
    ...(sinDetalle ? [] : [`parámetro ${d.parametro ?? "ausente"}${d.parametroPorMensaje ? " (citado en el mensaje)" : ""}`]),
    ...(d.herramienta ? [`herramienta ${d.herramienta}`] : []),
    `id de solicitud ${d.solicitud ?? "ausente"}`,
  ].join(" · ");
}
