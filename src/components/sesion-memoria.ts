import { anticiparAprendizaje, type PropuestaAlias } from "@/lib/aprendizaje";
import { claveContexto, type ContextoMemoria, type ResultadoLocal } from "@/lib/contexto-memoria";
import { MEMORIA_VACIA, olvidarAlias, type AliasAprendido, type MemoriaAlias } from "@/lib/memoria";
import { aplicarRevisionConMemoria, validarRevision, type DecisionHumana, type RevisionConMemoria } from "@/lib/revision";
import type { ReconciliationResult } from "@/lib/types";
import { borrarContexto, conExclusion, guardarContexto, leerContexto } from "./memoria-local";

/**
 * - `lectura`, `guardado`, `borrado`: el navegador no permitió esa operación.
 * - `danada`: lo guardado es ilegible; no se escribe hasta restablecerlo.
 * - `invalida`: la memoria nueva no cumple el esquema; lo guardado sigue bien.
 * - `conflicto`: otra pestaña cambió lo guardado desde la última sincronización.
 * - `recarga`: hay un conflicto y tampoco se pudo leer la memoria actual; todo sigue como estaba.
 */
export type AvisoMemoria = "lectura" | "recarga" | "guardado" | "borrado" | "danada" | "invalida" | "conflicto";

export interface VistaMemoria {
  contexto: ContextoMemoria | null;
  /** Lo que usa el reporte. Tras un fallo puede incluir alias confirmados que no se guardaron. */
  memoria: MemoriaAlias;
  aviso: AvisoMemoria | null;
  /** Alias que enseñaron las confirmaciones de este reporte, estén guardados o no. */
  aprendidos: AliasAprendido[];
  /** Lo último que se comprobó que hay en el navegador. Es lo único que se puede dar por guardado. */
  guardada: MemoriaAlias;
  /** Hay una confirmación, una recarga, un olvido o un restablecimiento sin terminar: no se aceptan confirmaciones. */
  ocupada: boolean;
  /** Se está aplicando una confirmación: la persona ya decidió, pero el reporte aún no lo muestra. */
  confirmando: boolean;
  /** El último guardado falló por el navegador y se puede repetir sin pisar nada. */
  reintentable: boolean;
}

export type EstadoAlias = "guardados" | "pendientes" | "temporales" | "noGuardados" | "olvidados";

/** Dónde está hoy un alias aprendido en el reporte. */
export function estadoDeAlias({ contexto, memoria, guardada, aviso }: VistaMemoria, alias: AliasAprendido): EstadoAlias {
  if (tiene(guardada, alias)) return "guardados";
  if (!tiene(memoria, alias)) return "olvidados";
  if (!contexto) return "temporales";
  // Con la memoria dañada, en conflicto o inválida no hay un guardado posible: no se promete.
  return aviso === "conflicto" || aviso === "recarga" || aviso === "danada" || aviso === "invalida" ? "noGuardados" : "pendientes";
}

/** Cuántos alias aprendidos en el reporte hay en cada estado. */
export function estadoDelAprendizaje(vista: VistaMemoria): Record<EstadoAlias, number> {
  const estado = { guardados: 0, pendientes: 0, temporales: 0, noGuardados: 0, olvidados: 0 };
  for (const alias of vista.aprendidos) estado[estadoDeAlias(vista, alias)]++;
  return estado;
}

/** Liga una autorización a la memoria para la que se dio. Los reportes sin contexto propio comparten marca. */
const marcaDe = (contexto: ContextoMemoria | null) => claveContexto(contexto) ?? "temporal";

/** Lo que enseñaría confirmar esa selección, con la misma memoria y las mismas huellas que usará `confirmar`. */
export const anticipar = (
  { contexto, memoria }: Pick<VistaMemoria, "contexto" | "memoria">,
  result: ReconciliationResult,
  itemId: string,
  decisiones: DecisionHumana[],
  fecha: string,
): PropuestaAlias[] => anticiparAprendizaje(result, itemId, decisiones, memoria, fecha, marcaDe(contexto));

export interface SesionMemoria {
  vista: () => VistaMemoria;
  suscribir: (avisar: () => void) => () => void;
  /**
   * Única vía para aprender: aplica una revisión humana válida, con su segunda pasada, y guarda lo que enseñó.
   * `null` si no es válida o si la memoria está `ocupada`: no cambia nada y se puede repetir después.
   * Mientras calcula, la sesión queda `ocupada`, así que una decisión nunca se aplica dos veces ni sobre un
   * reporte a medias. El candado del navegador se pide solo para guardar, no durante el cálculo.
   *
   * Un alias con evidencia en contra solo se aprende si su huella (ver `anticipar`) está en `autorizaciones`. Se
   * vuelve a analizar aquí: una huella de otra selección, otro contexto u otra evidencia no autoriza nada.
   */
  confirmar: (
    result: ReconciliationResult,
    itemId: string,
    decisiones: DecisionHumana[],
    fecha: string,
    autorizaciones?: string[],
  ) => Promise<(RevisionConMemoria & { guardado: Promise<void> }) | null>;
  /** Repite un guardado que falló por el navegador. No vuelve a aplicar ninguna decisión. */
  reintentar: () => Promise<void>;
  olvidar: (alias: AliasAprendido) => Promise<void>;
  olvidarTodo: () => Promise<void>;
  /** Borra una memoria dañada. No borra nada si otra pestaña ya la reparó. */
  restablecer: () => Promise<void>;
  /** Adopta lo que hay guardado y descarta lo que este reporte no pudo guardar. No fusiona. */
  recargar: () => Promise<void>;
}

const mismoAlias = (a: AliasAprendido, b: AliasAprendido) =>
  a.rfc === b.rfc && a.nombre === b.nombre && a.ejemplo === b.ejemplo && a.periodo === b.periodo && a.fecha === b.fecha && a.tokens.join(" ") === b.tokens.join(" ");
export const tiene = (memoria: MemoriaAlias, alias: AliasAprendido) => memoria.alias.some((otro) => mismoAlias(otro, alias));

/**
 * Memoria de un reporte: queda ligada al contexto de su solicitud y recuerda la última copia
 * sincronizada (`base`) para no pisar lo que otra pestaña haya guardado o borrado después.
 */
export async function abrirSesion(contexto: ContextoMemoria | null): Promise<SesionMemoria> {
  const clave = claveContexto(contexto);
  const oyentes = new Set<() => void>();
  let vista: VistaMemoria = { contexto, memoria: MEMORIA_VACIA, aviso: null, aprendidos: [], guardada: MEMORIA_VACIA, ocupada: false, confirmando: false, reintentable: false };
  /** `null`: lo guardado está dañado. Si no se pudo leer, se supone vacío y cualquier otra cosa será un conflicto. */
  let base: MemoriaAlias | null = MEMORIA_VACIA;

  const cambiar = (cambio: Partial<VistaMemoria>) => {
    vista = { ...vista, ...cambio };
    for (const avisar of oyentes) avisar();
  };
  const sincronizar = (memoria: MemoriaAlias) => {
    base = memoria;
    cambiar({ memoria, guardada: memoria, aviso: null, reintentable: false });
  };
  /** Las operaciones de un contexto van en fila, también entre pestañas. Sin contexto no hay nada que guardar. */
  const enTurno = async (operar: () => void) => {
    if (clave) await conExclusion(clave, operar);
  };
  /**
   * Para operaciones que quitan o reemplazan alias. Mientras esperan su turno no se confirma nada: una
   * confirmación partiría de una memoria que está por cambiar y daría por conocido un alias que se va a borrar.
   */
  let pendientes = 0;
  /** La confirmación que se está calculando. Termina cuando su guardado ya está en la fila. */
  let enCurso: Promise<void> | null = null;
  const enExclusiva = async (operar: () => void) => {
    if (!clave) return;
    pendientes++;
    cambiar({ ocupada: true });
    try {
      // Si no la esperara, la confirmación repondría la memoria de la que partió, con lo que aquí se borre.
      if (enCurso) await enCurso;
      await enTurno(operar);
    } finally {
      pendientes--;
      cambiar({ ocupada: pendientes > 0 });
    }
  };

  function leer(alFallar: "lectura" | "recarga") {
    const guardada = leerContexto(contexto);
    if (guardada.ok) return sincronizar(guardada.valor);
    if (guardada.motivo === "datos") {
      base = null;
      return cambiar({ memoria: MEMORIA_VACIA, guardada: MEMORIA_VACIA, aviso: "danada", reintentable: false });
    }
    // Al abrir no hay nada que conservar; al recargar no se descarta nada sin haber leído lo actual.
    cambiar({ aviso: alFallar });
  }

  function avisar(resultado: Extract<ResultadoLocal<void>, { ok: false }>, operacion: "guardado" | "borrado") {
    // Un borrado fallido no impide reintentar un guardado que ya estaba pendiente.
    if (resultado.motivo === "almacenamiento") return cambiar({ aviso: operacion, reintentable: operacion === "guardado" || vista.reintentable });
    // Se vuelve a leer: para saber qué sigue guardado y porque "datos" no dice cuál de las dos memorias falla.
    const actual = leerContexto(contexto);
    const guardada = actual.ok ? actual.valor : MEMORIA_VACIA;
    if (resultado.motivo === "conflicto") return cambiar({ aviso: "conflicto", guardada, reintentable: false });
    if (actual.ok || actual.motivo !== "datos") return cambiar({ aviso: "invalida", reintentable: false });
    base = null;
    cambiar({ aviso: "danada", guardada, reintentable: false });
  }

  /** Si lo guardado estaba dañado y ya no lo está, solo se escribe sobre una memoria vacía. */
  const escribir = (memoria: MemoriaAlias) => guardarContexto(contexto, memoria, base ?? MEMORIA_VACIA);

  function guardar() {
    const { memoria } = vista;
    if (memoria === base) return;
    const resultado = escribir(memoria);
    if (resultado.ok) sincronizar(memoria);
    else avisar(resultado, "guardado");
  }

  await enTurno(() => leer("lectura"));

  return {
    vista: () => vista,
    suscribir: (avisar) => {
      oyentes.add(avisar);
      return () => void oyentes.delete(avisar);
    },
    async confirmar(result, itemId, decisiones, fecha, autorizaciones = []) {
      if (vista.ocupada || validarRevision(result, itemId, decisiones)) return null;
      pendientes++;
      cambiar({ ocupada: true, confirmando: true });
      let terminar = () => {};
      enCurso = new Promise((resolver) => { terminar = resolver; });
      try {
        const salida = await aplicarRevisionConMemoria(result, itemId, decisiones, vista.memoria, fecha, { autorizaciones, contexto: marcaDe(contexto) });
        if (!salida.aprendidos.length) return { ...salida, guardado: Promise.resolve() };
        const repetidos = (alias: AliasAprendido) => salida.aprendidos.some((otro) => mismoAlias(otro, alias));
        // La memoria del reporte cambia antes de guardar: el guardado y otra confirmación inmediata parten de ella.
        cambiar({ memoria: salida.memoria, aprendidos: [...vista.aprendidos.filter((alias) => !repetidos(alias)), ...salida.aprendidos] });
        return { ...salida, guardado: enTurno(guardar) };
      } finally {
        pendientes--;
        enCurso = null;
        cambiar({ confirmando: false, ocupada: pendientes > 0 });
        terminar();
      }
    },
    reintentar: () =>
      enTurno(() => {
        // Se decide al llegar el turno: otro reintento pudo guardar ya, o aparecer un conflicto.
        if (vista.reintentable) guardar();
      }),
    olvidar: (alias) =>
      enExclusiva(() => {
        // Se busca por contenido: el índice que se vio en pantalla puede ser ya de otro alias.
        const nueva = olvidarAlias(vista.memoria, vista.memoria.alias.findIndex((otro) => mismoAlias(otro, alias)));
        if (nueva === vista.memoria) return;
        const resultado = escribir(nueva);
        if (resultado.ok) sincronizar(nueva);
        else avisar(resultado, "borrado");
      }),
    olvidarTodo: () =>
      enExclusiva(() => {
        const resultado = borrarContexto(contexto, base);
        if (resultado.ok) sincronizar(MEMORIA_VACIA);
        else avisar(resultado, "borrado");
      }),
    restablecer: () =>
      enExclusiva(() => {
        // Otra llamada ya la restableció.
        if (base !== null) return;
        const resultado = borrarContexto(contexto, null);
        if (resultado.ok) sincronizar(MEMORIA_VACIA);
        else avisar(resultado, "borrado");
      }),
    recargar: () => enExclusiva(() => leer("recarga")),
  };
}
