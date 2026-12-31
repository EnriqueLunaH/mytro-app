// Control determinista: cuánto resuelve el verificador por sí solo, sin ningún modelo.
//
// Recorre los pares de cada empate y propone, con confianza 1, solo los que `contrastarPar` respalda. Sus propuestas
// pasan por el verificador normal de `reconcile`. Lo que un híbrido acierte y este control también no se puede atribuir
// al agente.
//
// Es un diagnóstico: no es un modo de la comparativa, no lo usa la aplicación y sus registros van aparte. Se asocian a
// los de la comparativa por `huella`.

import { evaluate, type EvalReportActual } from "../src/lib/evaluate";
import { contrastarPar } from "../src/lib/evidencia";
import { runPipeline } from "../src/lib/pipeline";
import type { Resolver } from "../src/lib/reconcile";
import type { ReconciliationResult } from "../src/lib/types";
import { memoriaNueva, planificarCasos, type Caso, type Entrada } from "./casos-comparativa";

export const CONTROL = "control-determinista";

export interface RegistroControl {
  control: typeof CONTROL;
  caso: string;
  huella: string;
  reporte: EvalReportActual;
}

export const resolutorDeterminista: Resolver = async (grupo) =>
  grupo.pairs
    .filter(({ txnId, eventId }) => contrastarPar(grupo, txnId, eventId)?.respaldado === true)
    .map(({ txnId, eventId }) => ({ txnId, eventId, confidence: 1, razon: "respaldado por el verificador" }));

/** Solo recibe la entrada, como los modos. */
export const conciliarConControl = ({ cfdiFiles, csv, rfc }: Entrada): Promise<ReconciliationResult> =>
  runPipeline([...cfdiFiles], { name: "estado-de-cuenta.csv", content: csv, kind: "csv" }, { rfc, memoria: memoriaNueva(), resolver: resolutorDeterminista });

export async function medirControl({ id, huella, entrada, oraculo }: Caso): Promise<RegistroControl> {
  return { control: CONTROL, caso: id, huella, reporte: evaluate(await conciliarConControl(entrada), oraculo.ds, oraculo.etiquetas) };
}

/** Un registro por caso, en su orden. Sin red, claves ni escritura. */
export async function medirControlDeterminista(casos: Caso[] = planificarCasos()): Promise<RegistroControl[]> {
  const registros: RegistroControl[] = [];
  for (const caso of casos) registros.push(await medirControl(caso));
  return registros;
}
