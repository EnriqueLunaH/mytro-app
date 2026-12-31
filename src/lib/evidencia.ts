// Evidencia verificable de que un movimiento paga una factura. La comparten las reglas del conciliador
// (`citaFolio`, `contradiccionesDe`) y el verificador de propuestas de cualquier resolutor (`contrastarPar`, `verificarDecisiones`).
//
// Solo se compara la descripción del banco con el folio, el concepto y el nombre de la contraparte del CFDI.
// La confianza y la razón del modelo, los ids, el orden de entrada, los saldos y las referencias bancarias sin
// relación con un folio no son evidencia.

import type { ResultadoFactura, SenalFactura } from "./facturas-relacionadas";
import { RUIDO_BANCARIO } from "./memoria";
import type { AmbiguousGroup, ResolverDecision } from "./reconcile";
import { palabras, PALABRAS_GENERICAS, PALABRAS_SERVICIO, palabrasNombre, STOPWORDS } from "./texto";
import type { BankTxn, PaymentEvent } from "./types";

export const RESOLVER_MIN_CONFIDENCE = 0.75;

export const MESES = ["ENERO", "FEBRERO", "MARZO", "ABRIL", "MAYO", "JUNIO", "JULIO", "AGOSTO", "SEPTIEMBRE", "OCTUBRE", "NOVIEMBRE", "DICIEMBRE"];
const MES = new Map([...MESES.flatMap((m): [string, string][] => [[m, m], [m.slice(0, 3), m]]), ["SEPT", "SEPTIEMBRE"]]);

/** Palabras con los meses completos: "NOV" y "noviembre" son la misma. */
export const normalizadas = (texto: string) => palabras(texto).map((p) => MES.get(p) ?? p);

const esDia = (p?: string) => !!p && /^\d{1,2}$/.test(p);
/** Posición de lo que precede a un mes, sin contar "DE": el 18 en "18 DE NOV". */
const antesDelMes = (ps: string[], i: number) => (ps[i - 1] === "DE" ? i - 2 : i - 1);

// ---------------------------------------------------------------------------
// Folios
// ---------------------------------------------------------------------------

const PALABRAS_FOLIO = new Set(["FACT", "FACTS", "FACTURA", "FACTURAS", "FAC", "FOLIO", "FOLIOS", "FOL", "CFDI"]);
/** Lo que puede ir entre "FACTURA" y su número. */
const ENLACES_FOLIO = new Set(["NO", "NUM", "NUMERO", "Y", "E", "DE"]);

/**
 * `documental`: el banco lo presenta como folio ("FACT 100", "FOLIO A100", "FACTURAS 099 Y 100").
 * `referencia`: un folio con letras aparece completo, pero sin ese vínculo ("REF A100", "TV 88231"). Puede ser
 * una clave del banco, así que no vale contra un nombre que lo contradice.
 */
export type CitaFolio = "documental" | "referencia";

const RFC = /^[A-ZN&]{3,4}\d{6}[A-Z0-9]{3}$/;
/** Letras sueltas que pueden ser la serie de un folio: "FACT A 100", "FACT TV 88231". */
const esSerie = (p: string) => /^[A-Z]{1,3}$/.test(p) && !MES.has(p) && !RUIDO_BANCARIO.has(p) && !(p.length > 1 && STOPWORDS.has(p));

/**
 * Lo que la descripción presenta como folio después de "FACT", "FOLIO"…, con la serie unida ("A-100" es "A100").
 * `abiertas` son las posiciones donde puede empezar un folio documental. Cualquier otra palabra ("REF", un mes)
 * cierra la lista: lo que sigue ya no es un folio.
 */
function leerCitas(desc: string[]): { citas: string[]; abiertas: Set<number> } {
  const citas: string[] = [];
  const abiertas = new Set<number>();
  let abierta = false;
  for (let i = 0; i < desc.length; i++) {
    const p = desc[i];
    const pegado = p.match(/^(?:FACTURAS?|FACT|FAC|FOLIO|CFDI)([A-Z]*\d.*)$/)?.[1];
    if (pegado) citas.push(pegado);
    if (pegado || PALABRAS_FOLIO.has(p)) {
      abierta = true;
      continue;
    }
    if (!abierta) continue;
    abiertas.add(i);
    if (ENLACES_FOLIO.has(p)) continue;
    if (/\d/.test(p) && !RFC.test(p)) citas.push(p);
    else if (esSerie(p) && /^\d+$/.test(desc[i + 1] ?? "")) citas.push(p + desc[++i]);
    else abierta = false;
  }
  return { citas, abiertas };
}

interface Folio {
  serie?: string;
  folio?: string;
}

/** Formas en que se puede escribir un folio, por palabras: "A100", la serie unida y el número solo. */
function formasFolio({ serie, folio }: Folio): string[][] {
  const partes = palabras(folio ?? "");
  const numeros = partes.join(" ").match(/\d+/g) ?? [];
  const formas = [partes, [partes.join("")], [palabras((serie ?? "") + (folio ?? "")).join("")]];
  // En "2026-0015" ningún número suelto es el folio.
  return numeros.length === 1 ? [...formas, [numeros[0]]] : formas;
}

/**
 * Cómo cita la descripción el folio de la factura, o null si no lo cita. Debe aparecer como palabra completa,
 * no dentro de una referencia más larga. Un número solo ("100") necesita el vínculo documental: en "REF 100" es
 * una referencia del banco y no acredita nada.
 */
export function citaFolio(ev: Folio, t: BankTxn): CitaFolio | null {
  if (!/\d{3}/.test(ev.folio ?? "")) return null;
  const desc = palabras(t.descripcion);
  const { citas, abiertas } = leerCitas(desc);
  const formas = formasFolio(ev);
  if (formas.some((forma) => citas.includes(forma.join("")))) return "documental";
  let cita: CitaFolio | null = null;
  for (const forma of formas)
    for (const i of desc.keys()) {
      if (!forma.every((p, k) => desc[i + k] === p)) continue;
      if (abiertas.has(i)) return "documental";
      if (!forma.every((p) => /^\d+$/.test(p))) cita = "referencia";
    }
  return cita;
}

// ---------------------------------------------------------------------------
// Señales de un par
// ---------------------------------------------------------------------------

/** `folio` y `referencia` son las dos formas de citar el folio (ver CitaFolio). */
export type TipoSenal = "folio" | "referencia" | "nombre" | "concepto";

export interface Senal {
  tipo: TipoSenal;
  /** Folio citado o palabra compartida, ya normalizada. */
  valor: string;
}

/**
 * Palabras que pueden distinguir un concepto. Quedan fuera los conectores y el vocabulario del banco, salvo los
 * meses. Un número solo cuenta junto a la palabra que lo acompaña ("LOCAL 14"), para no confundirlo con una
 * referencia. En la descripción, un mes junto a un día es la fecha de la operación y tampoco cuenta.
 */
function distintivasDe(texto: string, esDescripcion = false): string[] {
  const ps = normalizadas(texto);
  const util = (i: number): boolean => {
    const p = ps[i];
    if (!p || p.length < 3 || /\d/.test(p) || STOPWORDS.has(p)) return false;
    if (!MESES.includes(p)) return !RUIDO_BANCARIO.has(p);
    return !(esDescripcion && (esDia(ps[antesDelMes(ps, i)]) || esDia(ps[i + 1])));
  };
  return [...new Set(ps.flatMap((p, i) => (util(i) ? [p] : /\d/.test(p) && util(i - 1) ? [`${ps[i - 1]} ${p}`] : [])))];
}

/** `nombres`: palabras de las contrapartes del grupo. El banco las escribe por quién paga, no por el concepto. */
function senalesDe(ev: PaymentEvent, t: BankTxn, nombres: Set<string>): Senal[] {
  const cita = citaFolio(ev, t);
  const desc = new Set(palabras(t.descripcion));
  const enDescripcion = new Set(distintivasDe(t.descripcion, true));
  const nombre = palabrasNombre(ev.contraparteNombre).filter((p) => p.length >= 3 && !PALABRAS_GENERICAS.has(p) && !RUIDO_BANCARIO.has(p) && desc.has(p));
  // El concepto de un complemento lo redacta Mytro: no viene del CFDI.
  const concepto = ev.kind === "PAGO" ? [] : distintivasDe(ev.concepto).filter((p) => enDescripcion.has(p) && !nombres.has(p.split(" ")[0]));
  return [
    ...(cita ? [{ tipo: cita === "documental" ? ("folio" as const) : ("referencia" as const), valor: ev.folio! }] : []),
    ...[...new Set(nombre)].map((valor) => ({ tipo: "nombre" as const, valor })),
    ...concepto.map((valor) => ({ tipo: "concepto" as const, valor })),
  ];
}

// ---------------------------------------------------------------------------
// Contradicciones
// ---------------------------------------------------------------------------

/**
 * `folio`: el banco cita como documento un folio que no es de estas facturas. `periodo`: indica un mes del servicio
 * distinto al que dice el concepto de la factura.
 */
export interface Contradiccion {
  tipo: "folio" | "periodo";
  /** Lo que dice la descripción: "A999", "DICIEMBRE". */
  valor: string;
}

export const esAnio = (p?: string) => !!p && /^(19|20)\d\d$/.test(p);
const sinCeros = (folio: string) => folio.replace(/(\D|^)0+(?=\d)/g, "$1");

/** La descripción sin importes: en "FACTURA $1,000.00" no hay ningún folio. */
const sinImportes = (t: BankTxn) =>
  t.descripcion
    .replace(/\$\s*[\d.,]+|(?<![A-Z0-9])\d[\d,]*\.\d{2}(?!\d)/gi, " ")
    .replace(/(?<![A-Z0-9])\d{1,3}(,\d{3})+(?!\d)/gi, (n) => (Number(n.replace(/,/g, "")) === t.monto ? " " : n));

/** Folios documentales de la descripción que no son de estas facturas, y si falta por citar alguna de ellas. */
export function citasDeOtras(evs: PaymentEvent[], t: BankTxn): { ajenas: string[]; sinCitar: boolean } {
  // Un número corto, un año, el propio importe o una clave larga no bastan para afirmar que es otro folio.
  const citas = leerCitas(palabras(sinImportes(t))).citas.filter((c) => /\d{3}/.test(c) && c.length < 16 && !esAnio(c) && Number(c) !== t.monto);
  if (!citas.length) return { ajenas: [], sinCitar: false };

  /** Admite ceros a la izquierda, parte de un folio compuesto y una serie que el CFDI no trae. */
  const esDe = (cita: string, { serie, folio }: Folio) => {
    const numeros = (folio?.match(/\d{3,}/g) ?? []).filter((n) => !esAnio(n));
    const formas = [...formasFolio({ serie, folio }).map((forma) => forma.join("")), ...numeros].map(sinCeros);
    return formas.includes(sinCeros(cita)) || (!serie && /^\d+$/.test(folio ?? "") && formas.includes(sinCeros(cita.replace(/^[A-Z]+/, ""))));
  };
  const esUuid = (cita: string, ev: PaymentEvent) => cita.length >= 8 && [ev.sourceUuid, ...ev.cfdiUuids].some((uuid) => uuid.toUpperCase().split("-").includes(cita));
  /** Un complemento se puede pagar citando su folio o los de sus facturas. Si falta alguno, no se puede comparar. */
  const foliosDe = (ev: PaymentEvent): Folio[] | null => {
    const folios = ev.kind === "PAGO" ? (ev.foliosPagados ? [ev, ...ev.foliosPagados] : []) : [ev];
    return folios.length && folios.every((f) => f.folio) ? folios : null;
  };
  const citaA = (cita: string, ev: PaymentEvent) => esUuid(cita, ev) || !!foliosDe(ev)?.some((f) => esDe(cita, f));

  const sinCitar = evs.some((ev) => foliosDe(ev) && citaFolio(ev, t) !== "documental" && !citas.some((c) => citaA(c, ev)));
  return { ajenas: citas.filter((c) => !evs.some((ev) => citaA(c, ev))), sinCitar };
}

/** Folios documentales de otra factura si faltan por citar algunas de estas. */
function foliosAjenos(evs: PaymentEvent[], t: BankTxn): string[] {
  const { ajenas, sinCitar } = citasDeOtras(evs, t);
  return sinCitar ? ajenas : [];
}

interface Periodo {
  /** 0 a 11. */
  mes: number;
  anio?: string;
}

const mismoPeriodo = (a: Periodo, b: Periodo) => a.mes === b.mes && (!a.anio || !b.anio || a.anio === b.anio);

/** Mes de la palabra i. `fecha`: es parte de un día ("18 DE NOV"), no el final de un intervalo ("1 AL 30 DE NOV"). */
export function leerMes(ps: string[], i: number): (Periodo & { fecha: boolean }) | null {
  const mes = MESES.indexOf(ps[i]);
  if (mes < 0) return null;
  const dia = antesDelMes(ps, i);
  const anio = ps[/^DEL?$/.test(ps[i + 1] ?? "") ? i + 2 : i + 1];
  return { mes, fecha: (esDia(ps[dia]) && !/^AL?$/.test(ps[dia - 1] ?? "")) || esDia(ps[i + 1]), ...(esAnio(anio) ? { anio } : {}) };
}

/** Meses de `ps` en las posiciones dadas, con los que quedan en medio de un intervalo ("OCTUBRE A ENERO"). */
function conIntervalos(ps: string[], posiciones: number[]): Periodo[] {
  return posiciones.flatMap((i, k): Periodo[] => {
    const { mes, anio } = leerMes(ps, i)!;
    const siguiente = posiciones[k + 1];
    const intervalo = siguiente !== undefined && ps.slice(i + 1, siguiente).every((p) => /^(AL?|DEL?|\d+)$/.test(p));
    const pasos = intervalo ? (MESES.indexOf(ps[siguiente]) - mes + 12) % 12 : 0;
    return [{ mes, anio }, ...Array.from({ length: Math.max(0, pasos - 1) }, (_, n) => ({ mes: (mes + n + 1) % 12 }))];
  });
}

/**
 * Periodo que indica el concepto de la factura. Vacío si no lo dice, si solo trae la fecha de un día o si abarca
 * varios meses sin nombrarlos ("trimestre"). La fecha de emisión no se usa: no dice qué periodo se factura.
 */
function periodosDelConcepto(ev: PaymentEvent): Periodo[] {
  if (ev.kind === "PAGO") return [];
  const ps = normalizadas(ev.concepto);
  if (ps.some((p) => /MESTR|^ANUAL/.test(p))) return [];
  const posiciones = [...ps.keys()].filter((i) => leerMes(ps, i));
  return posiciones.some((i) => !leerMes(ps, i)!.fecha) ? conIntervalos(ps, posiciones) : [];
}

/** Presentan un periodo sin nombrar el servicio. */
const ANUNCIAN_PERIODO = new Set(["CONCEPTO", "MES", "PERIODO"]);
/** Pueden ir entre el servicio y su mes, igual que otro mes o el folio citado. */
export const ENLACES_PERIODO = new Set([...ENLACES_FOLIO, ...PALABRAS_FOLIO, ...MESES, "A", "AL", "DEL", "EL", "LA", "LOS", "LAS"]);

/**
 * Meses que la descripción liga a un servicio: "LICENCIAS DIC", "MES DE DICIEMBRE". Un mes suelto, después del
 * nombre o de una palabra del banco ("PAGO DIC"), o junto a un día puede ser la fecha del pago y no cuenta.
 */
function periodoAjeno(ev: PaymentEvent, t: BankTxn): string[] {
  const facturado = periodosDelConcepto(ev);
  if (!facturado.length) return [];
  const ps = normalizadas(t.descripcion);
  const nombre = new Set(normalizadas(ev.contraparteNombre));
  const propias = new Set(distintivasDe(ev.concepto).filter((p) => !MESES.includes(p)));
  const servicio = (i: number): string | undefined => {
    let j = i - 1;
    while (j >= 0 && (ENLACES_PERIODO.has(ps[j]) || /\d/.test(ps[j]))) j--;
    const p = ps[j];
    return p && !nombre.has(p) && (propias.has(p) || PALABRAS_SERVICIO.has(p) || ANUNCIAN_PERIODO.has(p)) ? p : undefined;
  };
  const ligados = [...ps.keys()].filter((i) => leerMes(ps, i)?.fecha === false && !nombre.has(ps[i]) && servicio(i));
  // Si la descripción dice el mes de este servicio, el de otro no importa.
  const suyos = ligados.filter((i) => propias.has(servicio(i)!));
  const posiciones = suyos.length ? suyos : ligados;
  if (conIntervalos(ps, posiciones).some((a) => facturado.some((b) => mismoPeriodo(a, b)))) return [];
  return posiciones.map((i) => [ps[i], leerMes(ps, i)!.anio].filter(Boolean).join(" "));
}

/**
 * Datos explícitos de la descripción que contradicen que el movimiento pague estas facturas (una, o las de una
 * suma). Vacío si no hay ninguno o si falta información para afirmarlo. Con alguna, decide una persona, por buena
 * que sea la demás evidencia; no convierte en mejor a ninguna otra alternativa.
 */
export function contradiccionesDe(evs: PaymentEvent[], t: BankTxn): Contradiccion[] {
  const unicos = (tipo: Contradiccion["tipo"], valores: string[]) => [...new Set(valores)].map((valor) => ({ tipo, valor }));
  return [...unicos("folio", foliosAjenos(evs, t)), ...unicos("periodo", evs.flatMap((ev) => periodoAjeno(ev, t)))];
}

// ---------------------------------------------------------------------------
// Contraste de un par con sus rivales
// ---------------------------------------------------------------------------

export interface Rival {
  txnId: string;
  eventId: string;
  senales: Senal[];
  /** La evidencia del par consultado es mejor que la de este rival. */
  superado: boolean;
}

export interface Contraste {
  /** Todo lo que la descripción comparte con la factura. */
  senales: Senal[];
  /** Las que separan al par de al menos un rival. */
  distintivas: Senal[];
  /** Pares del grupo con el mismo movimiento (otra factura) o la misma factura (otro movimiento). */
  rivales: Rival[];
  /** Datos que contradicen al par (ver contradiccionesDe). Ausente si no hay ninguno. */
  contradicciones?: Contradiccion[];
  /** Hay evidencia distintiva, supera a todos los rivales y nada la contradice: el par se puede confirmar sin una persona. */
  respaldado: boolean;
}

const esCita = (s: Senal) => s.tipo === "folio" || s.tipo === "referencia";
const documentales = (senales: Senal[]) => senales.filter((s) => s.tipo !== "nombre");
const nombradas = (senales: Senal[]) => senales.filter((s) => s.tipo === "nombre");
/** Citar el mismo folio con o sin la palabra "FACT" no distingue a un movimiento de otro. */
const clave = (s: Senal) => `${esCita(s) ? "cita" : s.tipo}|${s.valor}`;
const sinLasDe = (a: Senal[], b: Senal[]) => a.filter((s) => !b.some((o) => clave(o) === clave(s)));

/**
 * `a` tiene todo lo que tiene `b` y algo más. Si cada una tiene algo propio, los datos se contradicen y ninguna
 * gana, salvo un folio documental frente a palabras sueltas del concepto.
 */
function supera(a: Senal[], b: Senal[]): boolean {
  if (!sinLasDe(a, b).length) return false;
  const enContra = sinLasDe(b, a);
  return !enContra.length || (a.some((s) => s.tipo === "folio") && enContra.every((s) => s.tipo === "concepto"));
}

/**
 * Compara un par con sus rivales en los dos sentidos, solo con los datos del grupo. Devuelve null si el par no
 * está en el grupo. Es pura y su resultado no depende del orden de entrada.
 *
 * - Frente a otra factura del mismo movimiento cuentan el folio, el concepto y el nombre.
 * - Frente a otro movimiento de la misma factura cuentan el folio y el concepto: que el banco escriba el nombre
 *   más completo o agregue texto ("URGENTE") no dice cuál la paga. El nombre solo cuenta si el otro movimiento
 *   nombra a la contraparte de otra factura.
 *
 * En un empate simétrico los pares tienen las mismas señales, así que ninguno queda respaldado. Dos pares
 * respaldados nunca comparten movimiento ni factura, porque cada uno tendría que superar al otro.
 */
export function contrastarPar(grupo: AmbiguousGroup, txnId: string, eventId: string): Contraste | null {
  return crearContraste(grupo)(txnId, eventId);
}

/** `contrastarPar` para consultar muchos pares del mismo grupo, que no debe cambiar: lee las señales una sola vez. */
export function crearContraste(grupo: AmbiguousGroup): (txnId: string, eventId: string) => Contraste | null {
  const porPar = leerSenales(grupo);
  return (txnId, eventId) => contrastar(grupo, porPar, txnId, eventId);
}

type SenalesPorPar = Map<string, Senal[]>;
const clavePar = (p: { txnId: string; eventId: string }) => `${p.txnId}|${p.eventId}`;

/** Señales de todos los pares del grupo: se leen una vez aunque se contrasten muchas propuestas. */
function leerSenales(grupo: AmbiguousGroup): SenalesPorPar {
  const nombres = new Set(grupo.events.flatMap((ev) => normalizadas(ev.contraparteNombre)));
  const eventos = new Map(grupo.events.map((ev) => [ev.id, ev]));
  const txns = new Map(grupo.txns.map((t) => [t.id, t]));
  return new Map(grupo.pairs.map((p) => [clavePar(p), senalesDe(eventos.get(p.eventId)!, txns.get(p.txnId)!, nombres)]));
}

function contrastar(grupo: AmbiguousGroup, porPar: SenalesPorPar, txnId: string, eventId: string): Contraste | null {
  const senales = porPar.get(clavePar({ txnId, eventId }));
  if (!senales) return null;
  const distintivas = new Set<Senal>();
  const rivales = grupo.pairs
    .filter((p) => (p.txnId === txnId) !== (p.eventId === eventId))
    .sort((a, b) => Number(b.txnId === txnId) - Number(a.txnId === txnId) || (`${a.txnId}|${a.eventId}` < `${b.txnId}|${b.eventId}` ? -1 : 1))
    .map((p): Rival => {
      const suyas = porPar.get(clavePar(p))!;
      const mismoMovimiento = p.txnId === txnId;
      const [propias, ajenas] = mismoMovimiento ? [senales, suyas] : [documentales(senales), documentales(suyas)];
      sinLasDe(propias, ajenas).forEach((s) => distintivas.add(s));
      let superado = supera(propias, ajenas);
      if (!superado && !mismoMovimiento && !ajenas.length && !nombradas(suyas).length && nombradas(senales).length) {
        superado = grupo.pairs.some((q) => q.txnId === p.txnId && q.eventId !== eventId && nombradas(porPar.get(clavePar(q))!).length > 0);
        if (superado) nombradas(senales).forEach((s) => distintivas.add(s));
      }
      return { txnId: p.txnId, eventId: p.eventId, senales: suyas, superado };
    });
  if (!rivales.length) senales.forEach((s) => distintivas.add(s));
  const contradicciones = contradiccionesDe([grupo.events.find((ev) => ev.id === eventId)!], grupo.txns.find((t) => t.id === txnId)!);
  return {
    senales,
    distintivas: senales.filter((s) => distintivas.has(s)),
    rivales,
    ...(contradicciones.length ? { contradicciones } : {}),
    respaldado: !contradicciones.length && distintivas.size > 0 && rivales.every((r) => r.superado),
  };
}

// ---------------------------------------------------------------------------
// Verificación de las propuestas de un resolutor
// ---------------------------------------------------------------------------

/**
 * `par-ajeno`: no está en el grupo. `confianza`: menor al mínimo, mayor a 1 o no finita. `objetado`: solo lo puede
 * confirmar una persona. `contradiccion`: la descripción la contradice. `sin-evidencia`: los datos no lo distinguen de sus rivales. `no-disponible`: el
 * movimiento o la factura ya se asignó.
 */
export type MotivoRechazo = "par-ajeno" | "confianza" | "contradiccion" | "objetado" | "sin-evidencia" | "no-disponible";

export interface Verificacion {
  aceptadas: ResolverDecision[];
  rechazadas: { decision: ResolverDecision; motivo: MotivoRechazo }[];
  /** De las aceptadas, las que solo respalda la factura que liquida el complemento, con lo que se comprobó. */
  porFactura: Map<ResolverDecision, SenalFactura[]>;
}

export const confianzaValida = (c: number) => Number.isFinite(c) && c >= 0 && c <= 1;

/**
 * Separa las propuestas que se pueden aplicar de las que no. Cada una se contrasta con el grupo original, no con
 * lo que dejaron libre las anteriores, así que ninguna se acepta por descarte.
 *
 * `factura` vuelve a contrastar el par con la factura que liquida el complemento. Solo se usa si el resolutor la consultó
 * (`facturaConsultada`) y solo suple la falta de evidencia distintiva: no levanta ningún otro rechazo.
 */
export function verificarDecisiones(
  grupo: AmbiguousGroup,
  decisiones: ResolverDecision[],
  {
    disponible = () => true,
    objetado = () => false,
    factura,
  }: { disponible?: (d: ResolverDecision) => boolean; objetado?: (d: ResolverDecision) => boolean; factura?: (d: ResolverDecision) => ResultadoFactura } = {},
): Verificacion {
  const porPar = leerSenales(grupo);
  const aceptadas: ResolverDecision[] = [];
  const porFactura: Verificacion["porFactura"] = new Map();
  const rechazar = (d: ResolverDecision): MotivoRechazo | null => {
    const contraste = contrastar(grupo, porPar, d.txnId, d.eventId);
    if (!contraste) return "par-ajeno";
    if (!confianzaValida(d.confidence) || d.confidence < RESOLVER_MIN_CONFIDENCE) return "confianza";
    if (contraste.contradicciones) return "contradiccion";
    if (objetado(d)) return "objetado";
    if (!contraste.respaldado) {
      const relacionada = d.facturaConsultada === true ? factura?.(d) : undefined;
      if (relacionada?.estado !== "evidencia-distintiva") return "sin-evidencia";
      porFactura.set(d, relacionada.senales);
    }
    return !disponible(d) || aceptadas.some((a) => a.txnId === d.txnId || a.eventId === d.eventId) ? "no-disponible" : null;
  };
  const rechazadas: Verificacion["rechazadas"] = [];
  const peso = (d: ResolverDecision) => (confianzaValida(d.confidence) ? d.confidence : -1);
  for (const decision of [...decisiones].sort((a, b) => peso(b) - peso(a))) {
    const motivo = rechazar(decision);
    if (motivo) {
      rechazadas.push({ decision, motivo });
      porFactura.delete(decision);
    } else aceptadas.push(decision);
  }
  return { aceptadas, rechazadas, porFactura };
}
