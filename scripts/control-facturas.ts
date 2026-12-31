// Segundo control determinista: la misma evidencia que puede pedir el agente, sin ningún modelo.
//
// Además de lo que respalda `contrastarPar`, propone los pares con evidencia distintiva en la factura que liquida un
// complemento. Consulta todos los pares, sin presupuesto. Sus propuestas pasan por el verificador normal de `reconcile`.
// Lo que acierten el agente y este control se debe a la evidencia, no al modelo.
//
// Como `control-determinista.ts`, es un diagnóstico: no es un modo de la comparativa ni lo usa la aplicación.

import { contrastarPar } from "../src/lib/evidencia";
import { crearContrasteFacturas } from "../src/lib/facturas-relacionadas";
import { runPipeline } from "../src/lib/pipeline";
import type { Resolver } from "../src/lib/reconcile";
import type { ReconciliationResult } from "../src/lib/types";
import { memoriaNueva, type Entrada } from "./casos-comparativa";

export const CONTROL_FACTURAS = "control-con-factura";

export const resolutorConFacturas: Resolver = async (grupo, facturas) => {
  const contrastar = facturas && crearContrasteFacturas(facturas, grupo);
  return grupo.pairs.flatMap(({ txnId, eventId }) => {
    const base = { txnId, eventId, confidence: 1 };
    if (contrastarPar(grupo, txnId, eventId)?.respaldado) return [{ ...base, razon: "respaldado por el verificador" }];
    if (contrastar?.(txnId, eventId).estado === "evidencia-distintiva") return [{ ...base, razon: "respaldado por la factura relacionada", facturaConsultada: true as const }];
    return [];
  });
};

/** Solo recibe la entrada, sin la respuesta correcta. */
export const conciliarConFacturas = ({ cfdiFiles, csv, rfc }: Entrada): Promise<ReconciliationResult> =>
  runPipeline([...cfdiFiles], { name: "estado-de-cuenta.csv", content: csv, kind: "csv" }, { rfc, memoria: memoriaNueva(), resolver: resolutorConFacturas });
