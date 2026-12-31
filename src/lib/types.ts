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
  /** Folios de las facturas que paga un complemento. Ausente si no se conocen todas. */
  foliosPagados?: { serie?: string; folio?: string }[];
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

/**
 * Búsqueda de sumas de un movimiento en una contraparte con demasiadas facturas para enumerarlas todas.
 * Las sumas de esa contraparte en `opcionesPorTxn` son ejemplos: también vale cualquier otra suma de 2 a 4
 * de estos eventos que cuadre. No autoriza pares ni amplía las opciones de otra contraparte o movimiento.
 */
export interface BusquedaTruncada {
  txnId: string;
  /** RFC de la contraparte; con un RFC genérico, `RFC|NOMBRE` (ver claveContraparte). */
  contraparte: string;
  /** Todos los eventos que participan en al menos una suma válida, estén o no en los ejemplos. */
  eventIds: string[];
}

/**
 * Sumas de un movimiento que no se ofrecen porque una factura individual tiene mejor evidencia (por ejemplo,
 * la descripción cita su folio). No autorizan nada mientras quede libre alguna de `preferidas`; cuando todas
 * se asignan a otros movimientos, pasan a las opciones.
 */
export interface SumasDesplazadas {
  txnId: string;
  contraparte: string;
  preferidas: string[];
  /** La descripción cita el folio de alguna de las preferidas. */
  porFolio: boolean;
  opciones: string[][];
  /** Solo si la búsqueda quedó truncada: los eventos elegibles, como en BusquedaTruncada. */
  eventIds?: string[];
}

/** Propuesta de la IA que no se aplicó y sigue siendo una opción válida del movimiento. */
export interface SugerenciaIa {
  txnId: string;
  eventId: string;
  confianza: number;
  razon: string;
  /** Tenía confianza suficiente, pero los datos la contradicen o no la distinguen de las demás opciones. */
  sinEvidencia?: true;
}

export interface ReviewItem {
  id: string;
  motivo: string;
  txnIds: string[];
  /** Unión sin repeticiones de los eventos de todas las alternativas, incluidas las sumas no enumeradas. */
  eventIds: string[];
  /**
   * Combinaciones de facturas permitidas para cada movimiento; un par es una lista de un solo evento. Es la
   * lista completa salvo en las contrapartes de `busquedasTruncadas`. Falta en los grupos históricos.
   */
  opcionesPorTxn?: Record<string, string[][]>;
  /** Una entrada por movimiento y contraparte cuya lista es solo una muestra. Ausente si no hay ninguna. */
  busquedasTruncadas?: BusquedaTruncada[];
  desplazadas?: SumasDesplazadas[];
  sugerencias?: SugerenciaIa[];
  /** Texto de `sugerencias`. */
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
  /** Movimientos que ya decidió una persona, también los que dejó sin factura. Ninguna regla los vuelve a asignar. */
  txnIdsRevisados?: string[];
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
