// Baseline "solo LLM" para la ablación: lo que haría un wrapper genérico.
// Claude recibe los XML crudos y los movimientos ya leídos (con sus ids) y devuelve
// conciliaciones y hallazgos en JSON con esquema, sin reglas, sin umbrales y sin verificar
// nada. Recibe el mismo catálogo de hallazgos que el Auditor, así que la comparación es justa.
// Solo se usa en `npm run eval`; la app nunca concilia así.

import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import { z } from "zod";
import { noDeadline, type Deadline } from "./deadline";
import { addUsage, callOptions, checkRefusal, FALLBACK, getClient, guarded, LlmError, MODEL, type Usage } from "./llm";
import type { Prediction } from "./evaluate";
import type { BankTxn, FindingCode } from "./types";

const CODES = [
  "GASTO_SIN_CFDI",
  "INGRESO_SIN_CFDI",
  "CFDI_SIN_PAGO",
  "PPD_SIN_COMPLEMENTO",
  "PUE_PAGADO_OTRO_MES",
  "EFECTIVO_MAYOR_2000",
  "USO_SIN_EFECTOS_FISCALES",
  "DIFERENCIA_MONTO",
  "CFDI_AJENO",
] as const satisfies readonly FindingCode[];

const OutputSchema = z.object({
  conciliaciones: z.array(
    z.object({
      txnId: z.string(),
      cfdiUuids: z.array(z.string()).describe("UUID de la(s) factura(s) o del complemento de pago que liquida el movimiento"),
    }),
  ),
  hallazgos: z.array(
    z.object({
      code: z.enum(CODES),
      cfdiUuid: z.string().nullable(),
      txnId: z.string().nullable(),
    }),
  ),
});

const SYSTEM = `Eres un contador mexicano. Concilia los CFDI del contribuyente contra los movimientos de su estado de cuenta y audita el mes.

Conciliación: relaciona cada movimiento bancario con el o los CFDI que liquida.
- Un movimiento puede pagar varias facturas.
- Si una factura PPD se pagó con un complemento de pago (CFDI tipo P), relaciona el movimiento con el UUID del complemento, no con el de la factura.
- Las facturas pagadas en efectivo (FormaPago 01) no aparecen en el banco.
- Las comisiones, intereses, retiros de efectivo, pagos de tarjeta propia y traspasos propios no llevan CFDI.

Hallazgos (usa exactamente estos códigos):
- GASTO_SIN_CFDI (txnId): cargo que no corresponde a ningún CFDI y que sí debería tenerlo.
- INGRESO_SIN_CFDI (txnId): abono que no corresponde a ningún CFDI emitido.
- CFDI_SIN_PAGO (cfdiUuid): factura PUE que no aparece pagada en el estado de cuenta.
- PPD_SIN_COMPLEMENTO (cfdiUuid): factura PPD pagada en el banco sin complemento de pago.
- PUE_PAGADO_OTRO_MES (cfdiUuid): factura PUE pagada en un mes distinto al de su emisión.
- EFECTIVO_MAYOR_2000 (cfdiUuid): gasto mayor a $2,000 pagado en efectivo.
- USO_SIN_EFECTOS_FISCALES (cfdiUuid): factura de gasto con UsoCFDI S01.
- DIFERENCIA_MONTO (txnId): movimiento conciliado cuyo monto difiere del total facturado.
- CFDI_AJENO (cfdiUuid): factura de gasto emitida a un RFC distinto al del contribuyente.
Usa solo los ids y UUID que aparecen en los datos.`;

export interface BaselineOutput {
  prediction: Prediction;
  llm?: Usage;
}

export async function reconcileWithLlmOnly(args: { rfc: string; cfdiFiles: { name: string; content: string }[]; txns: BankTxn[]; deadline?: Deadline }): Promise<BaselineOutput> {
  const deadline = args.deadline ?? noDeadline();
  const cfdis = args.cfdiFiles.map((f) => `<cfdi archivo="${f.name}">\n${f.content}\n</cfdi>`).join("\n");
  const movimientos = args.txns.map((t) => ({ txnId: t.id, fecha: t.fecha, descripcion: t.descripcion, tipo: t.tipo, monto: t.monto }));
  const user = `RFC del contribuyente: ${args.rfc}\n\n<cfdis>\n${cfdis}\n</cfdis>\n\n<movimientos>\n${JSON.stringify(movimientos, null, 2)}\n</movimientos>`;

  const res = await guarded(() =>
    getClient().beta.messages.parse(
      {
        model: MODEL,
        max_tokens: 20000,
        system: SYSTEM,
        output_config: { effort: "medium", format: betaZodOutputFormat(OutputSchema) },
        messages: [{ role: "user", content: user }],
        ...FALLBACK,
      },
      callOptions(deadline),
    ),
  );
  checkRefusal(res);
  if (!res.parsed_output) throw new LlmError("la salida del modelo no cumplió el esquema");
  return {
    prediction: { matches: res.parsed_output.conciliaciones, findings: res.parsed_output.hallazgos, enRevision: 0 },
    llm: addUsage(undefined, res.usage),
  };
}
