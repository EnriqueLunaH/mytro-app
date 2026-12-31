// Prueba si un despliegue de Azure completa el intercambio que Mytro necesita con un solo empate sintético.
//
//   npm run prueba:azure                                  simulación, sin red ni claves (perfil nano, motor strands)
//   npm run prueba:azure -- --check                       simulación de todos los diagnósticos del perfil elegido
//   npm run prueba:azure -- --real --perfil=luna          prueba de pago: un despliegue, un motor, un empate
//   npm run prueba:azure -- --diagnostico                 estructura técnica de las peticiones, sin su contenido ni red
//   opciones: --perfil=nano|luna|deepseek  --motor=strands|clasico
//
// La red solo se usa con --real, después de validar la configuración. El informe trae códigos y contadores: nunca
// textos del modelo, argumentos, cabeceras, claves, destinos ni cuerpos de error.

import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";
import { ajustesChat, normalizarEndpointAzure, PERFILES_AZURE, esPerfilAzure, perfilPorNombre, type PerfilAzure } from "../src/lib/ai/azure";
import { createCompatProvider, type CompatOptions } from "../src/lib/ai/compat";
import { createStrandsDiferido } from "../src/lib/ai/resolutor";
import { createDeadline } from "../src/lib/deadline";
import { verificarDecisiones, type MotivoRechazo } from "../src/lib/evidencia";
import { createResolver } from "../src/lib/llm";
import { runPipeline } from "../src/lib/pipeline";
import type { AmbiguousGroup, ResolverDecision } from "../src/lib/reconcile";
import { buildSampleDataset, USER_RFC } from "../src/lib/sample";
import { estadoConsumo, falloDe } from "../src/lib/traza-resolutor";
import type { EstadisticasResolutor, EstadoConsumo, MotorResolutor } from "../src/lib/types";
import { describirError, leerError, type CausaHttp, type DetalleError } from "./error-azure";
import { describirEstructura } from "./estructura-azure";
import { azureSimulado, ESCENARIOS, type Escenario, type PeticionCapturada } from "./azure-simulado";

type Fetch = NonNullable<CompatOptions["fetch"]>;

/** Llamadas a inferencia que puede hacer una prueba. */
export const MAX_PETICIONES: Record<MotorResolutor, number> = { strands: 3, clasico: 1 };
export const MAX_TOKENS = 1024;
const PLAZO_MS = 105_000;

// ---------------------------------------------------------------------------
// Configuración
// ---------------------------------------------------------------------------

const VARIABLE_MODELO: Record<PerfilAzure, string> = { nano: "MODEL_GPT_NANO", luna: "MODEL_GPT_LUNA", deepseek: "MODEL_DEEPSEEK" };

export interface Configuracion {
  modo: "simulacion" | "check" | "diagnostico" | "real";
  perfil: PerfilAzure;
  motor: MotorResolutor;
  modelo: string;
  baseURL: string;
  apiKey: string;
}

/** La configuración no sirve. El mensaje nombra variables y opciones, nunca sus valores. */
export class ErrorConfiguracion extends Error {}

const DE_EJEMPLO = /^(tu|your)[-_]|^(mi|my)[-_](recurso|resource|clave|key|api|despliegue|deployment)|ejemplo|example|placeholder|change-?me|fictici|nombre-del|^x+$|^\.+$/i;

export function leerOpciones(args: string[]): Pick<Configuracion, "modo" | "perfil" | "motor"> {
  const valores = new Map<string, string>();
  for (const arg of args) {
    const m = /^--(check|real|diagnostico|perfil|motor)(?:=(.*))?$/.exec(arg);
    if (!m || (m[2] === undefined) !== ["check", "real", "diagnostico"].includes(m[1])) throw new ErrorConfiguracion("opción desconocida; usa --check, --diagnostico, --real, --perfil=nano|luna|deepseek y --motor=strands|clasico");
    if (valores.has(m[1])) throw new ErrorConfiguracion(`--${m[1]} está repetida; cada ejecución prueba un solo perfil y un solo motor`);
    valores.set(m[1], m[2] ?? "");
  }
  const modos = (["check", "diagnostico", "real"] as const).filter((m) => valores.has(m));
  if (modos.length > 1) throw new ErrorConfiguracion(`${modos.map((m) => `--${m}`).join(" y ")} no se pueden usar juntas`);
  const perfil = valores.get("perfil") ?? "nano";
  const motor = valores.get("motor") ?? "strands";
  if (!esPerfilAzure(perfil)) throw new ErrorConfiguracion(`perfil desconocido; usa ${PERFILES_AZURE.join(", ")}`);
  if (motor !== "strands" && motor !== "clasico") throw new ErrorConfiguracion("motor desconocido; usa strands o clasico");
  return { modo: modos[0] ?? "simulacion", perfil, motor };
}

/** Lee del entorno o de .env.local solo las variables de esta prueba: las claves de otros servicios no se cargan. */
export function configurar(args: string[], env: Record<string, string | undefined>, leerArchivo: () => string | null): Configuracion {
  const opciones = leerOpciones(args);
  if (opciones.modo !== "real") return { ...opciones, modelo: `despliegue-ficticio-${opciones.perfil}`, baseURL: "https://recurso-ficticio.services.ai.azure.com/openai/v1", apiKey: "clave-ficticia" };

  let archivo: Record<string, string | undefined> | undefined;
  const leer = (nombre: string) => env[nombre]?.trim() || (archivo ??= parseEnv(leerArchivo() ?? ""))[nombre]?.trim() || "";
  if (leer("MYTRO_DISABLE_LLM") === "1") throw new ErrorConfiguracion("MYTRO_DISABLE_LLM=1 apaga la IA; quítala para hacer la prueba real");
  const variable = VARIABLE_MODELO[opciones.perfil];
  const modelo = leer(variable);
  if (!modelo) throw new ErrorConfiguracion(`falta ${variable}, el nombre del despliegue`);
  if (!/^[a-z0-9][\w.-]{0,127}$/i.test(modelo) || DE_EJEMPLO.test(modelo)) throw new ErrorConfiguracion(`${variable} no es un nombre de despliegue válido`);
  const otro = perfilPorNombre(modelo);
  if (otro && otro !== opciones.perfil) throw new ErrorConfiguracion(`${variable} contiene el modelo del perfil ${otro}; se pidió ${opciones.perfil}`);
  const baseURL = normalizarEndpointAzure(leer("AZURE_AI_ENDPOINT"));
  if (!baseURL || DE_EJEMPLO.test(new URL(baseURL).hostname))
    throw new ErrorConfiguracion("AZURE_AI_ENDPOINT falta o no es válido; debe ser https://<recurso>.services.ai.azure.com/models o /openai/v1, sin nada más");
  const apiKey = leer("AZURE_AI_API_KEY");
  if (!/^[\x21-\x7e]{20,}$/.test(apiKey) || DE_EJEMPLO.test(apiKey)) throw new ErrorConfiguracion("AZURE_AI_API_KEY falta o es de ejemplo");
  return { ...opciones, modelo, baseURL, apiKey };
}

// ---------------------------------------------------------------------------
// Diagnósticos
// ---------------------------------------------------------------------------

/** Qué clase de resultado es: lo primero que hay que saber de una prueba. */
export type Clase = "correcta" | "decision-incorrecta" | "abstencion" | "sin-aceptar" | "configuracion" | "incompatibilidad" | "sin-diagnostico" | "servicio" | "limite" | "interno";

const DIAGNOSTICOS = {
  correcta: ["correcta", "propuso la factura correcta y el motor la aceptó"],
  "decision-incorrecta": ["decision-incorrecta", "el intercambio funcionó, pero el modelo eligió una factura equivocada"],
  abstencion: ["abstencion", "respondió sin proponer; es una respuesta válida, no un fallo, aunque en este empate los datos bastaban para decidir"],
  "sin-contraste": ["sin-aceptar", "propuso sin conocer antes el contraste de ese par; la propuesta se descartó"],
  "par-inexistente": ["sin-aceptar", "propuso un par que no existe en el empate"],
  "confianza-invalida": ["sin-aceptar", "propuso con una confianza fuera de rango"],
  rechazada: ["sin-aceptar", "el verificador del motor rechazó la propuesta"],
  incompleta: ["sin-aceptar", "no propuso factura para el movimiento de la prueba"],
  autenticacion: ["configuracion", "Azure no aceptó la clave (401); revisa AZURE_AI_API_KEY"],
  acceso: ["configuracion", "la clave no tiene acceso al recurso o al despliegue (403)"],
  despliegue: ["configuracion", "Azure no encuentra el despliegue; revisa su nombre"],
  "no-encontrado": ["configuracion", "el despliegue o la ruta no existe (404), sin precisar cuál; revisa el nombre del despliegue y AZURE_AI_ENDPOINT"],
  "parametro-no-admitido": ["incompatibilidad", "Azure no admite un parámetro; comprueba también que el perfil corresponda al despliegue"],
  "valor-no-admitido": ["incompatibilidad", "Azure no admite el valor de un parámetro; comprueba también que el perfil corresponda al despliegue"],
  "esquema-herramienta": ["incompatibilidad", "Azure rechazó el esquema de los parámetros de una herramienta"],
  "esquema-json": ["incompatibilidad", "Azure rechazó un esquema JSON de la petición"],
  "herramientas-rechazadas": ["incompatibilidad", "Azure rechazó el uso de herramientas o una de sus opciones"],
  "streaming-rechazado": ["incompatibilidad", "Azure rechazó el streaming o una de sus opciones"],
  "operacion-no-admitida": ["incompatibilidad", "el despliegue no admite esta operación"],
  "peticion-invalida": ["sin-diagnostico", "Azure rechazó la petición sin precisar un motivo que pruebe una incompatibilidad"],
  "http-sin-diagnostico": ["sin-diagnostico", "Azure rechazó la petición y su respuesta no identifica la causa"],
  streaming: ["incompatibilidad", "la respuesta en streaming llegó incompleta o no se pudo leer"],
  esquema: ["incompatibilidad", "la salida del modelo no cumplió el esquema"],
  filtro: ["servicio", "el filtro de contenido de Azure bloqueó la petición o la respuesta"],
  cuota: ["servicio", "cuota o límite de velocidad agotado (429)"],
  servicio: ["servicio", "Azure respondió con un error interno (5xx)"],
  transporte: ["servicio", "no se pudo completar la conexión, o el destino intentó redirigirla; revisa la red y el nombre del recurso"],
  plazo: ["servicio", "se agotó el tiempo de la prueba"],
  presupuesto: ["limite", "agotó las llamadas, consultas o tokens permitidos sin terminar"],
  cancelacion: ["interno", "la prueba se canceló"],
  interno: ["interno", "falló la propia prueba"],
} as const satisfies Record<string, readonly [Clase, string]> & Record<CausaHttp, readonly [Clase, string]>;
export type Causa = keyof typeof DIAGNOSTICOS;

interface Llamada {
  estado?: number;
  causa?: Causa;
  error?: DetalleError;
  fin?: string;
  /** La respuesta terminó como corresponde: con motivo de fin y, en streaming, con su marca de cierre. */
  completa: boolean;
}

/**
 * Envuelve el transporte: solo deja pasar POST al destino exacto, corta al llegar al máximo y anota de cada llamada lo
 * necesario para el diagnóstico. Es un segundo límite, independiente del que ya aplican los motores.
 */
function vigilar(enviar: Fetch, destino: string, maximo: number): { fetch: Fetch; llamadas: Llamada[] } {
  const llamadas: Llamada[] = [];
  return {
    llamadas,
    fetch: async (url, init = {}) => {
      if (llamadas.length >= maximo) throw new Error("máximo de llamadas");
      const llamada: Llamada = { completa: false };
      llamadas.push(llamada);
      if (String(url) !== destino || init.method?.toUpperCase() !== "POST" || init.redirect !== "error") {
        llamada.causa = "interno";
        throw new Error("petición no permitida");
      }
      let res: Response;
      try {
        res = await enviar(url, init);
      } catch (e) {
        llamada.causa = init.signal?.aborted ? "plazo" : "transporte";
        throw e;
      }
      llamada.estado = res.status;
      if (!res.ok) {
        if (res.status < 400) llamada.causa = "transporte";
        else {
          const { tools = [] } = JSON.parse(init.body as string) as { tools?: { function: { name: string } }[] };
          llamada.error = await leerError(res, tools.map((t) => t.function.name));
          llamada.causa = llamada.error.causa;
        }
        // Los motores solo necesitan el estado: lo que respondió Azure no pasa de aquí.
        return Response.json({}, { status: res.status });
      }
      const eventos = !!res.headers.get("content-type")?.includes("text/event-stream");
      return new Response(res.body?.pipeThrough(anotar(llamada, eventos)), { status: res.status, headers: res.headers });
    },
  };
}

/** Deja pasar la respuesta intacta y anota cómo terminó. */
function anotar(llamada: Llamada, eventos: boolean) {
  const decodificador = new TextDecoder();
  let resto = "";
  const leer = (json: string) => {
    try {
      const fin = (JSON.parse(json) as { choices?: { finish_reason?: unknown }[] }).choices?.[0]?.finish_reason;
      if (typeof fin === "string") llamada.fin = fin;
    } catch {
      // Una parte ilegible hará fallar al cliente; aquí basta con no darla por completa.
    }
  };
  return new TransformStream<Uint8Array, Uint8Array>({
    transform(parte, control) {
      resto += decodificador.decode(parte, { stream: true });
      if (eventos) {
        const lineas = resto.split(/\r?\n/);
        resto = lineas.pop()!;
        for (const linea of lineas) {
          const dato = /^data:\s*(.*)$/.exec(linea)?.[1];
          if (dato === "[DONE]") llamada.completa = llamada.fin !== undefined;
          else if (dato) leer(dato);
        }
      }
      control.enqueue(parte);
    },
    flush() {
      if (eventos) return;
      leer(resto);
      llamada.completa = llamada.fin !== undefined;
    },
  });
}

function causaDelFallo(e: unknown, ultima: Llamada | undefined, motor: MotorResolutor): Causa {
  const motivo = falloDe(e);
  if (motivo === "plazo" || motivo === "cancelacion") return motivo;
  if (motivo === "limite-llamadas" || motivo === "limite-herramientas") return "presupuesto";
  if (ultima?.causa) return ultima.causa;
  if (ultima?.fin === "length") return "presupuesto";
  if (ultima?.fin === "content_filter") return "filtro";
  if (motor === "strands" && ultima && !ultima.completa) return "streaming";
  return motivo === "esquema" ? "esquema" : motivo === "proveedor" && ultima?.estado === 200 ? "streaming" : "interno";
}

// ---------------------------------------------------------------------------
// Prueba
// ---------------------------------------------------------------------------

export interface Informe {
  modo: "simulacion" | "real";
  perfil: PerfilAzure;
  motor: MotorResolutor;
  causa: Causa;
  clase: Clase;
  /** Lo que se pudo reconocer del error de Azure. */
  error?: DetalleError;
  /** En `decision-incorrecta`, si el motor llegó a aceptarla. */
  aceptadaPorMotor?: boolean;
  estados: (number | null)[];
  herramientas?: Record<string, number>;
  propuestas: { emitidas: number; descartadas: number; aceptadas: number; rechazadas: Partial<Record<MotivoRechazo, number>> };
  /** Propuestas cuyo par contrastó antes el modelo. Solo Strands. */
  contrastadas?: number;
  duracionMs: number;
  consumo: EstadoConsumo;
  tokens?: { entrada: number; salida: number };
  /** Qué demostró esta ejecución. */
  capacidades: Record<string, boolean>;
}

/** El empate de noviembre que contiene T09, tal como lo entrega el motor, y su respuesta correcta. */
async function capturarEmpate(): Promise<{ grupo: AmbiguousGroup; objetivo: string; correctas: Map<string, string> }> {
  const ds = buildSampleDataset();
  const grupos: AmbiguousGroup[] = [];
  const r = await runPipeline(ds.cfdiFiles, { ...ds.bankCsv, kind: "csv" }, { rfc: USER_RFC, resolver: async (g) => (grupos.push(g), []) });
  const objetivo = ds.txnIdByKey.T09;
  const grupo = grupos.find((g) => g.txns.some((t) => t.id === objetivo));
  const evento = (folio: string) => {
    const uuid = r.cfdis.find((c) => c.folio === folio)?.uuid;
    return grupo?.events.find((e) => e.cfdiUuids.includes(uuid!))?.id;
  };
  const [a106, a105] = [evento("A106"), evento("A105")];
  if (!grupo || !a106 || !a105) throw new Error("el empate de referencia cambió");
  return { grupo, objetivo, correctas: new Map([[objetivo, a106], [ds.txnIdByKey.T10, a105]]) };
}

export async function probar(config: Configuracion, enviar: Fetch, reloj: () => number = () => performance.now()): Promise<Informe> {
  const { perfil, motor, modelo, baseURL, apiKey } = config;
  const { grupo, objetivo, correctas } = await capturarEmpate();
  const { fetch, llamadas } = vigilar(enviar, `${baseURL}/chat/completions`, MAX_PETICIONES[motor]);
  const transporte = { baseURL, apiKey, perfil, maxOutputTokens: MAX_TOKENS, fetch };
  const deadline = createDeadline(PLAZO_MS);
  const { resolver, stats } =
    motor === "strands" ? createStrandsDiferido({ modelo, transporte, deadline }) : createResolver(createCompatProvider({ model: modelo, ...transporte, sinReintentos: true }), deadline);

  const inicio = reloj();
  let decisiones: ResolverDecision[] = [];
  let fallo: Causa | undefined;
  try {
    decisiones = await resolver(grupo);
  } catch (e) {
    fallo = causaDelFallo(e, llamadas.at(-1), motor);
  }
  const duracionMs = Math.round(reloj() - inicio);

  const datos: EstadisticasResolutor = stats()[0] ?? { propuestas: { emitidas: 0, entregadas: 0 }, llamadas: 0, tokens: null };
  const { emitidas, sinPar = 0, sinContraste = 0, confianzaInvalida = 0 } = datos.propuestas;
  // El mismo control que aplica el motor antes de conciliar.
  const { aceptadas, rechazadas } = verificarDecisiones(grupo, decisiones);
  const correcta = (d: ResolverDecision) => correctas.get(d.txnId) === d.eventId;
  const deObjetivo = (d: ResolverDecision) => d.txnId === objetivo;
  const causa: Causa =
    fallo ??
    (!emitidas
      ? "abstencion"
      : !decisiones.every(correcta)
        ? "decision-incorrecta"
        : aceptadas.some(deObjetivo)
          ? "correcta"
          : rechazadas.some(({ decision }) => deObjetivo(decision))
            ? "rechazada"
            : sinContraste
              ? "sin-contraste"
              : sinPar
                ? "par-inexistente"
                : confianzaInvalida
                  ? "confianza-invalida"
                  : "incompleta");

  const motivos: Partial<Record<MotivoRechazo, number>> = {};
  for (const { motivo } of rechazadas) motivos[motivo] = (motivos[motivo] ?? 0) + 1;
  const consumo = estadoConsumo({ ...datos, llamadas: llamadas.length });
  const respondio = llamadas.some((l) => l.estado === 200);
  const consultas = Object.values(datos.herramientas ?? {}).reduce((a, b) => a + b, 0) - (datos.consultasRechazadas ?? 0);
  return {
    modo: config.modo === "real" ? "real" : "simulacion",
    perfil,
    motor,
    causa,
    clase: DIAGNOSTICOS[causa][0],
    ...(fallo && llamadas.at(-1)?.error ? { error: llamadas.at(-1)!.error } : {}),
    ...(causa === "decision-incorrecta" ? { aceptadaPorMotor: aceptadas.some((d) => !correcta(d)) } : {}),
    estados: llamadas.map((l) => l.estado ?? null),
    herramientas: datos.herramientas,
    propuestas: { emitidas, descartadas: sinPar + sinContraste + confianzaInvalida, aceptadas: aceptadas.length, rechazadas: motivos },
    ...(motor === "strands" ? { contrastadas: datos.propuestas.entregadas } : {}),
    duracionMs,
    consumo,
    ...(datos.tokens && consumo !== "desconocido" ? { tokens: datos.tokens } : {}),
    capacidades: {
      "clave, despliegue y parámetros aceptados": respondio,
      ...(motor === "strands"
        ? {
            "streaming completo": llamadas.some((l) => l.estado === 200 && l.completa),
            "consulta de herramientas": consultas > 0,
            "continuación tras recibir resultados": consultas > 0 && llamadas.filter((l) => l.estado === 200 && l.completa).length > 1,
          }
        : {}),
      "salida estructurada válida": !fallo,
      "propuesta aceptada por el motor": aceptadas.length > 0,
      "consumo de tokens informado": consumo === "completo",
    },
  };
}

// ---------------------------------------------------------------------------
// Informe
// ---------------------------------------------------------------------------

const CLASES: Record<Clase, string> = {
  correcta: "COMPATIBLE",
  "decision-incorrecta": "DECISIÓN INCORRECTA DEL MODELO",
  abstencion: "ABSTENCIÓN DEL MODELO",
  "sin-aceptar": "PROPUESTA QUE NO SE PUEDE ACEPTAR",
  configuracion: "PROBLEMA DE CONFIGURACIÓN",
  incompatibilidad: "INCOMPATIBILIDAD ENTRE EL DESPLIEGUE Y LA PETICIÓN",
  "sin-diagnostico": "RECHAZO SIN CAUSA IDENTIFICADA (no prueba una incompatibilidad del modelo)",
  servicio: "FALLO TEMPORAL O DEL SERVICIO (no dice nada del modelo)",
  limite: "LÍMITE DE LA PRUEBA ALCANZADO",
  interno: "ERROR DE LA PRUEBA",
};

const lista = (o: Record<string, number>) =>
  Object.entries(o)
    .filter(([, n]) => n)
    .map(([k, n]) => `${k} ${n}`)
    .join(", ") || "ninguna";

export function describir(i: Informe): string {
  const real = i.modo === "real";
  const demostrado = Object.entries(i.capacidades);
  const faltan = demostrado.filter(([, si]) => !si).map(([c]) => c);
  const si = demostrado.filter(([, ok]) => ok).map(([c]) => c);
  const consumo = {
    "sin-llamadas": "sin llamadas",
    completo: `${i.tokens?.entrada} de entrada, ${i.tokens?.salida} de salida`,
    parcial: `parcial: al menos ${i.tokens?.entrada} de entrada y ${i.tokens?.salida} de salida`,
    desconocido: "desconocido: Azure no lo informó (no equivale a cero)",
  }[i.consumo];
  return [
    real ? "PRUEBA REAL EN AZURE" : "SIMULACIÓN: sin red; no dice nada de Azure y sus cifras son ficticias",
    `Perfil: ${i.perfil} · Motor: ${i.motor}`,
    `Resultado: ${CLASES[i.clase]}`,
    `Causa de parada: ${i.causa}: ${DIAGNOSTICOS[i.causa][1]}${i.aceptadaPorMotor === undefined ? "" : i.aceptadaPorMotor ? "; el motor la aceptó" : "; el motor la rechazó"}`,
    ...(i.error ? [`Detalle del error: ${describirError(i.error)}`] : []),
    `Llamadas: ${i.estados.length} de ${MAX_PETICIONES[i.motor]} (HTTP ${i.estados.map((e) => e ?? "sin respuesta").join(", ") || "ninguna"})`,
    ...(i.herramientas ? [`Herramientas: ${lista(i.herramientas)}`] : []),
    `Propuestas: ${i.propuestas.emitidas} emitidas, ${i.propuestas.descartadas} descartadas, ${i.propuestas.aceptadas} aceptadas; rechazadas por el motor: ${lista(i.propuestas.rechazadas)}`,
    ...(i.contrastadas === undefined ? [] : [`Con contraste previo: ${i.contrastadas} de ${i.propuestas.emitidas}`]),
    `Duración: ${i.duracionMs} ms${real ? "" : " (ficticia)"}`,
    `Tokens: ${consumo}${real ? "" : " (ficticios)"}`,
    `Comprobado en esta ejecución: ${si.join("; ") || "nada"}`,
    `Sin comprobar: ${faltan.join("; ") || "nada"}`,
  ].join("\n");
}

// ---------------------------------------------------------------------------
// --check: cada situación simulada debe dar su diagnóstico
// ---------------------------------------------------------------------------

/** Causa y número de llamadas que se esperan. null: no aplica al motor clásico. */
const ESPERADO: Record<Escenario, { causa: Causa; strands: number; clasico: number | null; consumo?: EstadoConsumo }> = {
  correcta: { causa: "correcta", strands: 2, clasico: 1, consumo: "completo" },
  "sin-contraste": { causa: "sin-contraste", strands: 1, clasico: null },
  vacia: { causa: "abstencion", strands: 1, clasico: 1 },
  incorrecta: { causa: "decision-incorrecta", strands: 2, clasico: 1 },
  bucle: { causa: "presupuesto", strands: 3, clasico: null },
  "sin-consumo": { causa: "correcta", strands: 2, clasico: 1, consumo: "desconocido" },
  corte: { causa: "streaming", strands: 1, clasico: null },
  "400": { causa: "http-sin-diagnostico", strands: 1, clasico: 1 },
  "400-parametro": { causa: "parametro-no-admitido", strands: 1, clasico: 1 },
  "400-esquema": { causa: "esquema-herramienta", strands: 1, clasico: 1 },
  "401": { causa: "autenticacion", strands: 1, clasico: 1 },
  "403": { causa: "acceso", strands: 1, clasico: 1 },
  "404": { causa: "despliegue", strands: 1, clasico: 1 },
  "429": { causa: "cuota", strands: 1, clasico: 1 },
  "503": { causa: "servicio", strands: 1, clasico: 1, consumo: "desconocido" },
};

/** Errores en la forma de una petición, según el perfil. `ultima`: es la que agota las llamadas del agente, que solo admite la respuesta. */
export function revisarPeticion({ url, init, cuerpo }: PeticionCapturada, { baseURL, apiKey, modelo, perfil, motor }: Configuracion, ultima = false): string[] {
  const { esfuerzoConHerramientas, sinForzarHerramienta, sinTemperatura, tope } = ajustesChat({ baseURL, model: modelo, perfil });
  const campoTope = tope ?? (motor === "strands" ? "max_completion_tokens" : "max_tokens");
  const reglas: [string, boolean][] = [
    ["ruta", url === `${baseURL}/chat/completions` && init.method?.toUpperCase() === "POST"],
    ["redirecciones", init.redirect === "error"],
    ["autenticación", new Headers(init.headers).get("authorization") === `Bearer ${apiKey}`],
    ["despliegue", cuerpo.model === modelo],
    ["tope de tokens", cuerpo[campoTope] === MAX_TOKENS && !((campoTope === "max_tokens" ? "max_completion_tokens" : "max_tokens") in cuerpo)],
    ["temperature", "temperature" in cuerpo === (motor === "clasico" && !sinTemperatura)],
    ["reasoning_effort", cuerpo.reasoning_effort === (motor === "strands" ? esfuerzoConHerramientas : undefined)],
    ["herramientas", (cuerpo.tools?.length ?? 0) === (motor === "strands" ? (ultima ? 1 : 4) : 0)],
    ["herramienta forzada", "tool_choice" in cuerpo === (ultima && !sinForzarHerramienta)],
  ];
  return reglas.filter(([, ok]) => !ok).map(([nombre]) => nombre);
}

async function comprobar(config: Configuracion, escribir: (texto: string) => void): Promise<number> {
  let fallos = 0;
  escribir(`SIMULACIÓN de diagnósticos: perfil ${config.perfil}, motor ${config.motor}. Sin red ni claves.`);
  for (const escenario of ESCENARIOS) {
    const esperado = ESPERADO[escenario];
    const llamadas = esperado[config.motor];
    if (llamadas === null) continue;
    const { peticiones, enviar } = azureSimulado(config.perfil, escenario);
    const i = await probar(config, enviar);
    const errores = [
      ...(i.causa === esperado.causa ? [] : [`causa ${i.causa}, se esperaba ${esperado.causa}`]),
      ...(peticiones.length === llamadas ? [] : [`${peticiones.length} llamadas, se esperaban ${llamadas}`]),
      ...(esperado.consumo && i.consumo !== esperado.consumo ? [`consumo ${i.consumo}, se esperaba ${esperado.consumo}`] : []),
      ...new Set(peticiones.flatMap((p, n) => revisarPeticion(p, config, n + 1 === MAX_PETICIONES.strands)).map((r) => `petición: ${r}`)),
    ];
    if (errores.length) fallos++;
    escribir(`${errores.length ? "FALLA" : "ok   "} ${escenario} → ${i.causa} (${CLASES[i.clase]}), ${peticiones.length} llamada(s)${errores.length ? `: ${errores.join("; ")}` : ""}`);
  }
  escribir(fallos ? `${fallos} situación(es) con un diagnóstico inesperado` : "OK: cada situación simulada produjo su diagnóstico");
  return fallos ? 1 : 0;
}

/** Muestra qué se enviaría, con una ejecución simulada completa. */
async function diagnosticar(config: Configuracion, escribir: (texto: string) => void): Promise<number> {
  const { peticiones, enviar } = azureSimulado(config.perfil);
  await probar(config, enviar);
  escribir(`DIAGNÓSTICO LOCAL: perfil ${config.perfil}, motor ${config.motor}. Petición simulada, sin red, contenido ni claves.`);
  // Los turnos siguientes repiten los parámetros; lo que cambia son sus mensajes.
  peticiones.forEach((p, i) => escribir(`\nPetición ${i + 1} de ${peticiones.length}\n${describirEstructura(p)}`));
  return 0;
}

export interface Entorno {
  env: Record<string, string | undefined>;
  leerArchivo: () => string | null;
  /** Red de la prueba real. */
  red: Fetch;
  escribir: (texto: string) => void;
}

/** Devuelve 0 si la prueba fue correcta, 2 si la configuración no permite empezar y 1 en los demás casos. */
export async function ejecutar(args: string[], { env, leerArchivo, red, escribir }: Entorno): Promise<number> {
  try {
    const config = configurar(args, env, leerArchivo);
    if (config.modo === "diagnostico") return await diagnosticar(config, escribir);
    if (config.modo === "check") return await comprobar(config, escribir);
    const informe = await probar(config, config.modo === "real" ? red : azureSimulado(config.perfil).enviar);
    escribir(describir(informe));
    return informe.causa === "correcta" ? 0 : 1;
  } catch (e) {
    if (e instanceof ErrorConfiguracion) {
      escribir(`PROBLEMA DE CONFIGURACIÓN: ${e.message}. No se hizo ninguna llamada.`);
      return 2;
    }
    // Su mensaje podría repetir datos de la petición.
    escribir("ERROR DE LA PRUEBA: falló antes de terminar.");
    return 1;
  }
}

// Solo al ejecutarlo directamente: importarlo no prueba nada.
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const archivo = ".env.local";
  void ejecutar(process.argv.slice(2), {
    env: process.env,
    leerArchivo: () => (existsSync(archivo) ? readFileSync(archivo, "utf8") : null),
    red: (url, init) => fetch(url, init),
    escribir: (texto) => console.log(texto),
  }).then((codigo) => {
    process.exitCode = codigo;
  });
}
