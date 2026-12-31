// Tipos compartidos por todos los agentes del pipeline.

import type { MotivoRechazo } from "./evidencia";

/** Dirección del dinero desde el punto de vista del contribuyente. */
export type Direccion = "ingreso" | "egreso";

export interface DoctoRelacionado {
  uuid: string;
  impPagado: number;
  /** MonedaDR. Ausente si el XML no la trae. */
  moneda?: string;
  /** NumParcialidad, ImpSaldoAnt e ImpSaldoInsoluto. Ausentes si el XML no los trae; NaN si no son un número. */
  parcialidad?: number;
  saldoAnterior?: number;
  saldoInsoluto?: number;
}

export interface PagoComplemento {
  fechaPago: string; // YYYY-MM-DD
  monto: number;
  formaPago?: string;
  /** MonedaP. La moneda del comprobante de un complemento es siempre XXX. Ausente si el XML no la trae. */
  moneda?: string;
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
  /** El XML no declara la moneda: `moneda` es el valor predeterminado. */
  monedaSupuesta?: true;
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

// ---------------------------------------------------------------------------
// Resolutor de empates: qué motor intervino y qué pasó en cada grupo
// ---------------------------------------------------------------------------

export type MotorResolutor = "clasico" | "strands";

/** Por qué un resolutor no pudo terminar un grupo. */
export type MotivoFallo = "plazo" | "cancelacion" | "limite-llamadas" | "limite-herramientas" | "proveedor" | "esquema" | "interno";

/** Por qué no se ejecutó el motor solicitado. */
export type RazonSinMotor =
  | "ia-omitida"
  | "ia-desactivada"
  | "sin-proveedor"
  | "cuota"
  | "proveedor-incompatible"
  | "destino-no-explicito"
  | "destino-invalido"
  | "inicializacion"
  | "sin-empates";

/** Lo que eligió el servidor antes de saber si hay empates. `disponible` es null si no se puede ejecutar. */
export interface SeleccionMotor {
  solicitado: MotorResolutor;
  disponible: MotorResolutor | null;
  razon?: RazonSinMotor;
}

/**
 * `parcial`: se conoce una parte. `desconocido`: hubo consultas y ninguna informó su consumo. Cero tokens informados
 * es `completo`.
 */
export type EstadoConsumo = "sin-llamadas" | "completo" | "parcial" | "desconocido";

/** Contrastes que además consultaron la factura que liquida un complemento. Ya están incluidos en los de `herramientas`. */
export interface ConsultasFactura {
  consultas: number;
  /** De las anteriores, las que encontraron evidencia distintiva. */
  conEvidencia: number;
}

/** Lo que un resolutor observó en un grupo. Un campo ausente es un dato que ese resolutor no conoce. */
export interface EstadisticasResolutor {
  llamadas?: number;
  /** Consultas por nombre de herramienta. */
  herramientas?: Record<string, number>;
  consultasRechazadas?: number;
  /** Ausente si no se hizo ninguna. */
  facturaRelacionada?: ConsultasFactura;
  propuestas: { emitidas: number; sinPar?: number; sinContraste?: number; confianzaInvalida?: number; entregadas: number };
  duracionMs?: number;
  /** `null` si ninguna llamada informó su consumo. */
  tokens: { entrada: number; salida: number } | null;
  /** Si no es 0, `tokens` es solo una parte. */
  llamadasSinConsumo?: number;
  /** Modelo que contestó. */
  modelo?: string;
  /** Contestó el modelo de respaldo porque el principal falló. */
  respaldo?: true;
}

/**
 * `no-elegible`: solo lo puede decidir una persona. `sin-ia`: era investigable, pero no había resolutor. `completada`:
 * propuso algo, aunque nada se aceptara. `abstencion`: respondió sin proponer. Los demás son fallos.
 */
export type EstadoInvestigacion = "no-elegible" | "sin-ia" | "completada" | "abstencion" | MotivoFallo;

/** Lo que pasó con un empate. Solo contadores e identificadores internos: esto llega al navegador. */
export interface InvestigacionGrupo {
  /** "E1", "E2"… en el orden de los empates de entrada. */
  grupo: string;
  txnIds: string[];
  estado: EstadoInvestigacion;
  /** Ausente si no se consultó al resolutor. `emitidas = suma de descartadas + entregadas`; `entregadas = aceptadas + suma de rechazadas`. */
  propuestas?: {
    /** Ausentes si el resolutor no informa lo que filtró. */
    emitidas?: number;
    descartadas?: { sinPar: number; sinContraste: number; confianzaInvalida: number };
    /** Llegaron al verificador del motor. */
    entregadas: number;
    aceptadas: number;
    rechazadas: Partial<Record<MotivoRechazo, number>>;
  };
  duracionMs?: number;
  llamadas?: number;
  herramientas?: Record<string, number>;
  consultasRechazadas?: number;
  /** `aceptadas`: las que se aceptaron solo por esa evidencia. También cuentan en `propuestas.aceptadas`. */
  facturaRelacionada?: ConsultasFactura & { aceptadas: number };
  tokens?: { entrada: number; salida: number };
  consumo?: EstadoConsumo;
  modelo?: string;
  respaldo?: true;
}

/** Resultado de la etapa de desempate de un reporte. */
export interface TrazaResolutor {
  /** Ausente si quien ejecutó el pipeline no indicó qué motor usaba. `efectivo` es null si no se ejecutó ninguno. */
  motor?: SeleccionMotor & { efectivo: MotorResolutor | null };
  modelo?: string;
  /** `investigados`: los que llegaron a consultarse. */
  empates: { investigables: number; investigados: number; soloPersona: number };
  abstenciones: number;
  fallos: number;
  propuestas: { emitidas?: number; descartadas: number; entregadas: number; aceptadas: number; rechazadas: number };
  /** Ausentes si algún grupo no las informa. */
  llamadas?: number;
  herramientas?: Record<string, number>;
  /** Suma de los empates. Ausente si ninguno consultó una factura relacionada. */
  facturaRelacionada?: ConsultasFactura & { aceptadas: number };
  /** Qué tan completo es `llm`. Los tokens de `grupos` son su desglose: no se suman a él. */
  consumo?: EstadoConsumo;
  grupos: InvestigacionGrupo[];
}

export interface TraceEvent {
  agent: AgentName;
  step: string;
  detail: string;
  ms: number;
  status: "ok" | "aviso" | "error" | "omitido";
  /** `fallback`: respondió el modelo de respaldo porque el principal falló. */
  llm?: { model: string; inputTokens: number; outputTokens: number; fallback?: boolean };
  /** `llm` no es el total: hubo una llamada cuyo consumo se desconoce. */
  consumoParcial?: true;
  /** Solo en la etapa de desempate. Las trazas anteriores no lo traen. */
  resolutor?: TrazaResolutor;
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
