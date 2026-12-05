// Generador de datos sintéticos realistas: CFDI 4.0 (XML) + estado de cuenta (CSV)
// + la "respuesta correcta" (ground truth) para medir la precisión del pipeline.
// Todos los RFC y nombres son ficticios.

import type { FindingCode } from "./types";

export const USER_RFC = "LORM900101AB1";
export const USER_NOMBRE = "MARIA FERNANDA LOPEZ RUIZ";
export const PERIODO = "2026-11";

export interface InvoiceSpec {
  key: string;
  folio: string;
  fecha: string; // YYYY-MM-DD
  direccion: "ingreso" | "egreso";
  contraparte: { rfc: string; nombre: string };
  concepto: string;
  total: number;
  metodoPago: "PUE" | "PPD";
  formaPago: string;
  usoCfdi?: string;
  /** Sobrescribe el RFC del receptor (para simular facturas mal emitidas). */
  receptorRfc?: string;
}

export interface PagoSpec {
  key: string;
  folio: string;
  fecha: string;
  fechaPago: string;
  contraparte: { rfc: string; nombre: string };
  documentos: { invoiceKey: string; monto: number }[];
}

export interface TxnSpec {
  key: string;
  fecha: string;
  descripcion: string;
  tipo: "cargo" | "abono";
  monto: number;
}

export interface SampleGroundTruth {
  /** txnKey -> claves de factura/pago que liquida */
  matches: Record<string, string[]>;
  findings: { code: FindingCode; ref: string }[];
}

export interface SampleFile {
  name: string;
  content: string;
}

export interface SampleDataset {
  rfc: string;
  periodo: string;
  cfdiFiles: SampleFile[];
  bankCsv: SampleFile;
  bankText: SampleFile;
  /** clave lógica -> UUID (facturas y pagos) / id de movimiento */
  uuidByKey: Record<string, string>;
  txnIdByKey: Record<string, string>;
  truth: SampleGroundTruth;
}

const C = {
  norte: { rfc: "CNO150312KP4", nombre: "COMERCIALIZADORA DEL NORTE SA DE CV" },
  bajio: { rfc: "SBA180725HG2", nombre: "SERVICIOS INTEGRALES DEL BAJIO SC" },
  azteca: { rfc: "TAZ120430QR7", nombre: "TECNOLOGIAS AZTECA SAPI DE CV" },
  solar: { rfc: "GSO200115MN3", nombre: "GRUPO SOLAR PENINSULAR SA DE CV" },
  andes: { rfc: "CAN170918JK1", nombre: "CONSULTORES ANDES SC" },
  marea: { rfc: "MAR190601ZX5", nombre: "MAREA DIGITAL SA DE CV" },
  pacifico: { rfc: "EPA160822LP9", nombre: "EDITORIAL PACIFICO SA DE CV" },
  roma: { rfc: "IRO100205AB3", nombre: "INMOBILIARIA ROMA SA DE CV" },
  televalle: { rfc: "TVA990101TT8", nombre: "TELECOMUNICACIONES DEL VALLE SA DE CV" },
  cloud: { rfc: "CSD210303CC1", nombre: "CLOUD SERVICIOS DIGITALES SA DE CV" },
  papeleria: { rfc: "PCE050505PP2", nombre: "PAPELERIA CENTRAL SA DE CV" },
  casona: { rfc: "RCA111111RC4", nombre: "RESTAURANTE LA CASONA SA DE CV" },
  mensajeria: { rfc: "MRA140707MR6", nombre: "MENSAJERIA RAPIDA SA DE CV" },
  ferreteria: { rfc: "FHE080808FH7", nombre: "FERRETERIA HERMANOS ESPINOZA SA DE CV" },
};

const invoices: InvoiceSpec[] = [
  // ---------- Ingresos (María factura a sus clientes) ----------
  { key: "F-A101", folio: "A101", fecha: "2026-11-03", direccion: "ingreso", contraparte: C.norte, concepto: "Desarrollo de tablero de ventas", total: 34800, metodoPago: "PUE", formaPago: "03" },
  { key: "F-A102", folio: "A102", fecha: "2026-11-10", direccion: "ingreso", contraparte: C.bajio, concepto: "Consultoria en automatizacion de procesos", total: 11600, metodoPago: "PUE", formaPago: "03" },
  // Dos facturas al mismo cliente por el mismo monto: solo el concepto del depósito permite distinguirlas.
  { key: "F-A105", folio: "A105", fecha: "2026-11-14", direccion: "ingreso", contraparte: C.azteca, concepto: "Soporte tecnico mensual octubre", total: 5800, metodoPago: "PUE", formaPago: "03" },
  { key: "F-A106", folio: "A106", fecha: "2026-11-15", direccion: "ingreso", contraparte: C.azteca, concepto: "Licencias de software noviembre", total: 5800, metodoPago: "PUE", formaPago: "03" },
  // Un solo depósito paga dos facturas.
  { key: "F-A108", folio: "A108", fecha: "2026-11-17", direccion: "ingreso", contraparte: C.solar, concepto: "Integracion de API de pagos", total: 8120, metodoPago: "PUE", formaPago: "03" },
  { key: "F-A109", folio: "A109", fecha: "2026-11-17", direccion: "ingreso", contraparte: C.solar, concepto: "Capacitacion al equipo de TI", total: 4640, metodoPago: "PUE", formaPago: "03" },
  // PPD con complemento de pago correcto.
  { key: "F-A103", folio: "A103", fecha: "2026-11-06", direccion: "ingreso", contraparte: C.andes, concepto: "Implementacion de CRM fase 1", total: 23200, metodoPago: "PPD", formaPago: "99" },
  // PPD pagada pero SIN complemento de pago.
  { key: "F-A104", folio: "A104", fecha: "2026-11-08", direccion: "ingreso", contraparte: C.marea, concepto: "Rediseño de sitio web", total: 17400, metodoPago: "PPD", formaPago: "99" },
  // PUE sin pago en el mes.
  { key: "F-A110", folio: "A110", fecha: "2026-11-27", direccion: "ingreso", contraparte: C.pacifico, concepto: "Mantenimiento de plataforma editorial", total: 9280, metodoPago: "PUE", formaPago: "03" },

  // ---------- Egresos (proveedores facturan a María) ----------
  { key: "G-ROMA", folio: "R-2211", fecha: "2026-11-01", direccion: "egreso", contraparte: C.roma, concepto: "Arrendamiento de oficina noviembre", total: 13920, metodoPago: "PUE", formaPago: "03", usoCfdi: "G03" },
  { key: "G-TVA", folio: "TV-88231", fecha: "2026-11-05", direccion: "egreso", contraparte: C.televalle, concepto: "Servicio de internet empresarial", total: 899, metodoPago: "PUE", formaPago: "03", usoCfdi: "G03" },
  { key: "G-CLOUD", folio: "CS-5531", fecha: "2026-11-09", direccion: "egreso", contraparte: C.cloud, concepto: "Servidores en la nube noviembre", total: 1234.56, metodoPago: "PUE", formaPago: "04", usoCfdi: "G03" },
  { key: "G-PAPEL", folio: "PC-1020", fecha: "2026-11-12", direccion: "egreso", contraparte: C.papeleria, concepto: "Papeleria y consumibles de oficina", total: 2900, metodoPago: "PUE", formaPago: "01", usoCfdi: "G03" },
  { key: "G-CASONA", folio: "LC-7781", fecha: "2026-11-19", direccion: "egreso", contraparte: C.casona, concepto: "Consumo de alimentos", total: 1450, metodoPago: "PUE", formaPago: "04", usoCfdi: "S01" },
  { key: "G-MENSA", folio: "MR-3302", fecha: "2026-11-21", direccion: "egreso", contraparte: C.mensajeria, concepto: "Envio de documentos", total: 580, metodoPago: "PUE", formaPago: "03", usoCfdi: "G03" },
  { key: "G-FERRE", folio: "FH-0912", fecha: "2026-11-23", direccion: "egreso", contraparte: C.ferreteria, concepto: "Herramienta y material electrico", total: 3480, metodoPago: "PUE", formaPago: "03", usoCfdi: "G03", receptorRfc: "XAXX010101000" },
];

const pagos: PagoSpec[] = [
  { key: "P-A103", folio: "P01", fecha: "2026-11-26", fechaPago: "2026-11-25", contraparte: C.andes, documentos: [{ invoiceKey: "F-A103", monto: 23200 }] },
];

const txns: TxnSpec[] = [
  { key: "T01", fecha: "2026-11-01", descripcion: "SPEI ENVIADO INMOBILIARIA ROMA RENTA NOVIEMBRE", tipo: "cargo", monto: 13920 },
  { key: "T02", fecha: "2026-11-05", descripcion: "SPEI RECIBIDO COMERCIALIZADORA DEL NORTE REF 0011873", tipo: "abono", monto: 34800 },
  { key: "T03", fecha: "2026-11-07", descripcion: "DOMICILIACION TELEVALLE 88231", tipo: "cargo", monto: 899 },
  { key: "T04", fecha: "2026-11-09", descripcion: "COMPRA TDC CLOUDSERV*MX", tipo: "cargo", monto: 1234.56 },
  { key: "T05", fecha: "2026-11-11", descripcion: "RETIRO CAJERO AUTOMATICO SUC 0451", tipo: "cargo", monto: 3000 },
  { key: "T06", fecha: "2026-11-12", descripcion: "SPEI RECIBIDO SERV INTEGRALES BAJIO", tipo: "abono", monto: 11600 },
  { key: "T07", fecha: "2026-11-13", descripcion: "SPEI ENVIADO JUAN PEREZ GARCIA DISENO LOGO", tipo: "cargo", monto: 4500 },
  { key: "T08", fecha: "2026-11-16", descripcion: "DEPOSITO EFECTIVO SUCURSAL 0451", tipo: "abono", monto: 6000 },
  { key: "T09", fecha: "2026-11-18", descripcion: "SPEI RECIBIDO TECNO AZTECA CONCEPTO LICENCIAS NOV", tipo: "abono", monto: 5800 },
  { key: "T10", fecha: "2026-11-19", descripcion: "SPEI RECIBIDO TECNO AZTECA CONCEPTO SOPORTE OCT", tipo: "abono", monto: 5800 },
  { key: "T11", fecha: "2026-11-19", descripcion: "COMPRA TDC LA CASONA REST", tipo: "cargo", monto: 1450 },
  { key: "T12", fecha: "2026-11-20", descripcion: "SPEI RECIBIDO GRUPO SOLAR PENINSULAR", tipo: "abono", monto: 12760 },
  { key: "T13", fecha: "2026-11-22", descripcion: "SPEI ENVIADO MENSAJERIA RAPIDA", tipo: "cargo", monto: 585 },
  { key: "T14", fecha: "2026-11-23", descripcion: "SPEI ENVIADO FERRETERIA HNOS ESPINOZA", tipo: "cargo", monto: 3480 },
  { key: "T15", fecha: "2026-11-25", descripcion: "SPEI RECIBIDO CONSULTORES ANDES", tipo: "abono", monto: 23200 },
  { key: "T16", fecha: "2026-11-26", descripcion: "PAGO TARJETA DE CREDITO", tipo: "cargo", monto: 5000 },
  { key: "T17", fecha: "2026-11-28", descripcion: "SPEI RECIBIDO MAREA DIGITAL", tipo: "abono", monto: 17400 },
  { key: "T18", fecha: "2026-11-30", descripcion: "COMISION MANEJO DE CUENTA", tipo: "cargo", monto: 250 },
  { key: "T19", fecha: "2026-11-30", descripcion: "IVA COMISION", tipo: "cargo", monto: 40 },
];

const truth: SampleGroundTruth = {
  matches: {
    T01: ["G-ROMA"],
    T02: ["F-A101"],
    T03: ["G-TVA"],
    T04: ["G-CLOUD"],
    T06: ["F-A102"],
    T09: ["F-A106"],
    T10: ["F-A105"],
    T11: ["G-CASONA"],
    T12: ["F-A108", "F-A109"],
    T13: ["G-MENSA"],
    T14: ["G-FERRE"],
    T15: ["P-A103"],
    T17: ["F-A104"],
  },
  findings: [
    { code: "PPD_SIN_COMPLEMENTO", ref: "F-A104" },
    { code: "CFDI_SIN_PAGO", ref: "F-A110" },
    { code: "INGRESO_SIN_CFDI", ref: "T08" },
    { code: "GASTO_SIN_CFDI", ref: "T07" },
    { code: "EFECTIVO_MAYOR_2000", ref: "G-PAPEL" },
    { code: "USO_SIN_EFECTOS_FISCALES", ref: "G-CASONA" },
    { code: "DIFERENCIA_MONTO", ref: "T13" },
    { code: "CFDI_AJENO", ref: "G-FERRE" },
  ],
};

/** UUID determinista a partir de una clave (para que los datos de ejemplo sean reproducibles). */
export function fakeUuid(key: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  let hex = "";
  for (let round = 0; hex.length < 32; round++) {
    for (const ch of `${key}#${round}`) {
      h1 = Math.imul(h1 ^ ch.charCodeAt(0), 16777619) >>> 0;
      h2 = Math.imul(h2 + ch.charCodeAt(0), 2246822519) >>> 0;
    }
    hex += (h1 ^ h2).toString(16).padStart(8, "0");
  }
  hex = hex.slice(0, 32).toUpperCase();
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-A${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

const money = (n: number) => n.toFixed(2);
const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");

function invoiceXml(inv: InvoiceSpec, uuid: string): string {
  const subtotal = Math.round((inv.total / 1.16) * 100) / 100;
  const iva = Math.round((inv.total - subtotal) * 100) / 100;
  const emisor = inv.direccion === "ingreso" ? { rfc: USER_RFC, nombre: USER_NOMBRE, regimen: "626" } : { ...inv.contraparte, regimen: "601" };
  const receptor =
    inv.direccion === "ingreso"
      ? { rfc: inv.contraparte.rfc, nombre: inv.contraparte.nombre, uso: inv.usoCfdi ?? "G03", regimen: "601" }
      : { rfc: inv.receptorRfc ?? USER_RFC, nombre: inv.receptorRfc === "XAXX010101000" ? "PUBLICO EN GENERAL" : USER_NOMBRE, uso: inv.usoCfdi ?? "G03", regimen: "626" };
  return `<?xml version="1.0" encoding="UTF-8"?>
<cfdi:Comprobante xmlns:cfdi="http://www.sat.gob.mx/cfd/4" xmlns:tfd="http://www.sat.gob.mx/TimbreFiscalDigital" Version="4.0" Serie="${inv.folio.replace(/[0-9-]+$/, "")}" Folio="${esc(inv.folio)}" Fecha="${inv.fecha}T10:15:00" FormaPago="${inv.formaPago}" MetodoPago="${inv.metodoPago}" SubTotal="${money(subtotal)}" Moneda="MXN" Total="${money(inv.total)}" TipoDeComprobante="I" Exportacion="01" LugarExpedicion="06700">
  <cfdi:Emisor Rfc="${emisor.rfc}" Nombre="${esc(emisor.nombre)}" RegimenFiscal="${emisor.regimen}"/>
  <cfdi:Receptor Rfc="${receptor.rfc}" Nombre="${esc(receptor.nombre)}" DomicilioFiscalReceptor="06700" RegimenFiscalReceptor="${receptor.regimen}" UsoCFDI="${receptor.uso}"/>
  <cfdi:Conceptos>
    <cfdi:Concepto ClaveProdServ="81111500" Cantidad="1" ClaveUnidad="E48" Descripcion="${esc(inv.concepto)}" ValorUnitario="${money(subtotal)}" Importe="${money(subtotal)}" ObjetoImp="02">
      <cfdi:Impuestos><cfdi:Traslados><cfdi:Traslado Base="${money(subtotal)}" Impuesto="002" TipoFactor="Tasa" TasaOCuota="0.160000" Importe="${money(iva)}"/></cfdi:Traslados></cfdi:Impuestos>
    </cfdi:Concepto>
  </cfdi:Conceptos>
  <cfdi:Impuestos TotalImpuestosTrasladados="${money(iva)}"><cfdi:Traslados><cfdi:Traslado Base="${money(subtotal)}" Impuesto="002" TipoFactor="Tasa" TasaOCuota="0.160000" Importe="${money(iva)}"/></cfdi:Traslados></cfdi:Impuestos>
  <cfdi:Complemento>
    <tfd:TimbreFiscalDigital Version="1.1" UUID="${uuid}" FechaTimbrado="${inv.fecha}T10:16:00" RfcProvCertif="SAT970701NN3" NoCertificadoSAT="00001000000500000000"/>
  </cfdi:Complemento>
</cfdi:Comprobante>
`;
}

function pagoXml(p: PagoSpec, uuid: string, uuidByKey: Record<string, string>): string {
  const total = p.documentos.reduce((s, d) => s + d.monto, 0);
  const docs = p.documentos
    .map(
      (d, i) =>
        `<pago20:DoctoRelacionado IdDocumento="${uuidByKey[d.invoiceKey]}" MonedaDR="MXN" EquivalenciaDR="1" NumParcialidad="${i + 1}" ImpSaldoAnt="${money(d.monto)}" ImpPagado="${money(d.monto)}" ImpSaldoInsoluto="0.00" ObjetoImpDR="01"/>`,
    )
    .join("\n        ");
  return `<?xml version="1.0" encoding="UTF-8"?>
<cfdi:Comprobante xmlns:cfdi="http://www.sat.gob.mx/cfd/4" xmlns:pago20="http://www.sat.gob.mx/Pagos20" xmlns:tfd="http://www.sat.gob.mx/TimbreFiscalDigital" Version="4.0" Serie="P" Folio="${p.folio}" Fecha="${p.fecha}T12:00:00" SubTotal="0" Moneda="XXX" Total="0" TipoDeComprobante="P" Exportacion="01" LugarExpedicion="06700">
  <cfdi:Emisor Rfc="${USER_RFC}" Nombre="${USER_NOMBRE}" RegimenFiscal="626"/>
  <cfdi:Receptor Rfc="${p.contraparte.rfc}" Nombre="${esc(p.contraparte.nombre)}" DomicilioFiscalReceptor="06700" RegimenFiscalReceptor="601" UsoCFDI="CP01"/>
  <cfdi:Conceptos>
    <cfdi:Concepto ClaveProdServ="84111506" Cantidad="1" ClaveUnidad="ACT" Descripcion="Pago" ValorUnitario="0" Importe="0" ObjetoImp="01"/>
  </cfdi:Conceptos>
  <cfdi:Complemento>
    <pago20:Pagos Version="2.0">
      <pago20:Totales MontoTotalPagos="${money(total)}"/>
      <pago20:Pago FechaPago="${p.fechaPago}T09:00:00" FormaDePagoP="03" MonedaP="MXN" TipoCambioP="1" Monto="${money(total)}">
        ${docs}
      </pago20:Pago>
    </pago20:Pagos>
    <tfd:TimbreFiscalDigital Version="1.1" UUID="${uuid}" FechaTimbrado="${p.fecha}T12:01:00" RfcProvCertif="SAT970701NN3" NoCertificadoSAT="00001000000500000000"/>
  </cfdi:Complemento>
</cfdi:Comprobante>
`;
}

const ddmmyyyy = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}`;

export const SALDO_INICIAL = 48250.75;

function bankCsv(txns: TxnSpec[], saldoInicial: number): string {
  let saldo = saldoInicial;
  const lines = ["Fecha,Descripcion,Cargo,Abono,Saldo"];
  for (const t of txns) {
    saldo = Math.round((saldo + (t.tipo === "abono" ? t.monto : -t.monto)) * 100) / 100;
    lines.push([ddmmyyyy(t.fecha), `"${t.descripcion}"`, t.tipo === "cargo" ? money(t.monto) : "", t.tipo === "abono" ? money(t.monto) : "", money(saldo)].join(","));
  }
  return lines.join("\n") + "\n";
}

/** El mismo estado de cuenta con formato de "PDF copiado a texto": columnas desalineadas, encabezados, saltos. */
function bankText(txns: TxnSpec[], saldoInicial: number): string {
  const fmt = (n: number) => n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  let saldo = saldoInicial;
  const months = ["ENE", "FEB", "MAR", "ABR", "MAY", "JUN", "JUL", "AGO", "SEP", "OCT", "NOV", "DIC"];
  const rows = txns.map((t) => {
    saldo = Math.round((saldo + (t.tipo === "abono" ? t.monto : -t.monto)) * 100) / 100;
    const d = `${t.fecha.slice(8, 10)}-${months[Number(t.fecha.slice(5, 7)) - 1]}`;
    const cargo = t.tipo === "cargo" ? fmt(t.monto) : "";
    const abono = t.tipo === "abono" ? fmt(t.monto) : "";
    return `${d}  ${t.descripcion.padEnd(52)} ${cargo.padStart(12)} ${abono.padStart(12)} ${fmt(saldo).padStart(12)}`;
  });
  const half = Math.ceil(rows.length / 2);
  return [
    "BANCO EJEMPLO S.A., INSTITUCION DE BANCA MULTIPLE",
    "ESTADO DE CUENTA  CUENTA PYME DIGITAL",
    `CLIENTE: ${USER_NOMBRE}     RFC: ${USER_RFC}`,
    "PERIODO: 01/11/2026 AL 30/11/2026        No. CUENTA: ****4821",
    "",
    "RESUMEN",
    `SALDO ANTERIOR ................ ${fmt(saldoInicial)}`,
    `DEPOSITOS / ABONOS ............ ${fmt(txns.filter((t) => t.tipo === "abono").reduce((s, t) => s + t.monto, 0))}`,
    `RETIROS / CARGOS .............. ${fmt(txns.filter((t) => t.tipo === "cargo").reduce((s, t) => s + t.monto, 0))}`,
    `SALDO FINAL ................... ${fmt(saldo)}`,
    "",
    "DETALLE DE MOVIMIENTOS",
    "FECHA  CONCEPTO                                              CARGOS       ABONOS        SALDO",
    ...rows.slice(0, half),
    "",
    "                         Pagina 1 de 2",
    "-----------------------------------------------------------------------------------------------",
    "FECHA  CONCEPTO                                              CARGOS       ABONOS        SALDO",
    ...rows.slice(half),
    "",
    "                         Pagina 2 de 2",
  ].join("\n");
}

export interface DatasetParts {
  invoices: InvoiceSpec[];
  pagos: PagoSpec[];
  /** En el orden en que aparecen en el estado de cuenta. */
  txns: TxnSpec[];
  truth: SampleGroundTruth;
  saldoInicial: number;
  /** Nombre base de los archivos del estado de cuenta (sin extensión). */
  bankName: string;
}

/** Arma XML, CSV, texto de "PDF" e índices de un conjunto de especificaciones. Lo usa también el generador difícil. */
export function assembleDataset(parts: DatasetParts): SampleDataset {
  const { invoices, pagos, txns, truth, saldoInicial, bankName } = parts;
  const uuidByKey: Record<string, string> = {};
  for (const inv of invoices) uuidByKey[inv.key] = fakeUuid(inv.key);
  for (const p of pagos) uuidByKey[p.key] = fakeUuid(p.key);

  const cfdiFiles: SampleFile[] = [
    ...invoices.map((inv) => ({ name: `${inv.key}.xml`, content: invoiceXml(inv, uuidByKey[inv.key]) })),
    ...pagos.map((p) => ({ name: `${p.key}.xml`, content: pagoXml(p, uuidByKey[p.key], uuidByKey) })),
  ];

  // El parser CSV numera los movimientos en orden: el primero es txn-001, etc.
  const txnIdByKey: Record<string, string> = {};
  txns.forEach((t, i) => (txnIdByKey[t.key] = `txn-${String(i + 1).padStart(3, "0")}`));

  return {
    rfc: USER_RFC,
    periodo: PERIODO,
    cfdiFiles,
    bankCsv: { name: `${bankName}.csv`, content: bankCsv(txns, saldoInicial) },
    bankText: { name: `${bankName}.txt`, content: bankText(txns, saldoInicial) },
    uuidByKey,
    txnIdByKey,
    truth,
  };
}

export function buildSampleDataset(): SampleDataset {
  return assembleDataset({ invoices, pagos, txns, truth, saldoInicial: SALDO_INICIAL, bankName: "estado-de-cuenta-nov-2026" });
}
