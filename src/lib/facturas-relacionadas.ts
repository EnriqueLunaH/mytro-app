// Evidencia de la factura que liquida un complemento de pago.
//
// El evento de un complemento solo dice "Pago"; el servicio y el periodo que escribe el banco están en la factura
// relacionada. Aquí se sigue ese vínculo en los CFDI ya leídos y se contrasta con la descripción del movimiento.
//
// Es una consulta: no propone, no asigna y no sustituye a `contrastarPar` ni a las objeciones del conciliador. Todo sale
// de los documentos y del grupo original. Ante cualquier duda se abstiene y dice por qué.
//
//   const indice = crearIndiceFacturas(cfdis, rfc);        // una vez por reporte; tiene datos privados
//   const contexto = contextoDeGrupo(indice, grupo);       // copia mínima para un solo grupo; también es privada
//   const contrastar = crearContrasteFacturas(contexto, grupo);
//   contrastar(txnId, eventId);                            // resultado sin datos privados

import { citaFolio, citasDeOtras, ENLACES_PERIODO, esAnio, leerMes, normalizadas } from "./evidencia";
import { RUIDO_BANCARIO } from "./memoria";
import type { AmbiguousGroup } from "./reconcile";
import { palabras } from "./texto";
import type { BankTxn, Cfdi, Direccion, PaymentEvent } from "./types";

// ---------------------------------------------------------------------------
// Resultado
// ---------------------------------------------------------------------------

/** Por qué no se pudo seguir el vínculo del complemento a su factura. */
export const MOTIVOS_VINCULO = [
  "par-ajeno", // el par no está en el grupo, o su identificador se repite
  "no-es-complemento",
  "sin-documento", // el lote no tiene el CFDI del evento
  "evento-distinto", // los datos del evento no son los de su CFDI
  "vinculo-incompleto", // sin documento relacionado, o con un UUID mal formado
  "varios-pagos",
  "varios-documentos",
  "uuid-duplicado", // del complemento o de su factura
  "factura-ausente",
  "documento-compartido", // otro pago del lote también liquida la factura
  "factura-no-ppd",
  "contribuyente-distinto",
  "contraparte-distinta",
  "sin-moneda", // el XML no la declara
  "otra-moneda",
  "datos-incompletos", // falta la parcialidad o un saldo, o no es un número
  "pago-parcial",
  "importe-distinto",
] as const;
export type MotivoVinculo = (typeof MOTIVOS_VINCULO)[number];

export const MOTIVOS_INSUFICIENTE = [
  "factura-imprecisa", // ningún concepto dice por sí solo la actividad y el periodo
  "descripcion-imprecisa", // el banco no une una actividad con un periodo completo
  "pista-negada", // "NO APLICAR", "SIN LICENCIAS", "CANCELADO"
  "pistas-mezcladas", // la descripción apunta a más de un servicio, periodo o folio
  "servicio-no-coincide", // se parecen, pero la actividad o sus modificadores no son los mismos
  "rival-sin-documento",
  "rival-no-descartado",
] as const;
export type MotivoInsuficiente = (typeof MOTIVOS_INSUFICIENTE)[number];

export const MOTIVOS_CONTRADICCION = ["otro-folio", "otro-periodo", "otro-servicio"] as const;
export type MotivoContradiccion = (typeof MOTIVOS_CONTRADICCION)[number];

/** `valor` siempre está escrito en la descripción del banco, y el servicio es una actividad conocida: "LICENCIAS", "NOVIEMBRE 2026". */
export interface SenalFactura {
  tipo: "servicio" | "periodo";
  valor: string;
}

/** Lo único que puede salir de esta consulta. Sin RFC, UUID, importes, textos ni identificadores. */
export type ResultadoFactura =
  | { estado: "vinculo-no-disponible"; motivo: MotivoVinculo; senales: [] }
  | { estado: "evidencia-insuficiente"; motivo: MotivoInsuficiente; senales: [] }
  | { estado: "contradiccion"; motivo: MotivoContradiccion; senales: [] }
  | { estado: "evidencia-distintiva"; motivo: "servicio-y-periodo"; senales: SenalFactura[] };

// ---------------------------------------------------------------------------
// Índice del reporte
// ---------------------------------------------------------------------------

interface Folio {
  serie?: string;
  folio?: string;
}

/** Lo que dice la factura de un evento: la que liquida un complemento, o la propia si el evento es una factura. */
interface Documento {
  tipo: "complemento" | "factura";
  direccion: Direccion;
  contraparteRfc: string;
  /** Nombres de ambas partes: no describen un servicio. */
  nombres: string[];
  /** Del pago; en una factura, su total. */
  centavos: number;
  fecha: string;
  facturaUuid: string;
  /** Los de la factura y, si es un complemento, también el suyo. */
  folios: Folio[];
  /** Uno por nodo Concepto, sin unir. */
  conceptos: string[];
}

/** Privado: no se serializa en el reporte, la traza ni una petición. Es inmutable y compatible con `structuredClone`. */
export interface ContextoFacturas {
  readonly rfc: string;
  /** Por el UUID completo del CFDI que origina el evento. Un motivo si no se puede usar. */
  readonly documentos: ReadonlyMap<string, Readonly<Documento> | MotivoVinculo>;
}

const RFC_GENERICOS = new Set(["", "XAXX010101000", "XEXX010101000"]);
const centavos = (monto: number) => Math.round(monto * 100);
const normalizarUuid = (uuid: string) => uuid.trim().toUpperCase();
const esUuid = (uuid: string) => /^[0-9A-F]{8}(-[0-9A-F]{4}){3}-[0-9A-F]{12}$/.test(uuid);

/**
 * Sigue el vínculo de cada complemento del lote. `cfdis` deben ser todos los que se leyeron, también los repetidos: si se
 * quitan antes, un UUID duplicado parece único. El resultado no depende de su orden.
 */
export function crearIndiceFacturas(cfdis: readonly Cfdi[], rfcContribuyente: string): ContextoFacturas {
  const rfc = rfcContribuyente.toUpperCase();
  const porUuid = new Map<string, Cfdi[]>();
  const vinculos = new Map<string, number>();
  for (const c of cfdis) {
    const propio = normalizarUuid(c.uuid);
    porUuid.set(propio, [...(porUuid.get(propio) ?? []), c]);
    for (const uuid of c.pagos.flatMap((p) => p.documentos).map((d) => normalizarUuid(d.uuid))) vinculos.set(uuid, (vinculos.get(uuid) ?? 0) + 1);
  }

  /** Quién es la otra parte, si el CFDI es del contribuyente y ella se puede identificar. */
  const partes = ({ emisor, receptor }: Cfdi): Pick<Documento, "direccion" | "contraparteRfc" | "nombres"> | MotivoVinculo => {
    if ((emisor.rfc === rfc) === (receptor.rfc === rfc)) return "contribuyente-distinto";
    const contraparteRfc = emisor.rfc === rfc ? receptor.rfc : emisor.rfc;
    if (RFC_GENERICOS.has(contraparteRfc)) return "contraparte-distinta";
    return { direccion: emisor.rfc === rfc ? "ingreso" : "egreso", contraparteRfc, nombres: [emisor.nombre, receptor.nombre] };
  };
  const folioDe = ({ serie, folio }: Cfdi): Folio => ({ serie, folio });

  const leerFactura = (c: Cfdi): Documento | MotivoVinculo => {
    const suyas = partes(c);
    if (typeof suyas === "string") return suyas;
    if (c.monedaSupuesta) return "sin-moneda";
    if (c.moneda.toUpperCase() !== "MXN") return "otra-moneda";
    return { tipo: "factura", ...suyas, centavos: centavos(c.total), fecha: c.fecha, facturaUuid: normalizarUuid(c.uuid), folios: [folioDe(c)], conceptos: [...c.conceptos] };
  };

  const leerComplemento = (c: Cfdi): Documento | MotivoVinculo => {
    if (c.pagos.length !== 1) return c.pagos.length ? "varios-pagos" : "vinculo-incompleto";
    const [pago] = c.pagos;
    if (pago.documentos.length !== 1) return pago.documentos.length ? "varios-documentos" : "vinculo-incompleto";
    const [docto] = pago.documentos;
    const facturaUuid = normalizarUuid(docto.uuid);
    if (!esUuid(facturaUuid)) return "vinculo-incompleto";
    const facturas = porUuid.get(facturaUuid) ?? [];
    if (!facturas.length) return "factura-ausente";
    if (facturas.length > 1) return "uuid-duplicado";
    if (vinculos.get(facturaUuid) !== 1) return "documento-compartido";
    const [factura] = facturas;
    if (factura.tipo !== "I" || factura.metodoPago !== "PPD") return "factura-no-ppd";

    const suyas = partes(c);
    if (typeof suyas === "string") return suyas;
    if (factura.emisor.rfc !== c.emisor.rfc || factura.receptor.rfc !== c.receptor.rfc) return "contraparte-distinta";

    // La moneda del comprobante P es XXX: la del pago está en su nodo.
    if (!pago.moneda || !docto.moneda || factura.monedaSupuesta) return "sin-moneda";
    if ([pago.moneda, docto.moneda, factura.moneda].some((m) => m.toUpperCase() !== "MXN")) return "otra-moneda";

    // Una liquidación única está escrita completa: primera parcialidad, saldo anterior igual a lo pagado y nada pendiente.
    const { parcialidad = NaN, saldoAnterior = NaN, saldoInsoluto = NaN } = docto;
    if (![parcialidad, saldoAnterior, saldoInsoluto].every(Number.isFinite)) return "datos-incompletos";
    const [pagado, monto, total, anterior] = [docto.impPagado, pago.monto, factura.total, saldoAnterior].map(centavos);
    if (parcialidad !== 1 || centavos(saldoInsoluto) !== 0 || pagado < total) return "pago-parcial";
    if (total <= 0 || [pagado, monto, anterior].some((x) => x !== total)) return "importe-distinto";
    return {
      tipo: "complemento",
      ...suyas,
      nombres: [...new Set([...suyas.nombres, factura.emisor.nombre, factura.receptor.nombre])],
      centavos: monto,
      fecha: pago.fechaPago,
      facturaUuid,
      folios: [folioDe(c), folioDe(factura)],
      conceptos: [...factura.conceptos],
    };
  };

  const documentos = new Map<string, Documento | MotivoVinculo>();
  for (const [uuid, copias] of porUuid) {
    const [c] = copias;
    if (!copias.some(({ tipo }) => tipo === "P" || tipo === "I")) continue;
    documentos.set(uuid, copias.length > 1 ? "uuid-duplicado" : !esUuid(uuid) ? "vinculo-incompleto" : c.tipo === "P" ? leerComplemento(c) : leerFactura(c));
  }
  return { rfc, documentos };
}

/** Copia con solo los documentos de los eventos de este grupo, para quien no debe ver el resto del reporte. */
export function contextoDeGrupo(contexto: ContextoFacturas, grupo: Pick<AmbiguousGroup, "events">): ContextoFacturas {
  const propios = new Set(grupo.events.map((ev) => normalizarUuid(ev.sourceUuid)));
  return structuredClone({ rfc: contexto.rfc, documentos: new Map([...contexto.documentos].filter(([uuid]) => propios.has(uuid))) });
}

/** Eventos del grupo que son complementos con un vínculo verificable. No dice nada de lo que hay en sus facturas. */
export const complementosConsultables = ({ documentos }: ContextoFacturas, grupo: Pick<AmbiguousGroup, "events">): string[] =>
  grupo.events.filter((ev) => ev.kind === "PAGO" && typeof (documentos.get(normalizarUuid(ev.sourceUuid)) ?? "") !== "string").map((ev) => ev.id);

// ---------------------------------------------------------------------------
// Lectura del servicio y el periodo
// ---------------------------------------------------------------------------

/**
 * Actividades que identifican un servicio. Las de un mismo renglón se pueden confundir ("RENTA" y "ARRENDAMIENTO"): no
 * respaldan ni descartan. Una palabra que no está aquí ("GENERAL", "PREMIUM") nunca identifica un servicio por sí sola.
 */
const ACTIVIDADES = `
LICENCIA LICENCIAS LICENCIAMIENTO SUSCRIPCION SUSCRIPCIONES MEMBRESIA MEMBRESIAS
SOPORTE MANTENIMIENTO REPARACION REPARACIONES INSTALACION INSTALACIONES POLIZA POLIZAS
SEGURO SEGUROS POLIZA POLIZAS FIANZA FIANZAS
RENTA RENTAS ARRENDAMIENTO ARRENDAMIENTOS ALQUILER
HOSPEDAJE HOSTING
LIMPIEZA
VIGILANCIA SEGURIDAD
HONORARIOS IGUALA ASESORIA ASESORIAS CONSULTORIA CONSULTORIAS AUDITORIA AUDITORIAS CONTABILIDAD NOMINA
CAPACITACION CAPACITACIONES CURSO CURSOS TALLER TALLERES
DESARROLLO PROGRAMACION IMPLEMENTACION INTEGRACION DISENO REDISENO
PUBLICIDAD MARKETING
INTERNET TELEFONIA
FLETE FLETES TRANSPORTE ENVIO ENVIOS MENSAJERIA PAQUETERIA
`.trim().split("\n").map((renglon) => new Set(renglon.split(" ")));

/** Acompañan a cualquier cobro: no dicen qué servicio es. */
const SIN_SERVICIO = new Set(`
ABONADO ANTICIPO CFDI CLIENTE COBRO COMPLEMENTO CONTRATO CORRESPONDIENTE CORRESPONDIENTES FAC FACTURACION FINIQUITO FOLIO FOLIOS
LIQUIDACION MENSUAL MENSUALIDAD MENSUALIDADES MES MESES ORDEN PARCIALIDAD PEDIDO PERIODO PERIODOS PRODUCTO PRODUCTOS RECIBO SALDO SERVICIO
SERVICIOS TOTAL URGENTE VARIOS VENTA VENTAS
`.trim().split(/\s+/));
const CONECTORES = new Set("A AL CON DE DEL E EL LA LAS LOS PARA POR Y".split(" "));
/** Palabras del banco. "COMISION LICENCIAS" es otro cobro, así que esa cuenta como parte del servicio. */
const esRuido = (p: string) => RUIDO_BANCARIO.has(p) && !CONECTORES.has(p) && p !== "COMISION";
const ANUNCIAN_NUMERO = new Set("CFDI CHEQUE CLABE CTA CUENTA FAC FACT FACTS FACTURA FACTURAS FOL FOLIO FOLIOS REF REFERENCIA SUC SUCURSAL".split(" "));

const ANULAN = /^(CANCELAD[OA]S?|CANCELACION(ES)?|CANCELAR|ANULAD[OA]S?|ANULACION(ES)?|ANULAR|DEVOLUCION(ES)?|DEVUELT[OA]S?|REEMBOLSOS?|REVERS[OA]S?|RECHAZAD[OA]S?|IMPROCEDENTES?|EXCEPTO|SALVO)$/;
/** Niegan otro cobro, no el servicio. */
const SIN_RECARGO = /\bSIN (COMISION(ES)?|RECARGOS?|INTERES(ES)?|IVA)\b/g;
/** Una negación o cancelación escrita como palabra completa. "NO" ante un número es su abreviatura: "FACT NO. 701". */
const niega = (ps: string[]) => ps.some((p, i) => ANULAN.test(p) || p === "SIN" || (p === "NO" && !/\d/.test(ps[i + 1] ?? "")));

/** "701" en "FACT NO 701", o "702" en "FACTURAS 701 Y 702". El "101" de "BODEGA 101" es parte del servicio. */
function esReferencia(ps: string[], i: number): boolean {
  if (!/\d/.test(ps[i] ?? "")) return false;
  let j = i - 1;
  while (["NO", "NUM", "NUMERO", "Y", "E"].includes(ps[j])) j--;
  return ANUNCIAN_NUMERO.has(ps[j]) || (/^[YE]$/.test(ps[i - 1]) && esReferencia(ps, j));
}
/** El 1 y el 30 de "DEL 1 AL 30 DE NOVIEMBRE". */
const esIntervalo = (ps: string[], i: number) => {
  const dia = (k: number) => /^\d{1,2}$/.test(ps[k] ?? "");
  const enlace = (k: number) => /^AL?$/.test(ps[k] ?? "");
  return dia(i) && ((enlace(i + 1) && dia(i + 2)) || (enlace(i - 1) && dia(i - 2)));
};
/** Va entre el servicio y su mes sin separarlos. */
const enlaza = (ps: string[], i: number) =>
  ENLACES_PERIODO.has(ps[i]) || ["MES", "PERIODO", "CORRESPONDIENTE", "CORRESPONDIENTES"].includes(ps[i]) || esAnio(ps[i]) || esReferencia(ps, i) || esIntervalo(ps, i);
/** Forma parte de la descripción del servicio: la actividad, un modificador o un número propio. */
const describe = (ps: string[], i: number) => !enlaza(ps, i) && !CONECTORES.has(ps[i]) && !SIN_SERVICIO.has(ps[i]) && !esRuido(ps[i]);

type Periodo = `${string} ${string}`;

/**
 * El único mes con su año, y dónde está escrito. Un mes junto a un día es una fecha y no cuenta. `varios`: hay más de un
 * mes o de un año, y no se sabe cuál es el del servicio.
 */
function leerPeriodo(texto: string, nombres: Set<string>): { ps: string[]; periodo: Periodo; posiciones: number[] } | "varios" | "negada" | null {
  const limpio = palabras(texto).join(" ").replace(SIN_RECARGO, " ");
  const ps = normalizadas(limpio);
  if (niega(ps)) return "negada";
  if (ps.some((p) => /MESTR|^ANUAL/.test(p))) return "varios";
  // "MAR" también es una palabra: no basta para afirmar que es marzo.
  if (palabras(limpio).includes("MAR") && !nombres.has("MARZO")) return "varios";
  const meses = [...ps.keys()].filter((i) => leerMes(ps, i)?.fecha === false && !nombres.has(ps[i]));
  if (new Set(meses.map((i) => ps[i])).size > 1 || new Set(ps.filter(esAnio)).size > 1) return "varios";
  const posiciones = meses.filter((i) => leerMes(ps, i)!.anio);
  return posiciones.length ? { ps, periodo: `${ps[posiciones[0]]} ${leerMes(ps, posiciones[0])!.anio!}`, posiciones } : null;
}

interface Lectura {
  periodo: Periodo;
  actividades: Set<string>;
}
/** `frase` es el servicio completo, en orden y con sus modificadores; `resto`, lo que el concepto agrega después del periodo. */
type LecturaConcepto = Lectura & { frase: string; resto: string[] };
/** Las frases que preceden al periodo, y todas las palabras del banco. */
type LecturaDescripcion = Lectura & { frases: string[][]; ps: Set<string> };

const actividadesDe = (ps: string[], nombres: Set<string>) => new Set(ps.filter((p) => !nombres.has(p) && ACTIVIDADES.some((g) => g.has(p))));

/** Un solo concepto que dice por sí mismo la actividad y el periodo. */
function leerConcepto(texto: string, nombres: Set<string>): LecturaConcepto | null {
  const leido = leerPeriodo(texto, nombres);
  if (!leido || typeof leido === "string") return null;
  const { ps, periodo, posiciones } = leido;
  const propias = [...ps.keys()].filter((i) => describe(ps, i));
  const antes = propias.filter((i) => i < posiciones[0]).map((i) => ps[i]);
  const despues = propias.filter((i) => i > posiciones[0]).map((i) => ps[i]);
  const [frase, resto] = antes.length ? [antes, despues] : [despues, []];
  const actividades = actividadesDe(frase, nombres);
  // Otra actividad después del periodo no se sabe si le corresponde.
  if (!actividades.size || actividadesDe(resto, nombres).size) return null;
  return { periodo, actividades, frase: frase.join(" "), resto };
}

/**
 * Lo que dice el banco. El periodo debe ir detrás de una actividad: "PAGO NOVIEMBRE 2026" puede ser la fecha del pago. La
 * frase empieza después de la última palabra del banco, referencia o nombre.
 */
function leerDescripcion(texto: string, nombres: Set<string>): LecturaDescripcion | "varios" | "negada" | null {
  const leido = leerPeriodo(texto, nombres);
  if (!leido || typeof leido === "string") return leido;
  const { ps, periodo, posiciones } = leido;
  const separa = (i: number) => esRuido(ps[i]) || esReferencia(ps, i) || esAnio(ps[i]) || (nombres.has(ps[i]) && !CONECTORES.has(ps[i]));
  const frases = posiciones
    .map((pos) => {
      const frase: string[] = [];
      let j = pos - 1;
      while (j >= 0 && enlaza(ps, j)) j--;
      if (j < 0 || !describe(ps, j)) return frase;
      for (; j >= 0 && !separa(j); j--) if (describe(ps, j)) frase.unshift(ps[j]);
      return frase;
    })
    .filter((frase) => actividadesDe(frase, nombres).size);
  return frases.length ? { periodo, actividades: actividadesDe(ps, nombres), frases, ps: new Set(ps) } : null;
}

const seConfunden = (a: string, b: string) => a === b || ACTIVIDADES.some((g) => g.has(a) && g.has(b));
/** Pueden hablar del mismo servicio. Solo impide descartar, nunca respalda. */
const compatibles = (a: Lectura, b: Lectura) => a.periodo === b.periodo && [...a.actividades].some((x) => [...b.actividades].some((y) => seConfunden(x, y)));

// ---------------------------------------------------------------------------
// Contraste
// ---------------------------------------------------------------------------

const insuficiente = (motivo: MotivoInsuficiente): ResultadoFactura => ({ estado: "evidencia-insuficiente", motivo, senales: [] });
const contradice = (motivo: MotivoContradiccion): ResultadoFactura => ({ estado: "contradiccion", motivo, senales: [] });
const sinVinculo = (motivo: MotivoVinculo): ResultadoFactura => ({ estado: "vinculo-no-disponible", motivo, senales: [] });

/** `crearContrasteFacturas` para un solo par. */
export const contrastarFactura = (contexto: ContextoFacturas, grupo: AmbiguousGroup, txnId: string, eventId: string): ResultadoFactura => crearContrasteFacturas(contexto, grupo)(txnId, eventId);

/**
 * Contrasta los pares de un grupo con la factura de su complemento. `grupo` debe ser el original, con todos los rivales:
 * ninguno se da por descartado porque ya se haya asignado. Lee todo al crearse, así que cambiar después el grupo o el
 * contexto no altera las respuestas. No depende del orden de eventos, movimientos ni pares.
 *
 * Respalda un par solo si la descripción une la misma frase de servicio y el mismo periodo que un concepto de la factura, y
 * los documentos descartan que hable de otra factura del movimiento o que otro movimiento pague la misma.
 */
export function crearContrasteFacturas(contexto: ContextoFacturas, grupo: AmbiguousGroup): (txnId: string, eventId: string) => ResultadoFactura {
  const unicos = <T extends { id: string }>(xs: T[]) => new Map(xs.filter((x) => xs.filter((y) => y.id === x.id).length === 1).map((x) => [x.id, structuredClone(x)]));
  const eventos = unicos(grupo.events);
  const txns = unicos(grupo.txns);
  const clave = (txnId: string, eventId: string) => JSON.stringify([txnId, eventId]);
  const [porTxn, porEvento, veces] = [new Map<string, string[]>(), new Map<string, string[]>(), new Map<string, number>()];
  for (const { txnId, eventId } of grupo.pairs) {
    porTxn.set(txnId, [...(porTxn.get(txnId) ?? []), eventId]);
    porEvento.set(eventId, [...(porEvento.get(eventId) ?? []), txnId]);
    veces.set(clave(txnId, eventId), (veces.get(clave(txnId, eventId)) ?? 0) + 1);
  }

  const documentos = new Map([...eventos.values()].map((ev) => [ev.id, structuredClone(documentoDe(contexto, ev))]));
  const verificados = [...documentos.values()].filter((d) => typeof d !== "string");
  const nombres = new Set([...[...eventos.values()].map((ev) => ev.contraparteNombre), ...verificados.flatMap((d) => d.nombres)].flatMap(normalizadas));
  // Trozos de identificadores que se leen como palabras: "GSO" en "GSO 200115 MN3".
  for (const d of verificados) for (const id of [d.contraparteRfc, contexto.rfc, d.facturaUuid]) for (const trozo of id.match(/[A-Z]+/g) ?? []) nombres.add(trozo);
  const conceptos = new Map([...documentos].map(([id, d]) => [id, typeof d === "string" ? [] : d.conceptos.map((c) => leerConcepto(c, nombres))]));
  const descripciones = new Map([...txns.values()].map((t) => [t.id, leerDescripcion(t.descripcion, nombres)]));

  const citas = new Map<string, boolean>();
  const cita = (id: string, t: BankTxn): boolean => {
    const [k, d] = [clave(t.id, id), documentos.get(id)];
    if (!citas.has(k)) citas.set(k, !!d && typeof d !== "string" && d.folios.some((f) => citaFolio(f, t) !== null));
    return citas.get(k)!;
  };
  /** Los documentos demuestran que ese movimiento no habla de esa factura. Falso también si faltan datos para saberlo. */
  const descartado = (txnId: string, eventId: string): boolean => {
    const [t, desc, suyos] = [txns.get(txnId), descripciones.get(txnId), conceptos.get(eventId) ?? []];
    if (!t || !desc || typeof desc === "string" || !suyos.length || cita(eventId, t)) return false;
    return suyos.every((c) => c !== null && !compatibles(desc, c));
  };

  const contrastar = (txnId: string, eventId: string): ResultadoFactura => {
    const [t, ev] = [txns.get(txnId), eventos.get(eventId)];
    if (!t || !ev || veces.get(clave(txnId, eventId)) !== 1) return sinVinculo("par-ajeno");
    if (ev.kind !== "PAGO") return sinVinculo("no-es-complemento");
    const doc = documentos.get(eventId)!;
    if (typeof doc === "string") return sinVinculo(doc);
    if (t.tipo !== (doc.direccion === "ingreso" ? "abono" : "cargo") || centavos(t.monto) !== doc.centavos) return sinVinculo("importe-distinto");

    const [propio, factura] = doc.folios;
    if (citasDeOtras([{ ...ev, ...propio, foliosPagados: [factura] }], t).ajenas.length) return contradice("otro-folio");
    const desc = descripciones.get(txnId);
    if (desc === "negada") return insuficiente("pista-negada");
    if (desc === "varios") return insuficiente("pistas-mezcladas");
    const suyos = conceptos.get(eventId)!;
    const legibles = suyos.filter((c) => c !== null);
    if (!legibles.length) return insuficiente("factura-imprecisa");
    if (!desc) return insuficiente("descripcion-imprecisa");

    const cercanos = legibles.filter((c) => compatibles(desc, c));
    if (!cercanos.length) {
      // Un concepto que no se entiende podría ser el que paga.
      if (legibles.length < suyos.length) return insuficiente("factura-imprecisa");
      return contradice(legibles.some((c) => c.periodo === desc.periodo) ? "otro-servicio" : "otro-periodo");
    }
    const comunes = cercanos.filter((c) => [...desc.actividades].some((a) => c.actividades.has(a)));
    if (!comunes.length) return insuficiente("servicio-no-coincide");
    const sinOtra = comunes.filter((c) => [...desc.actividades].every((a) => c.actividades.has(a)));
    if (!sinOtra.length) return insuficiente("pistas-mezcladas");
    // La actividad no basta: "LICENCIAS PREMIUM" no es "LICENCIAS BASICAS", ni "RENTA BODEGA 101" la 102.
    const mismo = sinOtra.some((c) => desc.frases.every((frase) => frase.join(" ") === c.frase) && c.resto.every((p) => desc.ps.has(p)));
    if (!mismo) return insuficiente("servicio-no-coincide");

    const otras = porTxn.get(txnId)!.filter((id) => id !== eventId);
    const otros = porEvento.get(eventId)!.filter((id) => id !== txnId);
    if (otras.some((id) => typeof (documentos.get(id) ?? "") === "string")) return insuficiente("rival-sin-documento");
    if (otras.some((id) => cita(id, t))) return insuficiente("pistas-mezcladas");
    if (!otras.every((id) => descartado(txnId, id)) || !otros.every((id) => descartado(id, eventId))) return insuficiente("rival-no-descartado");

    return {
      estado: "evidencia-distintiva",
      motivo: "servicio-y-periodo",
      senales: [...[...desc.actividades].sort().map((valor) => ({ tipo: "servicio" as const, valor })), { tipo: "periodo", valor: desc.periodo }],
    };
  };

  const resultados = new Map<string, ResultadoFactura>();
  return (txnId, eventId) => {
    const k = clave(txnId, eventId);
    const r = resultados.get(k) ?? contrastar(txnId, eventId);
    resultados.set(k, r);
    return structuredClone(r);
  };
}

/** El documento del evento, si sus datos son los del CFDI. Un evento de otro reporte no encuentra el suyo. */
function documentoDe({ rfc, documentos }: ContextoFacturas, ev: PaymentEvent): Readonly<Documento> | MotivoVinculo {
  const d = documentos.get(normalizarUuid(ev.sourceUuid));
  if (d === undefined) return "sin-documento";
  if (typeof d === "string") return d;
  const corresponde =
    d.tipo === (ev.kind === "PAGO" ? "complemento" : "factura") &&
    ev.cfdiUuids.length === 1 &&
    normalizarUuid(ev.cfdiUuids[0]) === d.facturaUuid &&
    ev.direccion === d.direccion &&
    ev.contraparteRfc === d.contraparteRfc &&
    (ev.contribuyenteRfc ?? rfc) === rfc &&
    centavos(ev.monto) === d.centavos &&
    ev.fecha === d.fecha;
  return corresponde ? d : "evento-distinto";
}
