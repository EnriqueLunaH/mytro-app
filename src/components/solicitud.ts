import type { ContextoMemoria } from "@/lib/contexto-memoria";
import type { EvalReport } from "@/lib/evaluate";
import type { Idioma } from "@/lib/idioma";
import type { MemoriaAlias } from "@/lib/memoria";
import type { DecisionHumana, RevisionConMemoria } from "@/lib/revision";
import type { ReconciliationResult, TraceEvent } from "@/lib/types";
import { estadoDelAprendizaje, type SesionMemoria } from "./sesion-memoria";

/** Lo que se capturó al enviar. No cambia aunque después cambie el formulario. */
export interface Solicitud {
  id: number;
  origen: "demo" | "carga";
  contexto: ContextoMemoria | null;
  /** Archivos y campos de una carga, para volver a conciliarla con otro RFC. */
  formulario?: FormData;
}

/** Qué cambió la última confirmación del reporte: lo que decidió la persona y lo que resolvió Mytro después. */
export interface Confirmacion extends Pick<RevisionConMemoria, "automaticasExtra" | "atribuciones" | "pasada" | "noAprendidos"> {
  decididos: number;
  sinFactura: number;
}

export type Respuesta =
  | { kind: "error"; message: string; trace?: TraceEvent[] }
  | { kind: "done"; result: ReconciliationResult; evalReport?: EvalReport; sesion: SesionMemoria; confirmacion?: Confirmacion };

export type Estado = { kind: "idle" } | ({ solicitud: Solicitud } & ({ kind: "loading" } | Respuesta));

/** Aplica una respuesta solo si es la de la solicitud en curso; si no, devuelve el mismo estado. */
export function recibir(estado: Estado, id: number, respuesta: Respuesta): Estado {
  return estado.kind === "loading" && estado.solicitud.id === id ? { ...respuesta, solicitud: estado.solicitud } : estado;
}

/** Cambia el reporte visible tras una revisión. La evaluación medía el resultado anterior y se quita. */
export function revisar(estado: Estado, id: number, result: ReconciliationResult, confirmacion?: Confirmacion): Estado {
  return estado.kind === "done" && estado.solicitud.id === id ? { ...estado, result, confirmacion, evalReport: undefined } : estado;
}

/**
 * Confirma un grupo del reporte `id` y publica el resultado con su aviso en un solo cambio. Un envío repetido,
 * obsoleto o con la memoria ocupada no cambia nada. Si al terminar ya se muestra otro reporte, no lo toca: lo
 * aprendido queda en el contexto de origen.
 */
export async function confirmarGrupo(
  { leer, publicar }: { leer: () => Estado; publicar: (estado: Estado) => void },
  id: number,
  itemId: string,
  decisiones: DecisionHumana[],
  fecha: string,
  autorizaciones: string[] = [],
): Promise<void> {
  const estado = leer();
  if (estado.kind !== "done" || estado.solicitud.id !== id) return;
  const salida = await estado.sesion.confirmar(estado.result, itemId, decisiones, fecha, autorizaciones);
  if (!salida) return;
  const { result, automaticasExtra, atribuciones, pasada, noAprendidos } = salida;
  const sinFactura = decisiones.filter((d) => !d.eventIds.length).length;
  const actual = leer();
  const nuevo = revisar(actual, id, result, { decididos: decisiones.length, sinFactura, automaticasExtra, atribuciones, pasada, noAprendidos });
  if (nuevo !== actual) publicar(nuevo);
}

/** Lo que se perdería sin aviso al reemplazar el reporte visible, como clave de la pregunta. `null` si no hay nada. */
export function preguntaDeReemplazo(estado: Estado): "replace.confirming" | "replace.unsaved" | null {
  if (estado.kind !== "done") return null;
  const vista = estado.sesion.vista();
  if (vista.confirmando) return "replace.confirming";
  const { pendientes, noGuardados } = estadoDelAprendizaje(vista);
  return pendientes + noGuardados > 0 ? "replace.unsaved" : null;
}

/** ¿El reporte visible tiene decisiones humanas que se perderían al reemplazarlo? */
export function hayDecisiones(estado: Estado): boolean {
  return estado.kind === "done" && estado.result.trace.some((t) => t.agent === "Revisión humana");
}

interface Envio {
  idioma: Idioma;
  contexto: ContextoMemoria | null;
  memoria: MemoriaAlias;
}

/** Contexto y memoria viajan juntos o no viaja ninguno. */
const memoriaAplicable = ({ contexto, memoria }: Envio) => (contexto && memoria.alias.length ? { contextoMemoria: contexto, memoria } : {});

export function cuerpoDemo({ banco, ejemplo, ...envio }: Envio & { banco: "csv" | "text"; ejemplo: string }): string {
  return JSON.stringify({ banco, idioma: envio.idioma, ejemplo, ...memoriaAplicable(envio) });
}

export function cuerpoCarga(formulario: FormData, envio: Envio): FormData {
  const body = new FormData();
  formulario.forEach((valor, campo) => body.append(campo, valor));
  body.set("idioma", envio.idioma);
  for (const [campo, valor] of Object.entries(memoriaAplicable(envio))) body.set(campo, JSON.stringify(valor));
  return body;
}
