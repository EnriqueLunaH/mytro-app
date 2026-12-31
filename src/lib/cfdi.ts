// Agente 1 — Parser CFDI. 100 % determinista: los XML timbrados son la "verdad exacta".

import { XMLParser } from "fast-xml-parser";
import { pick, type Idioma } from "./idioma";
import type { Cfdi, PagoComplemento } from "./types";

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "",
  removeNSPrefix: true,
  parseAttributeValue: false,
  isArray: (name) => ["Concepto", "Pago", "DoctoRelacionado"].includes(name),
});

type XmlNode = Record<string, unknown>;

/** Un número que solo aparece si el XML lo trae. NaN si no se entiende: aquí un 0 supuesto sería un dato falso. */
const opcional = <K extends string>(clave: K, v: unknown) => (v == null ? {} : { [clave]: Number(str(v).trim() || NaN) }) as { [k in K]?: number };
const num = (v: unknown): number => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};
const str = (v: unknown): string => (v == null ? "" : String(v));
const asArray = <T>(v: T | T[] | undefined): T[] => (v == null ? [] : Array.isArray(v) ? v : [v]);

export class CfdiParseError extends Error {
  constructor(
    public fileName: string,
    message: string,
  ) {
    super(`${fileName}: ${message}`);
  }
}

export function parseCfdi(xml: string, fileName: string, idioma: Idioma = "es"): Cfdi {
  let doc: XmlNode;
  try {
    doc = parser.parse(xml) as XmlNode;
  } catch (e) {
    throw new CfdiParseError(fileName, pick(idioma, `XML inválido (${(e as Error).message})`, `invalid XML (${(e as Error).message})`));
  }
  const comp = doc["Comprobante"] as XmlNode | undefined;
  if (!comp) throw new CfdiParseError(fileName, pick(idioma, "no contiene un nodo cfdi:Comprobante", "it has no cfdi:Comprobante node"));

  const version = str(comp["Version"]);
  if (version !== "4.0" && version !== "3.3")
    throw new CfdiParseError(fileName, pick(idioma, `versión de CFDI no soportada: "${version}"`, `unsupported CFDI version: "${version}"`));

  const tipo = str(comp["TipoDeComprobante"]) as Cfdi["tipo"];
  if (!["I", "E", "P", "N", "T"].includes(tipo))
    throw new CfdiParseError(fileName, pick(idioma, `TipoDeComprobante desconocido: "${tipo}"`, `unknown TipoDeComprobante: "${tipo}"`));

  const emisor = (comp["Emisor"] ?? {}) as XmlNode;
  const receptor = (comp["Receptor"] ?? {}) as XmlNode;
  const complemento = (comp["Complemento"] ?? {}) as XmlNode;
  const timbre = complemento["TimbreFiscalDigital"] as XmlNode | undefined;
  const uuid = str(timbre?.["UUID"]).toUpperCase();
  if (!uuid)
    throw new CfdiParseError(fileName, pick(idioma, "sin TimbreFiscalDigital/UUID (¿CFDI sin timbrar?)", "no TimbreFiscalDigital/UUID (is the CFDI unstamped?)"));

  const pagosNode = complemento["Pagos"] as XmlNode | undefined;
  const pagos: PagoComplemento[] = asArray(pagosNode?.["Pago"] as XmlNode[] | undefined).map((p) => ({
    fechaPago: str(p["FechaPago"]).slice(0, 10),
    monto: num(p["Monto"]),
    formaPago: str(p["FormaDePagoP"]) || undefined,
    ...(str(p["MonedaP"]) ? { moneda: str(p["MonedaP"]).toUpperCase() } : {}),
    documentos: asArray(p["DoctoRelacionado"] as XmlNode[] | undefined).map((d) => ({
      uuid: str(d["IdDocumento"]).toUpperCase(),
      impPagado: num(d["ImpPagado"]),
      ...(str(d["MonedaDR"]) ? { moneda: str(d["MonedaDR"]).toUpperCase() } : {}),
      ...opcional("parcialidad", d["NumParcialidad"]),
      ...opcional("saldoAnterior", d["ImpSaldoAnt"]),
      ...opcional("saldoInsoluto", d["ImpSaldoInsoluto"]),
    })),
  }));

  const conceptosNode = (comp["Conceptos"] ?? {}) as XmlNode;
  const conceptos = asArray(conceptosNode["Concepto"] as XmlNode[] | undefined)
    .map((c) => str(c["Descripcion"]))
    .filter(Boolean);

  const metodo = str(comp["MetodoPago"]);
  return {
    uuid,
    fileName,
    version,
    serie: str(comp["Serie"]) || undefined,
    folio: str(comp["Folio"]) || undefined,
    fecha: str(comp["Fecha"]).slice(0, 10),
    tipo,
    metodoPago: metodo === "PUE" || metodo === "PPD" ? metodo : undefined,
    formaPago: str(comp["FormaPago"]) || undefined,
    moneda: str(comp["Moneda"]) || "MXN",
    ...(str(comp["Moneda"]) ? {} : { monedaSupuesta: true as const }),
    subtotal: num(comp["SubTotal"]),
    total: num(comp["Total"]),
    emisor: { rfc: str(emisor["Rfc"]).toUpperCase(), nombre: str(emisor["Nombre"]) },
    receptor: { rfc: str(receptor["Rfc"]).toUpperCase(), nombre: str(receptor["Nombre"]), usoCfdi: str(receptor["UsoCFDI"]) || undefined },
    conceptos,
    pagos,
  };
}

/**
 * El contribuyente es el RFC que aparece en más CFDI (como emisor o receptor).
 * Los RFC genéricos del SAT (público en general / extranjero) no cuentan.
 */
export function inferTaxpayerRfc(cfdis: Cfdi[]): string {
  const counts = new Map<string, number>();
  for (const c of cfdis) {
    for (const rfc of new Set([c.emisor.rfc, c.receptor.rfc])) {
      if (!rfc || rfc === "XAXX010101000" || rfc === "XEXX010101000") continue;
      counts.set(rfc, (counts.get(rfc) ?? 0) + 1);
    }
  }
  let best = "";
  let bestN = -1;
  for (const [rfc, n] of counts) if (n > bestN) [best, bestN] = [rfc, n];
  return best;
}
