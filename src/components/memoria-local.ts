import { claveContexto, type ContextoMemoria, type ResultadoLocal } from "@/lib/contexto-memoria";
import { parseMemoria, type MemoriaAlias } from "@/lib/memoria";

/** Memoria anterior a los contextos: no se sabe de qué contribuyente es, así que nunca se migra. */
const CLAVE_MEMORIA = "mytro-memoria-v1";

type Fallo = Extract<ResultadoLocal<never>, { ok: false }>;
const fallo = (motivo: Fallo["motivo"]): Fallo => ({ ok: false, motivo });

/** Ejecuta un acceso a localStorage. Incluso obtener `window.localStorage` puede lanzar una excepción. */
function conAlmacen<T>(operar: (almacen: Storage) => T): ResultadoLocal<T> {
  try {
    return { ok: true, valor: operar(window.localStorage) };
  } catch {
    return fallo("almacenamiento");
  }
}

function leerClave(clave: string): ResultadoLocal<MemoriaAlias> {
  const texto = conAlmacen((almacen) => almacen.getItem(clave));
  if (!texto.ok) return texto;
  if (texto.valor === null) return { ok: true, valor: { version: 1, alias: [] } };
  try {
    const memoria = parseMemoria(JSON.parse(texto.valor));
    return memoria ? { ok: true, valor: memoria } : fallo("datos");
  } catch {
    return fallo("datos");
  }
}

/** Memoria del contexto; vacía si aún no se guarda nada. "datos": lo guardado está dañado. */
export function leerContexto(c: ContextoMemoria | null): ResultadoLocal<MemoriaAlias> {
  const clave = claveContexto(c);
  return clave ? leerClave(clave) : fallo("contexto");
}

const mismaMemoria = (a: MemoriaAlias, b: MemoriaAlias) => JSON.stringify(parseMemoria(a)) === JSON.stringify(parseMemoria(b));

/**
 * Reemplaza la memoria del contexto por la que devolvió `aplicarRevision`.
 * "datos": la memoria nueva no es válida o la guardada está dañada. En ambos casos se conserva
 * lo guardado; una memoria dañada solo se reemplaza después de `borrarContexto`.
 *
 * Con `base`, la última memoria sincronizada, responde "conflicto" si lo guardado ya es otra cosa.
 * Comparar y escribir son dos pasos: para que otra pestaña no se cuele en medio, el cliente lo
 * llama desde `conExclusion` (ver sesion-memoria.ts).
 */
export function guardarContexto(c: ContextoMemoria | null, memoria: MemoriaAlias, base?: MemoriaAlias): ResultadoLocal<void> {
  const clave = claveContexto(c);
  if (!clave) return fallo("contexto");
  // Se guarda la copia validada: sin campos ajenos al esquema.
  const valida = parseMemoria(memoria);
  if (!valida) return fallo("datos");
  const actual = leerClave(clave);
  if (!actual.ok) return actual;
  if (base && !mismaMemoria(actual.valor, base)) return fallo("conflicto");
  return conAlmacen((almacen) => almacen.setItem(clave, JSON.stringify(valida)));
}

/**
 * Borra la memoria del contexto, aunque esté dañada. La interfaz debe pedir confirmación antes.
 * Con `base` solo borra lo que la persona vio: esa memoria o, si es `null`, una dañada.
 */
export function borrarContexto(c: ContextoMemoria | null, base?: MemoriaAlias | null): ResultadoLocal<void> {
  const clave = claveContexto(c);
  if (!clave) return fallo("contexto");
  if (base !== undefined) {
    const actual = leerClave(clave);
    if (actual.ok) {
      if (!base || !mismaMemoria(actual.valor, base)) return fallo("conflicto");
    } else if (base || actual.motivo !== "datos") return actual;
  }
  return conAlmacen((almacen) => almacen.removeItem(clave));
}

/**
 * Ejecuta `operar` sin que otra pestaña que también use esta función opere a la vez sobre `clave`,
 * y en orden de llegada. Si el navegador no ofrece Web Locks, la ejecuta sin esa garantía.
 */
export async function conExclusion<T>(clave: string, operar: () => T): Promise<T> {
  let hecho: { valor: T } | undefined;
  const unaVez = () => (hecho ??= { valor: operar() }).valor;
  try {
    return await navigator.locks.request(clave, unaVez);
  } catch {
    return unaVez();
  }
}

/** Indica si queda memoria antigua, sin interpretarla: también cuenta si es ilegible. */
export function hayLegado(): ResultadoLocal<boolean> {
  return conAlmacen((almacen) => almacen.getItem(CLAVE_MEMORIA) !== null);
}

/** Borra solo la memoria antigua. Requiere una acción explícita de la persona. */
export function borrarLegado(): ResultadoLocal<void> {
  return conAlmacen((almacen) => almacen.removeItem(CLAVE_MEMORIA));
}
