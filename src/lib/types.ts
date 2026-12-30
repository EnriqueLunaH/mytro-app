// Tipos compartidos por todos los agentes del pipeline.

/** Dirección del dinero desde el punto de vista del contribuyente. */
export type Direccion = "ingreso" | "egreso";

export interface DoctoRelacionado {
  uuid: string;
  impPagado: number;
}

export interface PagoComplemento {
  fechaPago: string; // YYYY-MM-DD
  monto: number;
  formaPago?: string;
  documentos: DoctoRelacionado[];
}

/** CFDI 4.0 ya leído del XML (solo los campos que usa la conciliación). */
export interface Cfdi {
  uuid: string;
  fileName: string;
  version: string;
  serie?: string;
  folio?: string;
  fecha: string; // YYYY-MM-DD
  /** I = ingreso, E = egreso (nota de crédito), P = pago, N = nómina, T = traslado */
  tipo: "I" | "E" | "P" | "N" | "T";
  metodoPago?: "PUE" | "PPD";
  /** Catálogo c_FormaPago del SAT: 01 efectivo, 03 transferencia, 04 tarjeta de crédito, 99 por definir… */
  formaPago?: string;
  moneda: string;
  subtotal: number;
  total: number;
  emisor: { rfc: string; nombre: string };
  receptor: { rfc: string; nombre: string; usoCfdi?: string };
  conceptos: string[];
  pagos: PagoComplemento[];
}

/** Movimiento del estado de cuenta. `monto` siempre es positivo. */
export interface BankTxn {
  id: string;
  fecha: string; // YYYY-MM-DD
  descripcion: string;
  tipo: "cargo" | "abono";
  monto: number;
  saldo?: number;
}

/** Lo que el conciliador espera ver en el banco: un pago PUE o un pago de un complemento. */
export interface PaymentEvent {
  id: string;
  kind: "PUE" | "PAGO" | "PPD";
  direccion: Direccion;
  monto: number;
  fecha: string;
  contraparteRfc: string;
  contraparteNombre: string;
  /** RFC del propio contribuyente: si el banco lo escribe, no contradice a la contraparte. */
  contribuyenteRfc?: string;
  /** CFDI que este pago liquida (para PAGO pueden ser varios). */
  cfdiUuids: string[];
  /** CFDI que origina el evento (la factura PUE o el complemento de pago). */
  sourceUuid: string;
  folio?: string;
  /** Serie del CFDI: el banco puede escribir "A100" para la serie A, folio 100. */
  serie?: string;
  /** Descripción de lo facturado (ayuda a desempatar). */
  concepto: string;
}

export type MatchMethod = "exacto" | "suma" | "llm" | "humano";

export interface Match {
  txnId: string;
  eventIds: string[];
  method: MatchMethod;
  /** 0..1 */
  confidence: number;
  diferencia: number;
  razones: string[];
}

export interface ReviewItem {
  id: string;
  motivo: string;
  txnIds: string[];
  eventIds: string[];
  /** Combinaciones de facturas permitidas para cada movimiento; un par es una lista de un solo evento. */
  opcionesPorTxn?: Record<string, string[][]>;
  sugerencia?: string;
}

export type FindingCode =
  | "GASTO_SIN_CFDI"
  | "INGRESO_SIN_CFDI"
  | "CFDI_SIN_PAGO"
  | "PPD_SIN_COMPLEMENTO"
  | "PUE_PAGADO_OTRO_MES"
  | "EFECTIVO_MAYOR_2000"
  | "USO_SIN_EFECTOS_FISCALES"
  | "DIFERENCIA_MONTO"
  | "CFDI_AJENO";

export type Severidad = "alta" | "media" | "baja";

export interface Finding {
  code: FindingCode;
  severidad: Severidad;
  titulo: string;
  detalle: string;
  cfdiUuid?: string;
  txnId?: string;
  monto?: number;
}

export type AgentName =
  | "Orquestador"
  | "Parser CFDI"
  | "Extractor bancario"
  | "Conciliador"
  | "Resolutor IA"
  | "Clasificador IA"
  | "Revisión humana"
  | "Auditor";

export interface TraceEvent {
  agent: AgentName;
  step: string;
  detail: string;
  ms: number;
  status: "ok" | "aviso" | "error" | "omitido";
  /** `fallback`: respondió el modelo de respaldo porque el principal falló. */
  llm?: { model: string; inputTokens: number; outputTokens: number; fallback?: boolean };
}

export interface ReconciliationResult {
  rfcContribuyente: string;
  periodo: string;
  cfdis: Cfdi[];
  txns: BankTxn[];
  events: PaymentEvent[];
  matches: Match[];
  review: ReviewItem[];
  findings: Finding[];
  trace: TraceEvent[];
  resumen: {
    cfdis: number;
    movimientos: number;
    conciliados: number;
    porRevisar: number;
    hallazgos: number;
    montoConciliado: number;
    montoSinSoporte: number;
    llmDisponible: boolean;
  };
}
