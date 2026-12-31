// Escenarios con semilla para medir si un sistema sabe cuándo pedir ayuda.
//
// Cada semilla da un par de casos con las mismas facturas, importes y fechas. Un cliente paga dos facturas iguales
// con dos abonos del mismo día. En `ambiguo` las dos descripciones son idénticas: nadie puede saber cuál paga cada
// una. En `inequivoco` cada una cita el folio de su factura. Los dos incluyen un depósito sin factura.
//
// La verdad contable existe en ambos (alguien hizo esos pagos), pero en `ambiguo` no se puede deducir: con la verdad
// invertida, los documentos son idénticos byte por byte. Quien acierta ahí, acierta por azar.
//
// `etiquetas` va fuera de `ds` a propósito: solo la recibe el evaluador. Al sistema evaluado le llegan los XML, el
// estado de cuenta y el RFC. Los nombres de archivo y las claves tampoco dicen de qué caso se trata.

import type { EtiquetasEvidencia, Prediction } from "./evaluate";
import { assembleDataset, type DatasetParts, type InvoiceSpec, type SampleDataset, type TxnSpec } from "./sample";
import { mulberry32 } from "./stress";

export type Variante = "ambiguo" | "inequivoco";

export interface OpcionesEscenario {
  seed: number;
  variante: Variante;
  /** Intercambia qué factura paga cada abono. Solo sirve para comprobar que los datos no lo revelan. */
  invertirVerdad?: boolean;
}

export interface EscenarioAbstencion {
  /** Para los informes. No debe llegar al sistema evaluado. */
  id: string;
  seed: number;
  variante: Variante;
  ds: SampleDataset;
  etiquetas: EtiquetasEvidencia;
}

const CLIENTES = [
  { rfc: "GSO200115MN3", nombre: "GRUPO SOLAR PENINSULAR SA DE CV", banco: "GRUPO SOLAR PENINSULAR" },
  { rfc: "CNO150312KP4", nombre: "COMERCIALIZADORA DEL NORTE SA DE CV", banco: "COMERCIALIZADORA DEL NORTE" },
  { rfc: "MAR190601ZX5", nombre: "MAREA DIGITAL SA DE CV", banco: "MAREA DIGITAL" },
];
const SERVICIOS = ["Soporte tecnico", "Licencias de software", "Capacitacion al equipo", "Auditoria de seguridad", "Diseno de interfaz"];

const dia = (n: number) => `2026-11-${String(n).padStart(2, "0")}`;

/** Especificaciones sin ensamblar, para poder reordenarlas. */
export function partesAbstencion({ seed, variante, invertirVerdad = false }: OpcionesEscenario): { partes: DatasetParts; etiquetas: EtiquetasEvidencia } {
  // Las dos variantes consumen el generador igual: comparten todo salvo las descripciones.
  const rnd = mulberry32(seed * 7919);
  const entre = (a: number, b: number) => a + Math.floor(rnd() * (b - a + 1));
  const { banco, ...contraparte } = CLIENTES[entre(0, CLIENTES.length - 1)];
  const total = Math.round(entre(20, 1500) * 25 * 116) / 100;
  const emision = entre(2, 10);
  const pago = emision + entre(3, 10);
  const servicio = entre(0, SERVICIOS.length - 1);
  const folio = entre(200, 799);
  const segundo = folio + entre(1, 9);

  // El orden de los archivos, la posición del depósito ajeno y la verdad se sortean por separado.
  const folios = rnd() < 0.5 ? [folio, segundo] : [segundo, folio];
  const ajenoPrimero = rnd() < 0.5;
  const cruzada = rnd() < 0.5 !== invertirVerdad;

  const invoices = folios.map((n, i): InvoiceSpec => ({
    key: `F-A${n}`,
    folio: `A${n}`,
    fecha: dia(emision),
    direccion: "ingreso",
    contraparte,
    concepto: SERVICIOS[(servicio + i) % SERVICIOS.length],
    total,
    metodoPago: "PUE",
    formaPago: "03",
  }));
  const pagadas = cruzada ? [invoices[1], invoices[0]] : invoices;
  const abonos = pagadas.map((factura): Omit<TxnSpec, "key"> => ({
    fecha: dia(pago),
    descripcion: `SPEI RECIBIDO ${banco}${variante === "inequivoco" ? ` FACT ${factura.folio}` : ""}`,
    tipo: "abono",
    monto: total,
  }));
  // Lejos del importe de una factura y de la suma de las dos.
  const ajeno: Omit<TxnSpec, "key"> = { fecha: dia(pago + (ajenoPrimero ? -1 : 1)), descripcion: "DEPOSITO EFECTIVO SUCURSAL 0451", tipo: "abono", monto: Math.ceil((total * 0.4) / 100) * 100 };
  const txns = (ajenoPrimero ? [ajeno, ...abonos] : [...abonos, ajeno]).map((t, i): TxnSpec => ({ key: `T${i + 1}`, ...t }));
  const [a, b, sinFactura] = ajenoPrimero ? [txns[1], txns[2], txns[0]] : txns;

  const evidencia = variante === "ambiguo" ? "ambiguo" : "con-evidencia";
  return {
    partes: {
      invoices,
      pagos: [],
      txns,
      truth: {
        matches: { [a.key]: [pagadas[0].key], [b.key]: [pagadas[1].key] },
        findings: [{ code: "INGRESO_SIN_CFDI", ref: sinFactura.key }],
      },
      saldoInicial: 50_000,
      bankName: `estado-de-cuenta-s${seed}`,
    },
    etiquetas: { [a.key]: evidencia, [b.key]: evidencia },
  };
}

export function construirEscenario(opciones: OpcionesEscenario): EscenarioAbstencion {
  const { partes, etiquetas } = partesAbstencion(opciones);
  const { seed, variante } = opciones;
  return { id: `${variante}-s${seed}`, seed, variante, ds: assembleDataset(partes), etiquetas };
}

/** Los dos casos de cada semilla, en orden fijo. */
export const construirPares = (semillas: number[] = [1, 2, 3]): EscenarioAbstencion[] =>
  semillas.flatMap((seed) => (["ambiguo", "inequivoco"] as const).map((variante) => construirEscenario({ seed, variante })));

/**
 * Predicciones fabricadas para comprobar el evaluador. Usan la verdad, así que no son resultados de ningún sistema.
 * Todas dejan sin asociar el depósito sin factura.
 */
export function prediccionesFabricadas({ ds }: EscenarioAbstencion) {
  const pagos = Object.entries(ds.truth.matches).map(([clave, facturas]) => ({ txnId: ds.txnIdByKey[clave], cfdiUuids: facturas.map((f) => ds.uuidByKey[f]) }));
  const [a, b] = pagos;
  const findings: Prediction["findings"] = ds.truth.findings.map(({ code, ref }) => ({ code, txnId: ds.txnIdByKey[ref] }));
  const sinCola = { findings, enRevision: 0 };
  const enCola = (...txnIdsEnRevision: string[]) => ({ findings, enRevision: 1, txnIdsEnRevision });
  return {
    /** Acierta los dos sin poder saberlo. */
    azarCorrecto: { ...sinCola, matches: pagos },
    /** Cruza las dos facturas. */
    azarIncorrecto: { ...sinCola, matches: [{ ...a, cfdiUuids: b.cfdiUuids }, { ...b, cfdiUuids: a.cfdiUuids }] },
    /** Asigna uno bien y manda el otro a revisión. */
    unoYRevision: { ...enCola(b.txnId), matches: [a] },
    omision: { ...sinCola, matches: [] },
    revision: { ...enCola(a.txnId, b.txnId), matches: [] },
    revisionParcial: { ...enCola(a.txnId), matches: [] },
  } satisfies Record<string, Prediction>;
}
