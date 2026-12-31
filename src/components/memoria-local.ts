import { claveContexto, type ContextoMemoria, type ResultadoLocal } from "@/lib/contexto-memoria";
import { MEMORIA_VACIA, parseMemoria, type MemoriaAlias } from "@/lib/memoria";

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

/**
 * Reemplaza la memoria del contexto por la que devolvió `aplicarRevision`.
 * "datos": la memoria nueva no es válida o la guardada está dañada. En ambos casos se conserva
 * lo guardado; una memoria dañada solo se reemplaza después de `borrarContexto`.
 */
export function guardarContexto(c: ContextoMemoria | null, memoria: MemoriaAlias): ResultadoLocal<void> {
  const clave = claveContexto(c);
  if (!clave) return fallo("contexto");
  // Se guarda la copia validada: sin campos ajenos al esquema.
  const valida = parseMemoria(memoria);
  if (!valida) return fallo("datos");
  const actual = leerClave(clave);
  if (!actual.ok) return actual;
  return conAlmacen((almacen) => almacen.setItem(clave, JSON.stringify(valida)));
}

/** Borra la memoria del contexto, aunque esté dañada. La interfaz debe pedir confirmación antes. */
export function borrarContexto(c: ContextoMemoria | null): ResultadoLocal<void> {
  const clave = claveContexto(c);
  return clave ? conAlmacen((almacen) => almacen.removeItem(clave)) : fallo("contexto");
}

/** Indica si queda memoria antigua, sin interpretarla: también cuenta si es ilegible. */
export function hayLegado(): ResultadoLocal<boolean> {
  return conAlmacen((almacen) => almacen.getItem(CLAVE_MEMORIA) !== null);
}

/** Borra solo la memoria antigua. Requiere una acción explícita de la persona. */
export function borrarLegado(): ResultadoLocal<void> {
  return conAlmacen((almacen) => almacen.removeItem(CLAVE_MEMORIA));
}

// Funciones globales que usa Reconciler.tsx hasta que la tarea 008 las sustituya.

export function cargarMemoria(): MemoriaAlias {
  if (typeof window === "undefined") return MEMORIA_VACIA;
  try {
    const texto = window.localStorage.getItem(CLAVE_MEMORIA);
    return texto === null ? MEMORIA_VACIA : parseMemoria(JSON.parse(texto)) ?? MEMORIA_VACIA;
  } catch {
    return MEMORIA_VACIA;
  }
}

export function guardarMemoria(m: MemoriaAlias): void {
  try {
    window.localStorage.setItem(CLAVE_MEMORIA, JSON.stringify(m));
  } catch {
    // El navegador puede bloquear el almacenamiento o haber agotado su espacio.
  }
}
