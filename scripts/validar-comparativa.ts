// Lee una colección de la comparativa que viene de un archivo: nada de lo que diga se da por cierto. Primero su forma
// y luego su coherencia con los casos planeados (verificarComparativa). Devuelve los problemas; nunca lanza por ellos.

import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { VERSION_EVALUADOR } from "../src/lib/evaluate";
import type { Caso } from "./casos-comparativa";
import { limitesDeSalida, MODOS, MOTIVOS_OMISION, verificarComparativa, VERSION_COMPARATIVA, type Comparativa, type Registro } from "./comparativa";

const n = z.int().nonnegative();
const fecha = z.iso.datetime();
const huella = z.string().regex(/^[0-9a-f]{64}$/);
const conteos = z.record(z.string(), n);
const tokens = z.object({ entrada: n, salida: n });
const consumo = z.enum(["sin-llamadas", "completo", "parcial", "desconocido"]);
const fallo = z.enum(["plazo", "cancelacion", "limite-llamadas", "limite-herramientas", "proveedor", "esquema", "interno"]);
const estadoEmpate = z.enum(["no-elegible", "sin-ia", "completada", "abstencion", ...fallo.options]);
const herramientas = z.partialRecord(z.enum(["buscarFacturas", "contrastarPar", "consultarAliasConfirmado"]), n) as unknown as z.ZodType<Record<string, number>>;
const rechazadas = z.partialRecord(z.enum(["par-ajeno", "confianza", "contradiccion", "objetado", "sin-evidencia", "no-disponible"]), n);

const metrica = z.object({ precision: z.number().min(0).max(1), recall: z.number().min(0).max(1), tp: n, fp: n, fn: n });
const tasa = z.object({ numerador: n, denominador: n, valor: z.number().min(0).max(1).nullable() }).refine((t) => t.numerador <= t.denominador, "el numerador supera al denominador");
const facturaRelacionada = z.object({ consultas: n, conEvidencia: n, aceptadas: n });
const propuestas = z.object({
  emitidas: n.optional(),
  descartadas: z.object({ sinPar: n, sinContraste: n, confianzaInvalida: n }).optional(),
  entregadas: n,
  aceptadas: n,
  rechazadas,
});

const reporte = z.object({
  versionEvaluador: z.literal(VERSION_EVALUADOR),
  conciliacion: metrica,
  hallazgos: metrica,
  enRevision: n,
  movimientosEnRevision: n.nullable(),
  idsInventados: n,
  contable: z.object({ correctas: n, incorrectas: n, faltantes: n, sinFacturaEsperada: n, contradictorias: n }),
  decisiones: z
    .object({
      abstencion: tasa,
      revisionExplicita: tasa,
      omisionSinRevision: tasa,
      asignacionSinEvidencia: tasa,
      coberturaConEvidencia: tasa,
      aciertosSinEvidencia: n,
      movimientos: z.array(
        z.object({
          txnId: z.string(),
          evidencia: z.enum(["ambiguo", "con-evidencia"]),
          destino: z.enum(["asignado", "en-revision", "sin-revision"]),
          contable: z.enum(["correcta", "incorrecta", "faltante", "sin-factura-esperada"]),
          investigacion: z.object({ grupo: z.string(), estado: estadoEmpate, propuestas: propuestas.optional() }).nullable(),
        }),
      ),
    })
    .nullable(),
  errores: z.array(z.string()),
});

const motor = z.enum(["clasico", "strands"]);
const resolutor = z.object({
  motor: z
    .object({
      solicitado: motor,
      disponible: motor.nullable(),
      efectivo: motor.nullable(),
      razon: z.enum(["ia-omitida", "ia-desactivada", "sin-proveedor", "cuota", "proveedor-incompatible", "destino-no-explicito", "destino-invalido", "inicializacion", "sin-empates"]).optional(),
    })
    .optional(),
  modelo: z.string().optional(),
  empates: z.object({ investigables: n, investigados: n, soloPersona: n }),
  abstenciones: n,
  fallos: n,
  propuestas: z.object({ emitidas: n.optional(), descartadas: n, entregadas: n, aceptadas: n, rechazadas: n }),
  llamadas: n.optional(),
  herramientas: herramientas.optional(),
  facturaRelacionada: facturaRelacionada.optional(),
  consumo: consumo.optional(),
  grupos: z.array(
    z.object({
      grupo: z.string(),
      txnIds: z.array(z.string()),
      estado: estadoEmpate,
      propuestas: propuestas.optional(),
      duracionMs: z.number().nonnegative().optional(),
      llamadas: n.optional(),
      herramientas: herramientas.optional(),
      consultasRechazadas: n.optional(),
      facturaRelacionada: facturaRelacionada.optional(),
      tokens: tokens.optional(),
      consumo: consumo.optional(),
      modelo: z.string().optional(),
      respaldo: z.literal(true).optional(),
    }),
  ),
});

const descripcion = {
  id: z.string(),
  grupo: z.enum(["ejemplo", "dificil", "abstencion"]),
  seed: z.int().nullable(),
  escala: z.int().nullable(),
  variante: z.enum(["ambiguo", "inequivoco"]).nullable(),
};
const registro = z.object({
  ...descripcion,
  huella,
  modo: z.enum(MODOS),
  versionEvaluador: z.literal(VERSION_EVALUADOR),
  modelo: z.string().min(1).nullable(),
  fecha,
  estado: z.enum(["completa", "sin-consulta", "degradada", "error", "omitida"]),
  motivo: z.enum([...MOTIVOS_OMISION, ...fallo.options, "sin-empates"]).nullable(),
  fallos: z.partialRecord(fallo, n),
  reporte: reporte.nullable(),
  duracionMs: n.nullable(),
  esperaMs: n.nullable(),
  peticiones: z.object({ total: n, porEstado: conteos, topesSalida: z.array(n).optional() }).nullable(),
  consumo: consumo.nullable(),
  tokens: tokens.nullable(),
  costoUsd: z.number().nonnegative().nullable(),
  herramientas: herramientas.nullable(),
  resolutor: resolutor.nullable(),
  candidatos: huella.nullable(),
  turno: z.int().min(1).max(MODOS.length).nullable(),
});
const limite = z.object({ solicitado: n, adaptador: n, efectivo: n });
const ajustes = z.object({ formato: z.string(), llamadas: z.string(), temperatura: z.string(), reintentos: z.string(), memoria: z.string() });
const coleccion: z.ZodType<Comparativa> = z.object({
  version: z.literal(VERSION_COMPARATIVA),
  versionEvaluador: z.literal(VERSION_EVALUADOR),
  fecha,
  origen: z.enum(["real", "simulada", "local"]),
  planeados: z.object({ casos: n, registros: n }),
  configuracion: z.object({
    proveedor: z.literal("compat").nullable(),
    modelo: z.string().min(1).nullable(),
    destino: z.string().nullable(),
    perfil: z.string().nullable(),
    maxTokensServicio: n.nullable(),
    limites: z.object({ "llm-solo": limite, "ia-csv": limite, strands: limite }),
    idioma: z.literal("es"),
    plazoMs: n,
    respaldo: z.literal(false),
    diferencias: z.object({ "llm-solo": ajustes, "ia-csv": ajustes, strands: ajustes }),
  }),
  casos: z.array(z.object({ ...descripcion, huella, cfdi: n, movimientos: n, conciliacionesEsperadas: n, hallazgosEsperados: n })),
  runs: z.array(registro),
});

export type Lectura<T> = { ok: true; datos: T } | { ok: false; errores: string[] };
const MAX_ERRORES = 20;
const fallar = (errores: string[]): Lectura<never> => ({ ok: false, errores: errores.length > MAX_ERRORES ? [...errores.slice(0, MAX_ERRORES), `… y ${errores.length - MAX_ERRORES} problema(s) más`] : errores });

export function leerJson(texto: string): Lectura<unknown> {
  try {
    return { ok: true, datos: JSON.parse(texto) };
  } catch {
    // El mensaje del intérprete puede repetir el contenido.
    return fallar(["no es JSON válido: está incompleto o malformado"]);
  }
}

/** Primer lugar en que difieren dos valores de JSON, o null si son iguales. */
export function primeraDiferencia(a: unknown, b: unknown, ruta = ""): string | null {
  if (isDeepStrictEqual(a, b)) return null;
  if (typeof a !== "object" || typeof b !== "object" || !a || !b || Array.isArray(a) !== Array.isArray(b)) return ruta || "(raíz)";
  const [x, y] = [a as Record<string, unknown>, b as Record<string, unknown>];
  for (const k of new Set([...Object.keys(x), ...Object.keys(y)])) {
    const dentro = primeraDiferencia(x[k], y[k], ruta ? `${ruta}.${k}` : k);
    if (dentro) return dentro;
  }
  return ruta || "(raíz)";
}

/** Las primeras colecciones solo guardaban lo que pedía cada modo; con el tope del servicio, el resto se deduce. */
function completarLimites(dato: unknown): unknown {
  const c = (dato as { configuracion?: { limites?: unknown; maxTokensServicio?: unknown } | null }).configuracion;
  if (!c || typeof c !== "object" || "limites" in c) return dato;
  const { maxTokensServicio: tope } = c;
  return tope === null || typeof tope === "number" ? { ...(dato as object), configuracion: { ...c, limites: limitesDeSalida(tope ?? undefined) } } : dato;
}

/**
 * Colección publicable: real, íntegra y del código vigente. `reglas` son los registros de solo reglas recién calculados;
 * si los guardados no coinciden, la medición es de otra versión del motor y no se puede comparar con el control.
 */
export function leerComparativa(dato: unknown, casos: Caso[], reglas: Registro[]): Lectura<Comparativa> {
  const { version, versionEvaluador, origen } = (typeof dato === "object" && dato ? dato : {}) as Record<string, unknown>;
  if (version !== VERSION_COMPARATIVA || versionEvaluador !== VERSION_EVALUADOR)
    return fallar([`versión incompatible: se espera la colección ${VERSION_COMPARATIVA} con el evaluador ${VERSION_EVALUADOR}`]);
  if (origen !== "real") return fallar([`el origen no es "real": una colección ${origen === "simulada" ? "simulada" : origen === "local" ? "local" : "sin origen conocido"} no se puede publicar`]);
  const forma = coleccion.safeParse(completarLimites(dato));
  if (!forma.success) return fallar(forma.error.issues.map((i) => `${i.path.join(".") || "(raíz)"}: ${i.message}`));
  const errores = verificarComparativa(forma.data, casos);
  if (errores.length) return fallar(errores);
  const guardadas = forma.data.runs.filter((r) => r.modo === "reglas");
  for (const [i, r] of guardadas.entries()) {
    const diferencia = primeraDiferencia(r.reporte, JSON.parse(JSON.stringify(reglas[i].reporte)));
    if (diferencia) errores.push(`${r.id} reglas: ${diferencia} no coincide con lo que calculan las reglas vigentes; hay que volver a medir`);
  }
  return errores.length ? fallar(errores) : { ok: true, datos: forma.data };
}
