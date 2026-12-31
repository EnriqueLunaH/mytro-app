// Agente 3 — Conciliador. Reglas deterministas primero; los empates reales se delegan
// a un "resolutor" (Claude) o a la cola de revisión humana. Nunca se adivina.

import { esTraspasoPropio } from "./audit";
import { citaFolio, confianzaValida, contradiccionesDe, contrastarPar, verificarDecisiones, type Contradiccion, type MotivoRechazo } from "./evidencia";
import { contextoDeGrupo, crearContrasteFacturas, type ContextoFacturas, type SenalFactura } from "./facturas-relacionadas";
import { rfcPorAlias, RUIDO_BANCARIO, type MemoriaAlias } from "./memoria";
import { nameScore, palabras, PALABRAS_GENERICAS, PALABRAS_SERVICIO, palabrasNombre, STOPWORDS } from "./texto";
import { estadoConsumo, falloDe } from "./traza-resolutor";
import type { BankTxn, BusquedaTruncada, Cfdi, EstadisticasResolutor, InvestigacionGrupo, Match, MotivoFallo, PaymentEvent, ReviewItem, SugerenciaIa, SumasDesplazadas } from "./types";

export { RESOLVER_MIN_CONFIDENCE } from "./evidencia";
export { nameScore } from "./texto";

// ---------------------------------------------------------------------------
// Eventos de pago esperados a partir de los CFDI
// ---------------------------------------------------------------------------

export function buildPaymentEvents(cfdis: Cfdi[], rfc: string): PaymentEvent[] {
  const coveredByComplemento = new Set<string>();
  for (const c of cfdis) if (c.tipo === "P") for (const p of c.pagos) for (const d of p.documentos) coveredByComplemento.add(d.uuid);

  const porUuid = new Map(cfdis.map((c) => [c.uuid, c]));
  const events: PaymentEvent[] = [];
  for (const c of cfdis) {
    const esIngreso = c.emisor.rfc === rfc;
    const contraparte = esIngreso ? c.receptor : c.emisor;
    const base = {
      direccion: esIngreso ? ("ingreso" as const) : ("egreso" as const),
      contraparteRfc: contraparte.rfc,
      contraparteNombre: contraparte.nombre,
      contribuyenteRfc: rfc,
      serie: c.serie,
      sourceUuid: c.uuid,
    };
    if (c.tipo === "I") {
      if (c.formaPago === "01") continue; // pagado en efectivo: no se espera en el banco
      if (c.metodoPago === "PPD" && coveredByComplemento.has(c.uuid)) continue; // lo cubre el complemento
      events.push({
        ...base,
        id: `ev-${c.uuid.slice(0, 8)}`,
        kind: c.metodoPago === "PPD" ? "PPD" : "PUE",
        monto: c.total,
        fecha: c.fecha,
        cfdiUuids: [c.uuid],
        folio: c.folio,
        concepto: c.conceptos.join("; "),
      });
    } else if (c.tipo === "P") {
      c.pagos.forEach((p, i) => {
        const pagadas = p.documentos.flatMap((d) => porUuid.get(d.uuid) ?? []);
        events.push({
          ...base,
          id: `ev-${c.uuid.slice(0, 8)}-${i + 1}`,
          kind: "PAGO",
          monto: p.monto,
          fecha: p.fechaPago,
          cfdiUuids: p.documentos.map((d) => d.uuid),
          folio: c.folio,
          ...(pagadas.length === p.documentos.length ? { foliosPagados: pagadas.map(({ serie, folio }) => ({ serie, folio })) } : {}),
          concepto: `Complemento de pago de ${p.documentos.length} factura(s)`,
        });
      });
    }
  }
  return events;
}

/** Alguien con quien el contribuyente tiene CFDI, se espere o no su pago en el banco. */
export interface Contraparte {
  rfc: string;
  nombre: string;
}

/**
 * Contrapartes de todos los CFDI del contribuyente, también los que no generan un pago esperado (efectivo).
 * Solo sirve para saber a quién nombra el banco: no agrega facturas que conciliar.
 */
export function buildContrapartes(cfdis: Cfdi[], rfc: string): Contraparte[] {
  const vistas = new Map<string, Contraparte>();
  for (const { emisor, receptor } of cfdis) {
    if ((emisor.rfc === rfc) === (receptor.rfc === rfc)) continue; // de terceros, o del contribuyente a sí mismo
    const { rfc: r, nombre } = emisor.rfc === rfc ? receptor : emisor;
    vistas.set(`${r}|${nombre}`, { rfc: r, nombre });
  }
  return [...vistas.values()];
}

// ---------------------------------------------------------------------------
// Puntaje de un par (evento, movimiento)
// ---------------------------------------------------------------------------

export function daysBetween(fromIso: string, toIso: string): number {
  return Math.round((Date.parse(toIso) - Date.parse(fromIso)) / 86_400_000);
}

export interface PairScore {
  eventId: string;
  txnId: string;
  score: number;
  diferencia: number;
  razones: string[];
  alias?: string;
}

export function scorePair(ev: PaymentEvent, t: BankTxn, memoria?: MemoriaAlias): PairScore | null {
  const dirOk = (ev.direccion === "ingreso" && t.tipo === "abono") || (ev.direccion === "egreso" && t.tipo === "cargo");
  if (!dirOk) return null;

  const diferencia = Math.round((t.monto - ev.monto) * 100) / 100;
  const absDiff = Math.abs(diferencia);
  let amount: number;
  if (absDiff <= 0.01) amount = 1;
  else if (absDiff <= Math.max(1, ev.monto * 0.015)) amount = 0.6;
  else return null;

  const d = daysBetween(ev.fecha, t.fecha);
  let date: number;
  if (ev.kind === "PAGO") date = Math.abs(d) <= 3 ? 1 : Math.abs(d) <= 10 ? 0.5 : 0.1;
  else if (d < -5) date = 0;
  else if (d < 0) date = 0.8;
  else if (d <= 7) date = 1;
  else if (d <= 30) date = 0.7;
  else if (d <= 60) date = 0.4;
  else date = 0.1;

  let name = nameScore(ev.contraparteNombre, ev.contraparteRfc, t.descripcion);
  let alias: string | undefined;
  if (memoria && name < 1) {
    const a = rfcPorAlias(memoria, t.descripcion);
    if (a && a.rfc === ev.contraparteRfc) {
      name = 1;
      alias = a.tokens.join(" ");
    }
  }
  const folioHit = citaFolio(ev, t) !== null;
  if (folioHit) name = Math.min(1, name + 0.5);

  const score = 0.5 * amount + 0.25 * date + 0.25 * name;
  const razones = [
    absDiff <= 0.01 ? "monto exacto" : `diferencia de $${absDiff.toFixed(2)}`,
    d === 0 ? "misma fecha" : `${Math.abs(d)} día(s) ${d >= 0 ? "después" : "antes"} de la ${ev.kind === "PAGO" ? "fecha de pago" : "factura"}`,
    alias !== undefined ? `contraparte reconocida por un alias aprendido (${alias})` : name >= 0.5 ? "contraparte reconocida en la descripción" : name > 0 ? "contraparte parcialmente reconocida" : "contraparte no aparece en la descripción",
  ];
  if (folioHit) razones.push(`folio ${ev.folio} en la descripción`);
  return { eventId: ev.id, txnId: t.id, score: Math.round(score * 1000) / 1000, diferencia, razones, ...(alias !== undefined ? { alias } : {}) };
}

// ---------------------------------------------------------------------------
// Resolución de empates (Claude o revisión humana)
// ---------------------------------------------------------------------------

export interface AmbiguousGroup {
  events: PaymentEvent[];
  txns: BankTxn[];
  pairs: PairScore[];
}

export interface ResolverDecision {
  txnId: string;
  eventId: string;
  confidence: number;
  razon: string;
  /**
   * El resolutor recibió evidencia distintiva de la factura que liquida este complemento antes de proponerlo. Lo pone el
   * código del resolutor, nunca el modelo, y no es una prueba: solo permite que el motor la vuelva a buscar.
   */
  facturaConsultada?: true;
}

/**
 * `facturas` es la copia mínima de los documentos de este grupo. Es privada: no se envía a un modelo ni a la traza.
 *
 * Una lista vacía significa que no propuso nada o que descartó todo. Si no puede terminar, lanza un error cuyo mensaje se
 * muestra a la persona y, si lo conoce, su `motivo` (ver LlmError).
 */
export type Resolver = (group: AmbiguousGroup, facturas?: ContextoFacturas) => Promise<ResolverDecision[]>;

// ---------------------------------------------------------------------------
// Alternativas de un movimiento: un par o una suma de facturas de un solo RFC
// ---------------------------------------------------------------------------

/**
 * Qué tan bien se identifica a la contraparte. NOMBRE y RFC pueden ganarle a otra alternativa;
 * ABREVIADA solo alcanza para aceptar una suma sin rivales, y PARCIAL (una palabra compartida), ni eso.
 */
const IDENTIDAD = { NINGUNA: 0, PARCIAL: 1, ABREVIADA: 2, NOMBRE: 3, RFC: 4 } as const;

export const MIN_FACTURAS_SUMA = 2;
export const MAX_FACTURAS_SUMA = 4;
export const MAX_CANDIDATAS_SUMA = 14;
/** Ejemplos que se guardan de una búsqueda truncada. */
const MAX_MUESTRA = 10;

/** RFC que comparten muchos clientes (público en general, extranjeros): no identifican a nadie. */
const RFC_GENERICOS = new Set(["", "XAXX010101000", "XEXX010101000"]);

/**
 * `otra`: la descripción nombra, o puede nombrar, a otra contraparte conocida. `ajeno`: comparte palabras con
 * la factura, pero trae un nombre distinto. `sin-pista`: solo coinciden el monto y la fecha.
 */
type Objecion = "otra" | "ajeno" | "sin-pista";

const MOTIVO_OBJECION: Record<Objecion, string> = {
  otra: "La descripción nombra a otra contraparte; confirma a quién corresponde el pago",
  ajeno: "El nombre en la descripción no coincide con el de la factura; confirma quién hizo el pago",
  "sin-pista": "Solo coinciden el monto y la fecha; confirma quién hizo el pago",
};

const MOTIVO_CONTRADICCION: Record<Contradiccion["tipo"], string> = {
  folio: "La descripción cita un folio que no es el de la factura candidata; confirma a qué factura corresponde el pago",
  periodo: "La descripción indica un periodo distinto al de la factura candidata; confirma a qué factura corresponde el pago",
};
const motivoContradiccion = (cs: Contradiccion[]) => MOTIVO_CONTRADICCION[cs.some((c) => c.tipo === "folio") ? "folio" : "periodo"];

interface Alternativa {
  txnId: string;
  /** Vacío en una búsqueda truncada. */
  eventIds: string[];
  contraparte: string;
  identidad: number;
  exacta: boolean;
  /** La descripción menciona el folio de todas sus facturas. */
  folio: boolean;
  /** Impide confirmarla sin una persona, aunque sea la única o la proponga el resolutor. */
  objecion?: Objecion;
  /** También impiden confirmarla, pero sigue compitiendo: que una se contradiga no respalda a las demás. */
  contradicciones: Contradiccion[];
  par?: PairScore;
  /**
   * Hay al menos una suma, pero son demasiadas candidatas para enumerarlas. Compite con la mejor
   * evidencia que demuestran sus facturas y nunca se asigna sola: `opciones` es solo una muestra y
   * `participan` tiene los eventos de todas las sumas posibles.
   */
  truncada?: { participan: Set<string>; opciones: string[][] };
}

const clavePorRfc = ({ rfc, nombre }: Contraparte) => (RFC_GENERICOS.has(rfc) ? `${rfc}|${palabrasNombre(nombre).join(" ")}` : rfc);
/** Identifica a la contraparte: su RFC o, si es genérico, el RFC y el nombre. */
export const claveContraparte = (ev: PaymentEvent) => clavePorRfc({ rfc: ev.contraparteRfc, nombre: ev.contraparteNombre });

/** Lo que suele seguir al nombre sin aviso, un concepto o el país de la terminal ("*MX"): no es parte de él. */
const PALABRAS_CONCEPTO = new Set([...PALABRAS_SERVICIO, ..."ANTICIPO COBRO FINIQUITO LIQUIDACION MEX MX SALDO".split(" ")]);

const normalizarRfc = (rfc: string) => rfc.toUpperCase().normalize("NFD").replace(/[^A-Z0-9&]/g, "");

/** RFC escritos en la descripción (con o sin guiones); la fecha válida los separa de las claves de rastreo. */
function rfcExplicitos(descripcion: string): string[] {
  const texto = descripcion.toUpperCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  const re = /(?<![A-Z0-9&])[A-Z&]{3,4}-?\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])-?[A-Z0-9]{2}[0-9A](?![A-Z0-9])/g;
  return [...texto.matchAll(re)].map((m) => normalizarRfc(m[0])).filter((rfc) => !RFC_GENERICOS.has(rfc));
}

/** La palabra del banco es la del nombre o su comienzo ("DISTRI", "TECNO"). */
const abrevia = (enBanco: string, enNombre: string) => enBanco === enNombre || (enBanco.length >= (PALABRAS_GENERICAS.has(enNombre) ? 3 : 4) && enNombre.startsWith(enBanco));

/** La palabra del nombre se asoma en la del banco: completa, cortada, con otra terminación o pegada ("SERVICAZTEC"). */
const asoma = (enBanco: string, enNombre: string) =>
  enBanco === enNombre || abrevia(enBanco, enNombre) || (enNombre.length >= 4 && enBanco.includes(enNombre)) || (enNombre.length >= 5 && enBanco.startsWith(enNombre.slice(0, 5)));

/** Separa lo que una terminal pegó al comienzo de una palabra del nombre: "SERVICLAGUN" es "SERVIC" y "LAGUN". */
function despegar(enBanco: string, nombre: string[]): string[] {
  if (PALABRAS_GENERICAS.has(enBanco) || nombre.some((p) => abrevia(enBanco, p))) return [enBanco];
  let comun = 0;
  for (const p of nombre) {
    let n = 0;
    while (n < p.length && p[n] === enBanco[n]) n++;
    comun = Math.max(comun, n);
  }
  const cortes = Array.from({ length: Math.max(0, comun - 3) }, (_, i) => comun - i).filter((n) => enBanco.length - n >= 4);
  if (!cortes.length) return [enBanco];
  const corte = cortes.find((n) => nombre.some((p) => abrevia(enBanco.slice(n), p))) ?? cortes[0];
  return [enBanco.slice(0, corte), enBanco.slice(corte)];
}

export function crearIdentidad(events: PaymentEvent[], memoria?: MemoriaAlias, contrapartes: Contraparte[] = []) {
  const conocidas = [...events.map((ev) => ({ rfc: ev.contraparteRfc, nombre: ev.contraparteNombre })), ...contrapartes];
  const contrapartesPorPalabra = new Map<string, Set<string>>();
  for (const c of conocidas)
    for (const p of palabrasNombre(c.nombre)) contrapartesPorPalabra.set(p, (contrapartesPorPalabra.get(p) ?? new Set()).add(clavePorRfc(c)));
  const rfcConocidos = new Set(conocidas.map((c) => normalizarRfc(c.rfc)));
  const distingue = (p: string) => !PALABRAS_GENERICAS.has(p) && contrapartesPorPalabra.get(p)!.size === 1;

  const porAlias = (ev: PaymentEvent, t: BankTxn) => !!memoria && rfcPorAlias(memoria, t.descripcion)?.rfc === ev.contraparteRfc;

  /** El banco escribió el RFC de otra persona. Quien paga con un alias confirmado puede traer el suyo. */
  const contradice = (ev: PaymentEvent, t: BankTxn): boolean => {
    const ajenos = rfcExplicitos(t.descripcion);
    if (!ajenos.length || ajenos.includes(normalizarRfc(ev.contraparteRfc))) return false;
    const otros = ajenos.filter((rfc) => rfc !== normalizarRfc(ev.contribuyenteRfc ?? ""));
    return otros.length > 0 && !(porAlias(ev, t) && !otros.some((rfc) => rfcConocidos.has(rfc)));
  };

  /**
   * Abreviatura legítima: aparecen todas las palabras del nombre, completas o cortadas. Solo se puede
   * omitir el giro, y si la descripción no trae otra palabra que apunte a una empresa distinta.
   */
  const nombreAbreviado = (nombre: string[], desc: string[]): boolean => {
    const utiles = desc.filter((d) => !RUIDO_BANCARIO.has(d) && !STOPWORDS.has(d));
    const presentes = nombre.filter((p) => utiles.some((d) => abrevia(d, p)));
    if (presentes.length === nombre.length) return nombre.length > 1 || presentes.some(distingue);
    if (nombre.some((p) => !presentes.includes(p) && !PALABRAS_GENERICAS.has(p))) return false;
    const ajenas = utiles.some((d) => d.length >= 3 && !/\d/.test(d) && !nombre.some((p) => abrevia(d, p)));
    return !ajenas && presentes.some(distingue);
  };

  const nombres = new Map(conocidas.map((c) => [`${c.rfc}|${c.nombre}`, { clave: clavePorRfc(c), nombre: palabrasNombre(c.nombre) }]));
  const identificadas = new Map<string, { clave: string; nombre: string[] }[]>();
  /** Contrapartes conocidas cuyo nombre entero aparece seguido, completo o cortado: así un concepto suelto no cuenta. */
  const nombradas = (t: BankTxn) => {
    let lista = identificadas.get(t.descripcion);
    if (!lista) {
      const desc = palabras(t.descripcion).filter((d) => !STOPWORDS.has(d));
      lista = [...nombres.values()].filter(({ nombre: n }) => {
        if (!n.length || (n.length === 1 && !distingue(n[0]))) return false;
        return desc.some((_, i) => i + n.length <= desc.length && n.every((p) => desc.slice(i, i + n.length).some((d) => abrevia(d, p))));
      });
      identificadas.set(t.descripcion, lista);
    }
    return lista;
  };

  /**
   * El nombre aparece entero, pero pegado a una palabra que puede ser el comienzo de otra contraparte cuyo
   * nombre lo contiene ("GRUPO SOLAR PEN" y GRUPO SOLAR PENINSULAR). Es motivo para abstenerse, no para
   * reconocer a esa otra.
   */
  const puedeSerMasLargo = (ev: PaymentEvent, t: BankTxn): boolean => {
    const nombre = palabrasNombre(ev.contraparteNombre);
    if (!nombre.length) return false;
    const extras = [...nombres.values()]
      .filter((o) => o.clave !== claveContraparte(ev) && nombre.every((p) => o.nombre.includes(p)))
      .flatMap((o) => o.nombre.filter((p) => !nombre.includes(p)));
    if (!extras.length) return false;
    const desc = palabras(t.descripcion).filter((d) => !STOPWORDS.has(d));
    const extiende = (d: string | undefined) => !!d && !RUIDO_BANCARIO.has(d) && extras.some((p) => p.startsWith(d));
    return desc.some((_, i) => nombre.every((p) => desc.slice(i, i + nombre.length).some((d) => abrevia(d, p))) && (extiende(desc[i - 1]) || extiende(desc[i + nombre.length])));
  };

  /**
   * La descripción nombra a otra contraparte conocida que explica mejor las palabras de esta: su nombre
   * las contiene todas y es más largo ("GRUPO SOLAR PENINSULAR" frente a "GRUPO SOLAR"), o a esta le faltan palabras.
   */
  const nombraAOtra = (ev: PaymentEvent, t: BankTxn): boolean => {
    if (puedeSerMasLargo(ev, t)) return true;
    const otras = nombradas(t).filter((o) => o.clave !== claveContraparte(ev));
    if (!otras.length) return false;
    const desc = palabras(t.descripcion);
    const nombre = new Set(palabrasNombre(ev.contraparteNombre));
    const presentes = [...nombre].filter((p) => desc.some((d) => abrevia(d, p)));
    return otras.some((o) => presentes.every((p) => o.nombre.includes(p)) && (presentes.length < nombre.size || new Set(o.nombre).size > nombre.size));
  };

  /** Alguna palabra del nombre se asoma en la descripción, sin contar las del propio banco ("PAGO", "TRANSF"). */
  const hayPista = (ev: PaymentEvent, t: BankTxn): boolean => {
    const desc = palabras(t.descripcion).filter((d) => !RUIDO_BANCARIO.has(d) && !STOPWORDS.has(d));
    return palabrasNombre(ev.contraparteNombre).some((p) => p.length >= 3 && !RUIDO_BANCARIO.has(p) && desc.some((d) => asoma(d, p)));
  };

  /**
   * El banco escribió junto a las palabras compartidas otro nombre, aunque no sea de nadie conocido
   * ("CONSULTORIA PUMA" frente a CONSULTORIA HALCON). Si falta la palabra que distingue a la factura, cualquier
   * palabra ajena la contradice. Si solo falta el giro, la ajena debe ir antes ("TRANSPORTES HALCON"), porque
   * después puede venir un concepto. El ruido del banco, los conceptos y las referencias cierran el nombre.
   */
  const nombreAjeno = (ev: PaymentEvent, t: BankTxn): boolean => {
    const nombre = palabrasNombre(ev.contraparteNombre);
    const desc = palabras(t.descripcion).filter((d) => !STOPWORDS.has(d)).flatMap((d) => despegar(d, nombre));
    const faltan = nombre.filter((p) => !desc.some((d) => asoma(d, p)));
    if (!faltan.length) return false;
    const distintivas = nombre.filter((p) => !PALABRAS_GENERICAS.has(p));
    const faltaDistintiva = !distintivas.length || faltan.some((p) => distintivas.includes(p));

    const concepto = new Set(palabras(ev.concepto));
    const propia = (d: string) => nombre.some((p) => asoma(d, p));
    const cierra = (d: string) => !propia(d) && (RUIDO_BANCARIO.has(d) || PALABRAS_CONCEPTO.has(d) || concepto.has(d) || /\d{3}/.test(d));
    const ajena = (d: string) => !propia(d) && !nombre.some((p) => p.startsWith(d));
    const tramos: string[][] = [[]];
    for (const d of desc) {
      if (cierra(d)) tramos.push([]);
      else tramos.at(-1)!.push(d);
    }
    return tramos.some((tramo) => {
      const primera = tramo.findIndex(propia);
      return primera >= 0 && (faltaDistintiva ? tramo : tramo.slice(0, primera)).some(ajena);
    });
  };

  /** El nombre de la descripción choca con el de la factura: es de otra contraparte conocida o de alguien distinto. */
  const contradiceNombre = (ev: PaymentEvent, t: BankTxn): "otra" | "ajeno" | undefined => {
    if (nombraAOtra(ev, t)) return "otra";
    if (porNombre(ev, t) >= IDENTIDAD.ABREVIADA || porAlias(ev, t)) return undefined;
    return hayPista(ev, t) && nombreAjeno(ev, t) ? "ajeno" : undefined;
  };

  const objecion = (ev: PaymentEvent, t: BankTxn): Objecion | undefined => {
    if (acreditada(ev, t)) return undefined;
    return contradiceNombre(ev, t) ?? (porNombre(ev, t) >= IDENTIDAD.ABREVIADA || porAlias(ev, t) || hayPista(ev, t) ? undefined : "sin-pista");
  };

  /**
   * Evidencia que no depende del nombre: RFC, alias confirmado o folio. Un folio sin vínculo documental ("REF
   * A100") puede ser una clave del banco, así que solo acredita si el nombre no lo contradice.
   */
  const acreditada = (ev: PaymentEvent, t: BankTxn): number | null => {
    if (!RFC_GENERICOS.has(ev.contraparteRfc)) {
      if (rfcExplicitos(t.descripcion).includes(normalizarRfc(ev.contraparteRfc))) return IDENTIDAD.RFC;
      if (porAlias(ev, t)) return IDENTIDAD.RFC;
    }
    const cita = citaFolio(ev, t);
    return cita === "documental" || (cita && !contradiceNombre(ev, t)) ? IDENTIDAD.NOMBRE : null;
  };

  const identidad = (ev: PaymentEvent, t: BankTxn): number => acreditada(ev, t) ?? porNombre(ev, t);

  /** Identidad que demuestra solo el nombre. */
  const porNombre = (ev: PaymentEvent, t: BankTxn): number => {
    const desc = palabras(t.descripcion);
    const parecido = nameScore(ev.contraparteNombre, ev.contraparteRfc, t.descripcion) >= 0.5 ? IDENTIDAD.PARCIAL : IDENTIDAD.NINGUNA;
    if (nombraAOtra(ev, t)) return parecido;
    const nombre = palabrasNombre(ev.contraparteNombre);
    // Un nombre de una sola palabra, si es genérica o la usa otra contraparte, no distingue a ninguna.
    const distintivo = nombre.length > 1 || (nombre.length === 1 && distingue(nombre[0]));
    if (distintivo && nombre.every((p) => desc.includes(p))) return IDENTIDAD.NOMBRE;
    return parecido === IDENTIDAD.PARCIAL && nombreAbreviado(nombre, desc) ? IDENTIDAD.ABREVIADA : parecido;
  };

  /**
   * Además del alias, la descripción trae una palabra propia de otra contraparte conocida. La misma persona puede
   * pagar por varios clientes, así que el alias no decide por sí solo cuál es.
   */
  const mencionaAOtra = (ev: PaymentEvent, t: BankTxn): boolean => {
    const deAlias = (memoria && rfcPorAlias(memoria, t.descripcion)?.tokens) ?? [];
    const explicada = (d: string) => deAlias.includes(d) || palabrasNombre(ev.contraparteNombre).some((p) => abrevia(d, p));
    const sueltas = palabras(t.descripcion).filter((d) => !STOPWORDS.has(d) && !RUIDO_BANCARIO.has(d) && !explicada(d));
    const esOtra = ({ clave }: { clave: string }) => clave !== claveContraparte(ev);
    return (
      [...nombres.values()].some((o) => esOtra(o) && o.nombre.some((p) => !PALABRAS_GENERICAS.has(p) && sueltas.some((d) => abrevia(d, p)))) ||
      nombradas(t).some((o) => esOtra(o) && !o.nombre.every((p) => deAlias.some((d) => abrevia(d, p))))
    );
  };
  return { identidad, contradice, objecion, mencionaAOtra };
}

/**
 * Por qué la evidencia de `a` supera a la de `b`, o null si no la supera (empate o es más débil).
 * Primero cuenta la identidad; con la misma identidad, el importe exacto y, entre facturas de la
 * misma contraparte, el folio. Sin identidad acreditada ninguna alternativa gana, y un nombre no le gana a una
 * alternativa que cita su folio aunque ese nombre la contradiga ("REF A100"): apuntan a facturas distintas.
 */
function ventaja(a: Alternativa, b: Alternativa): string | null {
  if (a.identidad < IDENTIDAD.NOMBRE) return null;
  if (a.identidad === IDENTIDAD.NOMBRE && !a.folio && b.folio && b.identidad < IDENTIDAD.NOMBRE) return null;
  if (a.identidad > b.identidad) {
    // Una identidad mejor con diferencia de importe no basta contra otra acreditada y exacta.
    if (!a.exacta && b.exacta && b.identidad >= IDENTIDAD.NOMBRE) return null;
    return a.identidad === IDENTIDAD.RFC ? "RFC o alias" : "nombre completo o folio";
  }
  if (a.identidad < b.identidad || !a.exacta) return null;
  if (!b.exacta) return "monto exacto";
  return a.contraparte === b.contraparte && a.folio && !b.folio ? "folio" : null;
}

const centavos = (monto: number) => Math.round(monto * 100);

/** Las facturas suman el importe, con un centavo de diferencia como máximo. */
export const cuadraSuma = (evs: PaymentEvent[], monto: number) =>
  Math.abs(evs.reduce((suma, ev) => suma + centavos(ev.monto), 0) - centavos(monto)) <= 1;

/** La factura puede formar parte de una suma que paga el movimiento, por tipo, dirección y fecha. */
export function elegibleParaSuma(ev: PaymentEvent, t: BankTxn): boolean {
  if (ev.kind === "PAGO" || (ev.direccion === "ingreso") !== (t.tipo === "abono")) return false;
  const d = daysBetween(ev.fecha, t.fecha);
  return d >= -5 && d <= 60;
}

/** Combinaciones de 2 a 4 facturas que suman el importe; se detiene al llegar a `max`. */
export function combinaciones(cands: PaymentEvent[], monto: number, max = Infinity): PaymentEvent[][] {
  const found: PaymentEvent[][] = [];
  const walk = (start: number, chosen: PaymentEvent[], sum: number) => {
    if (chosen.length >= MIN_FACTURAS_SUMA && cuadraSuma(chosen, monto)) found.push([...chosen]);
    if (chosen.length === MAX_FACTURAS_SUMA) return;
    for (let i = start; i < cands.length && found.length < max; i++) {
      const total = sum + centavos(cands[i].monto);
      if (total > centavos(monto) + 1) continue;
      chosen.push(cands[i]);
      walk(i + 1, chosen, total);
      chosen.pop();
    }
  };
  walk(0, [], 0);
  return found;
}

/**
 * Facturas que forman parte de alguna suma válida de 2 a 4, sin enumerar las sumas: O(n²) en tiempo y
 * memoria. Toda suma contiene un par, así que basta saber, para cada par, si 0, 1 o 2 facturas distintas
 * completan el importe. Se cuentan las que lo completan y se restan las que repiten una del par.
 */
export function participantes(cands: PaymentEvent[], monto: number): Set<string> {
  const objetivo = centavos(monto);
  const evs = cands.filter((ev) => centavos(ev.monto) <= objetivo + 1);
  const c = evs.map((ev) => centavos(ev.monto));
  const una = new Map<number, number>();
  const dos = new Map<number, number>();
  const sumar = (m: Map<number, number>, n: number) => m.set(n, (m.get(n) ?? 0) + 1);
  for (let i = 0; i < c.length; i++) {
    sumar(una, c[i]);
    for (let j = i + 1; j < c.length; j++) if (c[i] + c[j] <= objetivo + 1) sumar(dos, c[i] + c[j]);
  }
  /** Pares que suman r e incluyen a la factura i. */
  const conI = (r: number, i: number) => (una.get(r - c[i]) ?? 0) - (r === 2 * c[i] ? 1 : 0);
  const dentro = new Set<string>();
  for (let i = 0; i < c.length; i++)
    for (let j = i + 1; j < c.length; j++) {
      if (dentro.has(evs[i].id) && dentro.has(evs[j].id)) continue;
      const par = c[i] + c[j];
      for (let r = objetivo - par - 1; r <= objetivo - par + 1; r++) {
        if (r < 0) continue;
        const otra = (una.get(r) ?? 0) - (c[i] === r ? 1 : 0) - (c[j] === r ? 1 : 0);
        const pares = dos.get(r) ?? 0;
        const otras = pares && pares - conI(r, i) - conI(r, j) + (par === r ? 1 : 0);
        if (r === 0 || otra > 0 || otras > 0) {
          dentro.add(evs[i].id).add(evs[j].id);
          break;
        }
      }
    }
  return dentro;
}

/**
 * Con demasiadas candidatas no se enumeran las sumas: se busca una sola de 2 a 4 facturas, en centavos
 * y en O(n²). null demuestra que no existe ninguna.
 */
export function buscarSuma(evs: PaymentEvent[], monto: number): string[] | null {
  const c = evs.map((ev) => centavos(ev.monto));
  const objetivo = centavos(monto);
  const previas = new Map<number, number[]>([[0, []]]); // sumas de 0, 1 o 2 facturas anteriores a j
  const resto = (n: number) => previas.get(n) ?? previas.get(n - 1) ?? previas.get(n + 1);
  const agregar = (n: number, indices: number[]) => {
    if (!previas.has(n)) previas.set(n, indices);
  };
  for (let j = 0; j < c.length; j++) {
    if (c[j] > objetivo + 1) continue;
    for (let k = j + 1; k < c.length; k++) {
      const r = resto(objetivo - c[j] - c[k]);
      if (r) return [...r, j, k].map((i) => evs[i].id);
    }
    for (let i = 0; i < j; i++) if (c[i] + c[j] <= objetivo + 1) agregar(c[i] + c[j], [i, j]);
    agregar(c[j], [j]);
  }
  return null;
}

// ---------------------------------------------------------------------------
// Cola de revisión
// ---------------------------------------------------------------------------

/** Facturas que se pueden elegir para un movimiento. No todas las mezclas valen: decide `validarRevision`. */
export function candidatosDe(item: ReviewItem, txnId: string): string[] {
  if (!item.opcionesPorTxn && !item.busquedasTruncadas) return item.eventIds;
  const truncadas = item.busquedasTruncadas?.filter((busqueda) => busqueda.txnId === txnId) ?? [];
  return [...new Set([...(item.opcionesPorTxn?.[txnId] ?? []).flat(), ...truncadas.flatMap((busqueda) => busqueda.eventIds)])];
}

/** Motivos que describen cuántas opciones hay. Dejan de ser ciertos cuando se asigna una de ellas. */
const MOTIVO_DE_CANTIDAD = /^(Empate|Varias combinaciones|Otro movimiento también|Hay demasiadas)/;

/** Campos opcionales de un grupo: se omiten cuando están vacíos. */
const camposOpcionales = (busquedasTruncadas: BusquedaTruncada[], desplazadas: SumasDesplazadas[], sugerencias: SugerenciaIa[]): Partial<ReviewItem> => ({
  ...(busquedasTruncadas.length ? { busquedasTruncadas } : {}),
  ...(desplazadas.length ? { desplazadas } : {}),
  ...(sugerencias.length
    ? { sugerencias, sugerencia: sugerencias.map((s) => `${s.txnId} → ${s.eventId} (${Math.round(s.confianza * 100)} %): ${s.razon}`).join(" · ") }
    : {}),
});

/**
 * Quita de la cola los movimientos resueltos y las opciones que usan una factura ya asignada. En una búsqueda
 * truncada vuelve a calcular qué facturas libres participan en alguna suma y, si ya no queda ningún ejemplo,
 * busca otro. Las sumas desplazadas vuelven a ofrecerse cuando ya no queda libre ninguna factura preferida; la
 * identidad, el folio y las fechas no se evalúan de nuevo. Un movimiento sin alternativas sale de la cola
 * (`sinAlternativas`) y lo evalúa el auditor.
 */
export function actualizarRevision(
  review: ReviewItem[],
  { txns, events, matches, resueltos }: { txns: BankTxn[]; events: PaymentEvent[]; matches: Match[]; resueltos: string[] },
): { review: ReviewItem[]; sinAlternativas: string[] } {
  const cerrados = new Set([...resueltos, ...matches.map((m) => m.txnId)]);
  const usados = new Set(matches.flatMap((m) => m.eventIds));
  const libre = (id: string) => !usados.has(id);
  const sinAlternativas: string[] = [];

  const actualizar = (item: ReviewItem): ReviewItem[] => {
    const pendientes = item.txnIds.filter((id) => !cerrados.has(id));
    if (!item.opcionesPorTxn && !item.busquedasTruncadas) {
      // Grupo histórico: no se sabe qué factura corresponde a cada movimiento.
      const eventIds = item.eventIds.filter(libre);
      if (!eventIds.length) sinAlternativas.push(...pendientes);
      if (!eventIds.length || !pendientes.length) return [];
      return pendientes.length === item.txnIds.length && eventIds.length === item.eventIds.length ? [item] : [{ ...item, txnIds: pendientes, eventIds }];
    }

    const opcionesPorTxn: Record<string, string[][]> = {};
    const busquedasTruncadas: BusquedaTruncada[] = [];
    const delGrupo = item.desplazadas?.filter((d) => pendientes.includes(d.txnId)) ?? [];
    const desplazadas = delGrupo.filter((d) => d.preferidas.some(libre));
    const liberadas = delGrupo.filter((d) => !d.preferidas.some(libre));
    for (const txnId of pendientes) {
      const suyas = liberadas.filter((d) => d.txnId === txnId);
      const opciones = [...(item.opcionesPorTxn?.[txnId] ?? []), ...suyas.flatMap((d) => d.opciones)].filter((opcion) => opcion.every(libre));
      const busquedas = [
        ...(item.busquedasTruncadas?.filter((b) => b.txnId === txnId) ?? []),
        ...suyas.flatMap(({ contraparte, eventIds }) => (eventIds ? [{ txnId, contraparte, eventIds }] : [])),
      ];
      for (const busqueda of busquedas) {
        if (busqueda.eventIds.every(libre)) {
          busquedasTruncadas.push(busqueda);
          continue;
        }
        const { monto } = txns.find((t) => t.id === txnId)!;
        const libres = events.filter((ev) => libre(ev.id) && busqueda.eventIds.includes(ev.id));
        const participan = participantes(libres, monto);
        if (!participan.size) continue;
        busquedasTruncadas.push({ ...busqueda, eventIds: [...participan] });
        const conEjemplo = opciones.some((opcion) => opcion.length >= MIN_FACTURAS_SUMA && opcion.every((id) => participan.has(id)));
        if (!conEjemplo) opciones.push(buscarSuma(libres, monto)!);
      }
      if (opciones.length) opcionesPorTxn[txnId] = opciones;
      else sinAlternativas.push(txnId);
    }

    const txnIds = pendientes.filter((id) => opcionesPorTxn[id]);
    if (!txnIds.length) return [];
    const eventIds = [...new Set([...Object.values(opcionesPorTxn).flat(2), ...busquedasTruncadas.flatMap((b) => b.eventIds)])];
    if (txnIds.length === item.txnIds.length && item.eventIds.every(libre) && !liberadas.length) return [item];
    const recuperadas = liberadas.filter((d) => [...d.opciones.flat(), ...(d.eventIds ?? [])].some((id) => eventIds.includes(id)));
    const motivo = recuperadas.length
      ? recuperadas.some((d) => d.porFolio)
        ? "El folio mencionado en la descripción ya se asignó a otro movimiento; confirma la combinación que queda o elige ninguna"
        : "La factura con mejor evidencia ya se asignó a otro movimiento; confirma la combinación que queda o elige ninguna"
      : MOTIVO_DE_CANTIDAD.test(item.motivo)
        ? "Parte de las facturas candidatas ya se asignó; confirma entre las opciones que quedan"
        : item.motivo;
    const sugerencias = item.sugerencias?.filter((s) => opcionesPorTxn[s.txnId]?.some((opcion) => opcion.length === 1 && opcion[0] === s.eventId)) ?? [];
    return [{
      id: item.id,
      motivo,
      txnIds,
      eventIds,
      opcionesPorTxn,
      ...camposOpcionales(busquedasTruncadas, desplazadas, sugerencias),
    }];
  };
  return { review: review.flatMap(actualizar), sinAlternativas };
}

// ---------------------------------------------------------------------------
// Conciliación
// ---------------------------------------------------------------------------

export interface ReconcileOutput {
  matches: Match[];
  review: ReviewItem[];
  stats: { exactos: number; sumas: number; grupos: number; resueltosIa: number; rechazadasIa: number; aRevision: number; porAlias: number };
  /** Una por empate entre pares, en el orden de entrada, también los que solo puede decidir una persona. */
  investigaciones: InvestigacionGrupo[];
  /** Tiempo transcurrido entre la primera consulta al resolutor y la última respuesta. */
  resolucionMs: number;
}

export interface ReconcileOptions {
  soloIndiscutibles?: boolean;
  /** Lo que observó el resolutor, un elemento por grupo en el orden en que se le pidieron (no en el que terminaron). */
  resolverStats?: () => EstadisticasResolutor[];
  /** Reloj monotónico en milisegundos. */
  reloj?: () => number;
  /** Índice de todos los CFDI leídos (ver crearIndiceFacturas). Sin él no hay evidencia de facturas relacionadas. */
  facturas?: ContextoFacturas;
}

/** Qué comprobó el motor en la factura que liquida un complemento (traducido en src/i18n/analysis.ts). */
function razonFactura({ foliosPagados }: PaymentEvent, senales?: SenalFactura[]): string[] {
  if (!senales) return [];
  const { serie = "", folio } = foliosPagados?.[0] ?? {};
  const nombre = folio ? ` ${serie && !folio.startsWith(serie) ? serie + folio : folio}` : "";
  return [`la factura${nombre} que liquida el complemento coincide en servicio y periodo (${senales.map((s) => s.valor).join(", ")})`];
}

const TIE_MARGIN = 0.08;
export const RESOLVER_CONCURRENCY = 4;

/** Promise.all con a lo más `limit` tareas a la vez; conserva el orden de los resultados. */
export async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}
export const MIN_SCORE = 0.6;

/**
 * `contrapartes` amplía los nombres conocidos (ver buildContrapartes); sin ella se usan los de `events`.
 *
 * `soloIndiscutibles` es para la segunda pasada (ver reproceso.ts): una sola ronda que asigna lo que identifica un
 * RFC o un alias, cuadra al centavo y supera por evidencia a todas las alternativas con las que choca, incluidas
 * las sumas desplazadas. Como no hay más rondas, descartar después una de sus propuestas no deja a otra sin rival.
 * No consulta al resolutor ni arma la cola.
 */
export async function reconcile(
  events: PaymentEvent[],
  txns: BankTxn[],
  resolver?: Resolver,
  memoria?: MemoriaAlias,
  contrapartes?: Contraparte[],
  { soloIndiscutibles = false, resolverStats, reloj = () => performance.now(), facturas }: ReconcileOptions = {},
): Promise<ReconcileOutput> {
  const evById = new Map(events.map((e) => [e.id, e]));
  const txById = new Map(txns.map((t) => [t.id, t]));
  const usedEv = new Set<string>();
  const usedTx = new Set<string>();
  const matches: Match[] = [];
  const review: ReviewItem[] = [];
  const stats = { exactos: 0, sumas: 0, grupos: 0, resueltosIa: 0, rechazadasIa: 0, aRevision: 0, porAlias: 0 };

  // Paso 1: todas las alternativas, antes de reservar movimientos o facturas.
  // Un traspaso propio no paga facturas, así que no entra a pares, sumas ni resolutor.
  const conciliables = txns.filter((t) => !esTraspasoPropio(t));
  const { identidad, contradice, objecion, mencionaAOtra } = crearIdentidad(events, memoria, contrapartes);
  const pares: Alternativa[] = [];
  const gruposSuma: { txn: BankTxn; contraparte: string; cands: PaymentEvent[] }[] = [];
  for (const t of conciliables) {
    const alias = memoria ? rfcPorAlias(memoria, t.descripcion) : null;
    const porContraparte = new Map<string, PaymentEvent[]>();
    for (const ev of events) {
      if (contradice(ev, t)) continue;
      const p = scorePair(ev, t, memoria);
      if (p && p.score >= MIN_SCORE)
        pares.push({ txnId: t.id, eventIds: [ev.id], contraparte: claveContraparte(ev), identidad: identidad(ev, t), exacta: Math.abs(p.diferencia) <= 0.01, folio: citaFolio(ev, t) !== null, objecion: objecion(ev, t), contradicciones: contradiccionesDe([ev], t), par: p });

      if (!elegibleParaSuma(ev, t)) continue;
      if (nameScore(ev.contraparteNombre, ev.contraparteRfc, t.descripcion) < 0.5 && ev.contraparteRfc !== alias?.rfc) continue;
      const clave = claveContraparte(ev);
      porContraparte.set(clave, [...(porContraparte.get(clave) ?? []), ev]);
    }
    for (const [contraparte, cands] of porContraparte) if (cands.length >= MIN_FACTURAS_SUMA) gruposSuma.push({ txn: t, contraparte, cands });
  }

  const libre = (a: Alternativa) => !usedTx.has(a.txnId) && a.eventIds.every((id) => !usedEv.has(id));
  const paresLibres = () => pares.filter(libre);

  // Las candidatas de un grupo solo disminuyen: si quedan las mismas, las sumas no cambian.
  const calculadas = new Map<object, { n: number; sumas: Alternativa[] }>();
  const sumasLibres = (): Alternativa[] =>
    gruposSuma.flatMap((g) => {
      if (usedTx.has(g.txn.id)) return [];
      const cands = g.cands.filter((ev) => !usedEv.has(ev.id));
      const previa = calculadas.get(g);
      if (previa?.n === cands.length) return previa.sumas;
      const niveles = new Map(cands.map((ev) => [ev.id, identidad(ev, g.txn)]));
      const base = { txnId: g.txn.id, contraparte: g.contraparte, exacta: true, objecion: cands.map((ev) => objecion(ev, g.txn)).find((o) => o === "otra") };
      let sumas: Alternativa[];
      if (cands.length > MAX_CANDIDATAS_SUMA) {
        // Orden fijo para que la muestra no dependa del orden de entrada.
        const fijas = [...cands].sort((a, b) => a.monto - b.monto || (a.id < b.id ? -1 : 1));
        sumas = [];
        for (const nivel of [...new Set(niveles.values())].sort((a, b) => b - a)) {
          const muestra = buscarSuma(fijas.filter((ev) => niveles.get(ev.id)! >= nivel), g.txn.monto);
          if (!muestra) continue;
          const conFolio = fijas.filter((ev) => citaFolio(ev, g.txn));
          const muestraFolio = buscarSuma(conFolio, g.txn.monto);
          const opciones = !muestraFolio ? [muestra] : conFolio.length > MAX_CANDIDATAS_SUMA ? [muestraFolio] : combinaciones(conFolio, g.txn.monto, MAX_MUESTRA).map((combo) => combo.map((ev) => ev.id));
          sumas = [{ ...base, eventIds: [], identidad: nivel, folio: muestraFolio !== null, contradicciones: [], truncada: { participan: participantes(fijas, g.txn.monto), opciones } }];
          break;
        }
      } else
        sumas = combinaciones(cands, g.txn.monto).map((combo) => ({
          ...base,
          eventIds: combo.map((ev) => ev.id),
          identidad: Math.min(...combo.map((ev) => niveles.get(ev.id)!)),
          folio: combo.every((ev) => citaFolio(ev, g.txn) !== null),
          contradicciones: contradiccionesDe(combo, g.txn),
        }));
      calculadas.set(g, { n: cands.length, sumas });
      return sumas;
    });

  /** Alternativas libres. Una suma superada por un par del mismo movimiento ya no compite. */
  const comparar = () => {
    const libres = paresLibres();
    const descartadas: Alternativa[] = [];
    const sumas = sumasLibres().filter((s) => {
      const superada = libres.some((p) => p.txnId === s.txnId && ventaja(p, s));
      if (superada) descartadas.push(s);
      return !superada;
    });
    return { pares: libres, sumas, descartadas };
  };

  const comparten = (a: Alternativa, b: Alternativa): boolean => {
    if (a.txnId === b.txnId) return true;
    if (b.truncada) return a.eventIds.some((id) => b.truncada!.participan.has(id));
    return a.eventIds.some((id) => b.eventIds.includes(id));
  };

  const razonPreferencia = (ganadora: Alternativa, rivales: Alternativa[]): string[] => {
    const causas = new Set(rivales.map((r) => ventaja(ganadora, r)).filter((c) => c !== null));
    return causas.size ? [`se descartaron ${rivales.length} alternativa(s) con evidencia más débil (${[...causas].join(", ")})`] : [];
  };

  // Paso 2: en cada ronda se asigna lo que ninguna alternativa disputa. Todas las decisiones de una
  // ronda parten de la misma foto, así que el orden de las facturas no cambia el resultado.
  for (let changed = true; changed; ) {
    changed = false;
    const { pares: ps, sumas, descartadas } = comparar();
    const porTxn = new Map<string, Alternativa[]>();
    for (const a of [...ps, ...sumas]) {
      const lista = porTxn.get(a.txnId);
      if (lista) lista.push(a);
      else porTxn.set(a.txnId, [a]);
    }
    const lidera = (s: Alternativa) => porTxn.get(s.txnId)!.every((r) => r === s || ventaja(s, r));
    const lideres = new Set(sumas.filter(lidera));

    const indiscutible = (a: Alternativa) =>
      !a.truncada && a.exacta && a.identidad === IDENTIDAD.RFC && !a.objecion && !a.contradicciones.length &&
      !a.eventIds.some((id) => mencionaAOtra(evById.get(id)!, txById.get(a.txnId)!)) &&
      [...ps, ...sumas, ...descartadas].every((r) => r === a || ventaja(a, r) || !comparten(a, r));

    const paresClaros = soloIndiscutibles ? ps.filter(indiscutible) : ps.filter((p) => {
      if (p.objecion || p.contradicciones.length) return false;
      // Un par que la descripción atribuye a otro nombre no le quita margen al que sí identifica.
      const rival = (q: Alternativa) => q !== p && comparten(p, q) && !((q.objecion === "otra" || q.objecion === "ajeno") && ventaja(p, q));
      if (ps.some((q) => rival(q) && q.par!.score > p.par!.score - TIE_MARGIN)) return false;
      return !sumas.some((s) => {
        if (s.txnId === p.txnId) return true;
        // La factura del par también la pide la suma de otro movimiento.
        return (ventaja(s, p) || (lideres.has(s) && !ventaja(p, s))) && comparten(p, s);
      });
    });
    const sumasClaras = soloIndiscutibles ? sumas.filter(indiscutible) : [...lideres].filter((s) => !s.truncada && !s.contradicciones.length && s.identidad >= IDENTIDAD.ABREVIADA && [...ps, ...sumas].every((r) => r === s || ventaja(s, r) || !comparten(s, r)));

    for (const a of paresClaros) {
      const p = a.par!;
      usedEv.add(p.eventId);
      usedTx.add(p.txnId);
      const rivales = descartadas.filter((s) => s.txnId === p.txnId && ventaja(a, s));
      matches.push({ txnId: p.txnId, eventIds: [p.eventId], method: "exacto", confidence: Math.min(0.99, p.score), diferencia: p.diferencia, razones: [...p.razones, ...razonPreferencia(a, rivales)] });
      stats.exactos++;
      if (p.alias !== undefined) stats.porAlias++;
      changed = true;
    }
    for (const s of sumasClaras) {
      const t = txById.get(s.txnId)!;
      const combo = s.eventIds.map((id) => evById.get(id)!);
      const alias = memoria ? rfcPorAlias(memoria, t.descripcion) : null;
      const porAlias = alias && combo.some((ev) => nameScore(ev.contraparteNombre, ev.contraparteRfc, t.descripcion) < 0.5);
      combo.forEach((ev) => usedEv.add(ev.id));
      usedTx.add(t.id);
      matches.push({
        txnId: t.id,
        eventIds: s.eventIds,
        method: "suma",
        confidence: 0.9,
        diferencia: 0,
        razones: [
          `un solo movimiento paga ${combo.length} facturas (${combo.map((e) => e.folio ?? e.id).join(" + ")})`,
          porAlias ? `contraparte reconocida por un alias aprendido (${alias.tokens.join(" ")})` : "contraparte reconocida en la descripción",
          ...razonPreferencia(s, ps.filter((p) => p.txnId === t.id)),
        ],
      });
      stats.sumas++;
      if (porAlias) stats.porAlias++;
      changed = true;
    }
    if (soloIndiscutibles) return { matches, review, stats, investigaciones: [], resolucionMs: 0 };
  }

  // Paso 3: los movimientos que todavía tienen una suma posible van a revisión con todas sus opciones.
  // El resolutor solo elige pares, así que tampoco recibe los grupos que comparten esas facturas.
  const enDisputa = new Set<string>();
  const finales = comparar();
  /** Sumas del movimiento que perdieron frente a un par. Las que chocan con el nombre de la descripción no vuelven. */
  const desplazadasDe = (txnId: string): SumasDesplazadas[] => {
    const grupos = new Map<string, SumasDesplazadas>();
    const t = txById.get(txnId)!;
    const propias = finales.descartadas.filter((s) => s.txnId === txnId && !s.objecion);
    const ids = new Set(propias.flatMap((s) => (s.truncada ? [...s.truncada.participan] : s.eventIds)));
    const objetadas = new Set([...ids].filter((id) => ["otra", "ajeno"].includes(objecion(evById.get(id)!, t) ?? "")));
    for (const s of propias) {
      if ((s.truncada ? [...s.truncada.participan] : s.eventIds).some((id) => objetadas.has(id))) continue;
      const mejores = finales.pares.filter((p) => p.txnId === txnId && ventaja(p, s));
      const preferidas = mejores.flatMap((p) => p.eventIds);
      const clave = [s.contraparte, ...preferidas].join("|");
      const grupo = grupos.get(clave);
      if (grupo) grupo.opciones.push(s.eventIds);
      else
        grupos.set(clave, {
          txnId,
          contraparte: s.contraparte,
          preferidas,
          porFolio: mejores.some((p) => p.folio),
          opciones: s.truncada?.opciones ?? [s.eventIds],
          ...(s.truncada ? { eventIds: [...s.truncada.participan] } : {}),
        });
    }
    return [...grupos.values()];
  };
  for (const t of conciliables) {
    const sumas = finales.sumas.filter((s) => s.txnId === t.id);
    const individuales = finales.pares.filter((p) => p.txnId === t.id);
    if (!sumas.length) continue;
    const alternativas = [...individuales, ...sumas];
    const opciones = alternativas.flatMap((a) => a.truncada?.opciones ?? [a.eventIds]);
    const busquedasTruncadas = sumas.flatMap((s): BusquedaTruncada[] => (s.truncada ? [{ txnId: t.id, contraparte: s.contraparte, eventIds: [...s.truncada.participan] }] : []));
    const eventIds = [...new Set([...opciones.flat(), ...busquedasTruncadas.flatMap((b) => b.eventIds)])];
    eventIds.forEach((id) => enDisputa.add(id));
    usedTx.add(t.id);
    review.push({
      id: `rev-${t.id}`,
      motivo: sumas.some((s) => s.truncada)
        ? "Hay demasiadas facturas candidatas para asegurar que la opción sea única"
        : alternativas.every((a) => a.contradicciones.length)
          ? motivoContradiccion(alternativas.flatMap((a) => a.contradicciones))
          : individuales.length
            ? "Empate entre una factura individual y una suma de facturas"
            : sumas.length > 1
              ? "Varias combinaciones de facturas suman el mismo monto"
              : sumas[0].objecion
                ? MOTIVO_OBJECION[sumas[0].objecion]
                : sumas[0].identidad < IDENTIDAD.ABREVIADA
                  ? "El nombre en la descripción no basta para confirmar la suma"
                  : "Otro movimiento también puede pagar estas facturas",
      txnIds: [t.id],
      eventIds,
      opcionesPorTxn: { [t.id]: opciones },
      ...camposOpcionales(busquedasTruncadas, desplazadasDe(t.id), []),
    });
  }

  // Paso 4: empates reales entre pares -> grupos conectados -> resolutor IA o revisión humana.
  const pending = paresLibres().map((a) => a.par!);
  const groups: AmbiguousGroup[] = [];
  const seenTx = new Set<string>();
  for (const start of pending) {
    if (seenTx.has(start.txnId)) continue;
    const gEv = new Set<string>();
    const gTx = new Set<string>([start.txnId]);
    for (let grew = true; grew; ) {
      grew = false;
      for (const p of pending)
        if ((gTx.has(p.txnId) || gEv.has(p.eventId)) && !(gTx.has(p.txnId) && gEv.has(p.eventId))) {
          if (!gTx.has(p.txnId)) gTx.add(p.txnId);
          if (!gEv.has(p.eventId)) gEv.add(p.eventId);
          grew = true;
        }
    }
    gTx.forEach((id) => seenTx.add(id));
    groups.push({
      events: [...gEv].map((id) => evById.get(id)!),
      txns: [...gTx].map((id) => txById.get(id)!),
      pairs: pending.filter((p) => gTx.has(p.txnId)),
    });
  }

  // Los grupos no comparten movimientos ni facturas, así que se consultan en paralelo
  // (con tope para no disparar el límite de peticiones) y se aplican en orden fijo.
  const disputado = (g: AmbiguousGroup) => g.events.some((ev) => enDisputa.has(ev.id));
  // El resolutor desempata entre facturas; no puede confirmar un par que la descripción atribuye a otro
  // nombre, ni el único par de un movimiento cuando solo lo respaldan el monto y la fecha.
  const objeciones = new Map(pares.map((a) => [a.par!, a.objecion]));
  const objecionFirme = (g: AmbiguousGroup, p: PairScore): Objecion | undefined => {
    const o = objeciones.get(p);
    if (o !== "sin-pista") return o;
    return g.pairs.some((q) => q !== p && q.txnId === p.txnId && [undefined, "sin-pista"].includes(objeciones.get(q))) ? undefined : o;
  };
  const contradicciones = new Map(pares.map((a) => [a.par!, a.contradicciones]));
  const contradicho = (p: PairScore) => contradicciones.get(p)!.length > 0;
  const soloHumano = (g: AmbiguousGroup) => disputado(g) || g.pairs.every((p) => contradicho(p) || objecionFirme(g, p));
  interface Resultado {
    decisions: ResolverDecision[];
    /** Turno en que se consultó al resolutor. Ausente si no se le consultó. */
    turno?: number;
    ms?: number;
    error?: string;
    fallo?: MotivoFallo;
  }
  let turnos = 0;
  const inicio = reloj();
  const outcomes = await mapLimit(groups, RESOLVER_CONCURRENCY, async (g): Promise<Resultado> => {
    if (!resolver || soloHumano(g)) return { decisions: [] };
    const turno = turnos++;
    const t0 = reloj();
    try {
      // Copias: lo que haga el resolutor con ellas no puede cambiar aquello con lo que se verifica su respuesta.
      const decisions = await resolver(structuredClone(g), facturas && contextoDeGrupo(facturas, g));
      return { decisions, turno, ms: reloj() - t0 };
    } catch (e) {
      return { decisions: [], turno, ms: reloj() - t0, error: (e as Error).message, fallo: falloDe(e) };
    }
  });
  const resolucionMs = turnos ? reloj() - inicio : 0;
  const observadas = turnos ? (resolverStats?.() ?? []) : [];
  const investigaciones: InvestigacionGrupo[] = [];

  for (const [gi, g] of groups.entries()) {
    const conSuma = disputado(g);
    const humano = soloHumano(g);
    if (!humano) stats.grupos++;
    const { decisions, error, fallo, turno, ms } = outcomes[gi];
    const observada: EstadisticasResolutor | undefined = turno === undefined ? undefined : observadas[turno];
    const parDe = (d: ResolverDecision) => g.pairs.find((x) => x.txnId === d.txnId && x.eventId === d.eventId)!;
    let contrastarFactura: ReturnType<typeof crearContrasteFacturas> | undefined;
    const { aceptadas, rechazadas, porFactura } = verificarDecisiones(g, decisions, {
      disponible: (d) => !usedTx.has(d.txnId) && !usedEv.has(d.eventId),
      objetado: (d) => !!objecionFirme(g, parDe(d)),
      ...(facturas ? { factura: (d) => (contrastarFactura ??= crearContrasteFacturas(facturas, g))(d.txnId, d.eventId) } : {}),
    });
    stats.rechazadasIa += rechazadas.length;
    const emitidas = observada?.propuestas.emitidas ?? decisions.length;
    const { sinPar = 0, sinContraste = 0, confianzaInvalida = 0 } = observada?.propuestas ?? {};
    const investigacion: InvestigacionGrupo = { grupo: `E${gi + 1}`, txnIds: g.txns.map((t) => t.id), estado: humano ? "no-elegible" : "sin-ia" };
    if (turno !== undefined) {
      investigacion.estado = fallo ?? (emitidas ? "completada" : "abstencion");
      investigacion.propuestas = { ...(observada ? { emitidas, descartadas: { sinPar, sinContraste, confianzaInvalida } } : {}), entregadas: decisions.length, aceptadas: aceptadas.length, rechazadas: {} };
      for (const { motivo } of rechazadas) investigacion.propuestas.rechazadas[motivo] = (investigacion.propuestas.rechazadas[motivo] ?? 0) + 1;
      investigacion.duracionMs = observada?.duracionMs ?? Math.round(ms!);
      if (observada) {
        const { llamadas, herramientas, consultasRechazadas, facturaRelacionada, tokens, modelo, respaldo } = observada;
        Object.assign(investigacion, { llamadas, herramientas, consultasRechazadas, tokens: tokens ?? undefined, consumo: estadoConsumo(observada), modelo, respaldo });
        if (facturaRelacionada) investigacion.facturaRelacionada = { ...facturaRelacionada, aceptadas: porFactura.size };
      }
    }
    investigaciones.push(investigacion);
    for (const d of aceptadas) {
      const p = parDe(d);
      usedTx.add(d.txnId);
      usedEv.add(d.eventId);
      matches.push({ txnId: d.txnId, eventIds: [d.eventId], method: "llm", confidence: d.confidence, diferencia: p.diferencia, razones: [...p.razones, ...razonFactura(evById.get(d.eventId)!, porFactura.get(d)), `IA: ${d.razon}`] });
      stats.resueltosIa++;
      if (p.alias !== undefined) stats.porAlias++;
    }
    // Un movimiento que perdió todas sus facturas no tiene nada que revisar: lo evalúa el auditor.
    // Si le queda una suma desplazada, sigue en el grupo y `actualizarRevision` la recupera al final.
    const pendientes = g.pairs.filter((p) => !usedTx.has(p.txnId) && !usedEv.has(p.eventId));
    const desplazadas = g.txns.filter((t) => !usedTx.has(t.id)).flatMap((t) => desplazadasDe(t.id));
    const leftTx = g.txns.filter((t) => [...pendientes, ...desplazadas].some((p) => p.txnId === t.id));
    const leftEv = g.events.filter((e) => pendientes.some((p) => p.eventId === e.id));
    if (leftTx.length) {
      leftTx.forEach((t) => usedTx.add(t.id));
      leftEv.forEach((e) => usedEv.add(e.id));
      const firmes = pendientes.map((p) => objecionFirme(g, p));
      /** Primero lo que se sabe de estos movimientos; lo que filtró el resolutor solo se conoce por grupo. */
      const porQueNoSeResolvio = (): string => {
        const rechazo = (...motivos: MotivoRechazo[]) => rechazadas.some((r) => motivos.includes(r.motivo) && leftTx.some((t) => t.id === r.decision.txnId));
        if (rechazo("sin-evidencia", "contradiccion")) return "la descripción no trae evidencia que distinga la propuesta de la IA";
        if (rechazo("confianza") || confianzaInvalida) return "la IA no alcanzó la confianza mínima";
        if (rechazo("objetado")) return "la propuesta de la IA solo la puede confirmar una persona";
        if (rechazo("no-disponible")) return "la IA propuso una factura que ya se asignó";
        if (sinContraste) return "se descartó una propuesta de la IA que no se contrastó antes con los datos";
        if (sinPar || rechazadas.some((r) => r.motivo === "par-ajeno")) return "la IA propuso una opción que no pertenece a este empate";
        return emitidas ? "la IA no propuso una factura para estos movimientos" : "la IA respondió sin proponer ninguna factura";
      };
      const objetada = firmes.length && firmes.every((o) => o) ? (firmes.find((o) => o === "otra") ?? firmes[0]) : undefined;
      const motivo = conSuma
        ? "Otro movimiento también puede pagar estas facturas"
        : objetada
          ? MOTIVO_OBJECION[objetada]
          : resolver
            ? `Empate entre candidatos; ${fallo ? `el resolutor IA falló (${error})` : porQueNoSeResolvio()}`
            : "Empate entre candidatos con el mismo monto (IA no disponible)";
      /** Todas las opciones del movimiento se contradicen, o la que propuso la IA y ninguna otra tiene respaldo. */
      const contradiccionesDelTxn = (txnId: string): Contradiccion[] => {
        const suyas = pendientes.filter((p) => p.txnId === txnId);
        const cs = suyas.flatMap((p) => contradicciones.get(p)!);
        const propuesta = rechazadas.some((r) => r.motivo === "contradiccion" && r.decision.txnId === txnId);
        return suyas.every(contradicho) || (propuesta && !suyas.some((p) => contrastarPar(g, txnId, p.eventId)!.respaldado)) ? cs : [];
      };
      // Con sumas desplazadas, cada movimiento va en su grupo: al confirmar uno se sabe qué recupera el otro.
      for (const txnsGrupo of desplazadas.length ? leftTx.map((t) => [t]) : [leftTx]) {
        const suyo = ({ txnId }: { txnId: string }) => txnsGrupo.some((t) => t.id === txnId);
        const pares = pendientes.filter(suyo);
        const enContra = txnsGrupo.flatMap((t) => contradiccionesDelTxn(t.id));
        const vigentes = rechazadas.filter(({ decision: d }) => confianzaValida(d.confidence) && pares.some((p) => p.txnId === d.txnId && p.eventId === d.eventId));
        review.push({
          id: `rev-${txnsGrupo[0].id}`,
          motivo: enContra.length ? motivoContradiccion(enContra) : motivo,
          txnIds: txnsGrupo.map((t) => t.id),
          eventIds: leftEv.filter((e) => pares.some((p) => p.eventId === e.id)).map((e) => e.id),
          opcionesPorTxn: Object.fromEntries(txnsGrupo.map((t) => [t.id, pares.filter((p) => p.txnId === t.id).map((p) => [p.eventId])])),
          ...camposOpcionales([], desplazadas.filter(suyo), vigentes.map(({ decision: d, motivo: rechazo }) => ({ txnId: d.txnId, eventId: d.eventId, confianza: d.confidence, razon: d.razon, ...(rechazo === "sin-evidencia" || rechazo === "contradiccion" ? { sinEvidencia: true as const } : {}) }))),
        });
      }
    }
  }

  // La IA pudo asignar la factura preferida de una suma desplazada.
  const cola = actualizarRevision(review, { txns, events, matches, resueltos: [] }).review;
  stats.aRevision = cola.length;
  return { matches, review: cola, stats, investigaciones, resolucionMs };
}
