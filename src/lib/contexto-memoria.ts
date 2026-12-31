// A quién pertenece una memoria de alias. Lo comparten el navegador y el servidor.
//
// El RFC de un contexto es el del titular: el contribuyente cuyas cuentas se concilian.
// `AliasAprendido.rfc` es otra cosa, el RFC de la contraparte, y nunca decide el contexto.
// Separar contextos evita cruces accidentales; no autentica ni controla el acceso.

export type ContextoMemoria =
  | { tipo: "muestra"; serie: "nov" | "recurrente" }
  | { tipo: "carga"; rfc: string };

export type ResultadoLocal<T> =
  | { ok: true; valor: T }
  | { ok: false; motivo: "contexto" | "datos" | "almacenamiento" | "conflicto" };

/** Mismo formato que acepta src/app/api/reconcile/route.ts. */
const FORMATO_RFC = /^[A-ZÑ&]{3,4}\d{6}[A-Z0-9]{3}$/i;
/** Público en general y extranjeros: los comparten muchas personas, así que no identifican a un titular. */
const RFC_GENERICOS = new Set(["XAXX010101000", "XEXX010101000"]);

/** Contexto de un conjunto de ejemplo. Los tres meses recurrentes comparten uno. */
export function contextoMuestra(ejemplo: unknown): ContextoMemoria | null {
  switch (ejemplo) {
    case "nov":
      return { tipo: "muestra", serie: "nov" };
    case "recurrente-1":
    case "recurrente-2":
    case "recurrente-3":
      return { tipo: "muestra", serie: "recurrente" };
    default:
      return null;
  }
}

/** Contexto de los archivos propios, según el RFC que el titular indicó de forma explícita. */
export function contextoCarga(rfc: unknown): ContextoMemoria | null {
  if (typeof rfc !== "string") return null;
  const limpio = rfc.trim();
  // Se valida antes de pasar a mayúsculas: «ß» o «ſ» se convertirían en letras válidas.
  if (!FORMATO_RFC.test(limpio)) return null;
  const titular = limpio.toUpperCase();
  return RFC_GENERICOS.has(titular) ? null : { tipo: "carga", rfc: titular };
}

/** Valida un contexto de origen desconocido y lo devuelve en su forma canónica. */
export function parseContexto(valor: unknown): ContextoMemoria | null {
  if (typeof valor !== "object" || valor === null) return null;
  const { tipo, serie, rfc } = valor as Record<string, unknown>;
  if (tipo === "carga") return contextoCarga(rfc);
  if (tipo === "muestra" && (serie === "nov" || serie === "recurrente")) return { tipo, serie };
  return null;
}

/** Clave de almacenamiento del contexto, o `null` si no es válido. */
export function claveContexto(valor: unknown): string | null {
  const contexto = parseContexto(valor);
  if (!contexto) return null;
  return contexto.tipo === "muestra"
    ? `mytro-memoria-v1:muestra:${contexto.serie}`
    : `mytro-memoria-v1:carga:${contexto.rfc}`;
}
