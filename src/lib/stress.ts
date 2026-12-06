// Generador de meses "difíciles" con semilla, para que la ablación no dependa de un dataset
// pequeño hecho a mano. Cada escenario agrega CFDI, movimientos y su respuesta correcta al
// mismo tiempo, así la verdad sale de la construcción y nunca del pipeline que se mide.
//
// Lo que lo hace difícil (todo ocurre en meses reales de un freelancer o una pyme):
// - el banco abrevia o corta los nombres ("COMERC NORTE", "DISTRIBUIDORA DEL");
// - el mismo cliente paga varias facturas del mismo monto y solo el concepto o el folio las distingue;
// - un depósito liquida 2 o 3 de las 4 facturas abiertas de un cliente (suma exacta, combinación única);
// - complementos de pago que cubren varias facturas PPD de meses anteriores;
// - facturas PUE de octubre cobradas en noviembre, diferencias de centavos, CFDI a otro RFC,
//   gastos en efectivo (arriba y abajo de $2,000), uso S01, depósitos y gastos sin factura;
// - movimientos bancarios que no llevan CFDI (comisiones, cajero, pago de tarjeta, traspasos).
// La escala multiplica los escenarios: escala 1 ≈ 25 CFDI, escala 5 ≈ 125 CFDI.

import { assembleDataset, type InvoiceSpec, type PagoSpec, type SampleDataset, type SampleGroundTruth, type TxnSpec } from "./sample";
import type { FindingCode } from "./types";

export interface StressOptions {
  seed: number;
  escala: number;
}

/** PRNG pequeño y determinista (mulberry32). */
export function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface Party {
  rfc: string;
  nombre: string;
  /** Cómo aparece en el estado de cuenta (abreviado o cortado). */
  banco: string;
  /** Forma corta de los cargos con tarjeta ("SERVICAZTEC"). */
  corto: string;
}

const PREFIJOS = ["COMERCIALIZADORA", "DISTRIBUIDORA", "CONSULTORIA", "TECNOLOGIAS", "INDUSTRIAS", "CONSTRUCTORA", "LOGISTICA", "SOLUCIONES", "DESARROLLOS", "IMPORTADORA", "AGENCIA", "LABORATORIOS", "TRANSPORTES", "EDITORIAL", "GRUPO", "SERVICIOS"];
const NUCLEOS = ["DEL NORTE", "PENINSULAR", "DEL BAJIO", "AZTECA", "DEL PACIFICO", "MAYA", "OLMECA", "DEL GOLFO", "TAPATIA", "REGIA", "DEL CENTRO", "ANDINA", "SOLAR", "MARINA", "ALTIPLANO", "OCCIDENTE", "HUASTECA", "SIERRA", "LAGUNA", "ORIENTE", "ZAPOTECA", "CORAL", "VOLCAN", "JADE"];
const SUFIJOS = ["SA DE CV", "SC", "SAPI DE CV", "S DE RL DE CV"];
const NOMBRES = ["JUAN", "ANA", "LUIS", "SOFIA", "CARLOS", "LAURA", "PEDRO", "ELENA", "JORGE", "DIANA"];
const APELLIDOS = ["PEREZ", "GARCIA", "HERNANDEZ", "RAMIREZ", "TORRES", "FLORES", "RIVERA", "GOMEZ", "DIAZ", "MORALES"];

const SERVICIOS = ["Soporte tecnico", "Licencias de software", "Desarrollo de modulo", "Consultoria en datos", "Mantenimiento de servidores", "Capacitacion al equipo", "Auditoria de seguridad", "Diseno de interfaz", "Migracion a la nube", "Integracion de API"];
const MESES = ["enero", "febrero", "marzo", "abril", "mayo", "junio", "julio", "agosto", "septiembre", "octubre", "noviembre", "diciembre"];

interface Giro {
  giro: string;
  concepto: string;
  rango: [number, number];
  forma: "03" | "04";
  centavos: boolean;
  plantilla: string;
}
const GIROS: Giro[] = [
  { giro: "INMOBILIARIA", concepto: "Arrendamiento de oficina", rango: [8000, 25000], forma: "03", centavos: false, plantilla: "SPEI ENVIADO {B} RENTA" },
  { giro: "TELECOMUNICACIONES", concepto: "Servicio de internet empresarial", rango: [499, 1899], forma: "03", centavos: false, plantilla: "DOMICILIACION {B} {FOLIO}" },
  { giro: "SERVICIOS DIGITALES", concepto: "Servidores en la nube", rango: [300, 6000], forma: "04", centavos: true, plantilla: "COMPRA TDC {C}*MX" },
  { giro: "PAPELERIA", concepto: "Papeleria y consumibles de oficina", rango: [200, 1900], forma: "03", centavos: true, plantilla: "SPEI ENVIADO {B}" },
  { giro: "MENSAJERIA", concepto: "Envio de documentos", rango: [150, 1500], forma: "03", centavos: false, plantilla: "SPEI ENVIADO {B}" },
  { giro: "DESPACHO CONTABLE", concepto: "Honorarios contables", rango: [2000, 9000], forma: "03", centavos: false, plantilla: "SPEI ENVIADO {B} HONORARIOS" },
  { giro: "PUBLICIDAD", concepto: "Campana de publicidad digital", rango: [1500, 20000], forma: "04", centavos: true, plantilla: "COMPRA TDC {C}" },
  { giro: "COMPUTO", concepto: "Equipo de computo", rango: [5000, 40000], forma: "03", centavos: true, plantilla: "SPEI ENVIADO {B}" },
];

const r2 = (n: number) => Math.round(n * 100) / 100;
const pad = (n: number, w = 2) => String(n).padStart(w, "0");
const sinAcentos = (s: string) => s.normalize("NFD").replace(/[̀-ͯ]/g, "").toUpperCase();

class Month {
  readonly invoices: InvoiceSpec[] = [];
  readonly pagos: PagoSpec[] = [];
  readonly txns: TxnSpec[] = [];
  readonly matches: Record<string, string[]> = {};
  readonly findings: { code: FindingCode; ref: string }[] = [];
  /** Clientes de escenarios simples que se pueden volver a usar (meses reales repiten clientes). */
  private readonly reusables: Party[] = [];
  private readonly usados = new Set<string>();
  private nIng = 0;
  private nEgr = 0;
  private nPago = 0;
  private nTxn = 0;

  constructor(private readonly rnd: () => number) {}

  int(a: number, b: number) {
    return a + Math.floor(this.rnd() * (b - a + 1));
  }
  pick<T>(xs: readonly T[]): T {
    return xs[Math.floor(this.rnd() * xs.length)];
  }
  chance(p: number) {
    return this.rnd() < p;
  }
  shuffle<T>(xs: T[]): T[] {
    for (let i = xs.length - 1; i > 0; i--) {
      const j = Math.floor(this.rnd() * (i + 1));
      [xs[i], xs[j]] = [xs[j], xs[i]];
    }
    return xs;
  }
  nov(d: number) {
    return `2026-11-${pad(Math.max(1, Math.min(30, d)))}`;
  }
  oct(d: number) {
    return `2026-10-${pad(Math.max(1, Math.min(31, d)))}`;
  }
  persona() {
    return `${this.pick(NOMBRES)} ${this.pick(APELLIDOS)} ${this.pick(APELLIDOS)}`;
  }
  ref() {
    return pad(this.int(0, 9_999_999), 7);
  }

  /** Contraparte nueva con nombre y RFC únicos y su forma "bancaria". */
  party(prefijo?: string): Party {
    for (;;) {
      const p = prefijo ?? this.pick(PREFIJOS);
      const nucleo = this.pick(NUCLEOS);
      const base = `${p} ${nucleo}`;
      if (this.usados.has(base)) continue;
      this.usados.add(base);
      const letras = (p[0] + nucleo.replace(/^DEL /, "").slice(0, 2)).toUpperCase();
      const rfc = `${letras}${pad(this.int(0, 22))}${pad(this.int(1, 12))}${pad(this.int(1, 28))}${this.pick(["A", "B", "C", "H", "K", "M"])}${this.int(1, 9)}${this.pick(["A", "1", "2", "3", "7", "9"])}`;
      const v = this.rnd();
      let banco: string;
      if (v < 0.4) banco = base;
      else if (v < 0.75) banco = `${p.split(" ")[0].slice(0, this.int(5, 6))} ${nucleo.replace(/^DEL /, "")}`;
      else {
        // El banco corta la descripción en un ancho fijo, a veces antes del nombre distintivo.
        const words = base.split(" ");
        banco = words[0];
        for (const w of words.slice(1)) if ((banco + " " + w).length <= 22) banco += " " + w;
      }
      const corto = p.split(" ")[0].slice(0, 6) + nucleo.replace(/^DEL /, "").slice(0, 5);
      return { rfc, nombre: `${base} ${this.pick(SUFIJOS)}`, banco, corto };
    }
  }

  cliente(reusar = false): Party {
    if (reusar && this.reusables.length && this.chance(0.4)) return this.pick(this.reusables);
    const c = this.party();
    if (reusar) this.reusables.push(c);
    return c;
  }

  /** Monto de factura de ingreso: múltiplos de $25 + IVA. */
  montoIngreso() {
    return r2(this.int(20, 1500) * 25 * 1.16);
  }
  montoGasto(g: Giro) {
    const base = this.int(g.rango[0], g.rango[1]);
    return g.centavos ? r2(base + this.int(0, 99) / 100) : base;
  }

  ingreso(c: Party, fecha: string, total: number, o: Partial<InvoiceSpec> = {}): InvoiceSpec {
    const n = 101 + this.nIng++;
    const inv: InvoiceSpec = { key: `F-A${n}`, folio: `A${n}`, fecha, direccion: "ingreso", contraparte: c, concepto: o.concepto ?? `${this.pick(SERVICIOS)} ${MESES[Number(fecha.slice(5, 7)) - 1]}`, total, metodoPago: "PUE", formaPago: "03", ...o };
    this.invoices.push(inv);
    return inv;
  }
  egreso(c: Party, g: Giro, fecha: string, total: number, o: Partial<InvoiceSpec> = {}): InvoiceSpec {
    const n = ++this.nEgr;
    const serie = c.nombre.replace(/[^A-Z]/g, "").slice(0, 2);
    const inv: InvoiceSpec = { key: `G-${pad(n, 3)}`, folio: `${serie}-${this.int(1000, 99999)}`, fecha, direccion: "egreso", contraparte: c, concepto: g.concepto, total, metodoPago: "PUE", formaPago: g.forma, usoCfdi: "G03", ...o };
    this.invoices.push(inv);
    return inv;
  }
  txn(fecha: string, tipo: TxnSpec["tipo"], monto: number, descripcion: string): TxnSpec {
    const t: TxnSpec = { key: `M${pad(++this.nTxn, 3)}`, fecha, tipo, monto: r2(monto), descripcion: descripcion.slice(0, 60) };
    this.txns.push(t);
    return t;
  }
  match(t: TxnSpec, ...keys: string[]) {
    this.matches[t.key] = keys;
  }
  finding(code: FindingCode, ref: string) {
    this.findings.push({ code, ref });
  }

  descAbono(c: Party) {
    return this.pick([`SPEI RECIBIDO ${c.banco}`, `SPEI RECIBIDO ${c.banco} REF ${this.ref()}`, `ABONO TRANSF ${c.banco}`, `DEP SPEI ${c.banco} PAGO`]);
  }
  descCargo(c: Party, g: Giro, folio: string) {
    return g.plantilla.replace("{B}", c.banco).replace("{C}", c.corto).replace("{FOLIO}", folio.replace(/\D/g, ""));
  }

  // ------------------------------------------------------------------ escenarios

  ingresoSimple() {
    const c = this.cliente(true);
    const d = this.int(1, 26);
    const inv = this.ingreso(c, this.nov(d), this.montoIngreso());
    const t = this.txn(this.nov(d + this.int(0, 6)), "abono", inv.total, this.descAbono(c));
    this.match(t, inv.key);
  }

  egresoSimple() {
    const g = this.pick(GIROS);
    const c = this.party(g.giro);
    const d = this.int(1, 26);
    const inv = this.egreso(c, g, this.nov(d), this.montoGasto(g));
    const t = this.txn(this.nov(d + this.int(0, 4)), "cargo", inv.total, this.descCargo(c, g, inv.folio));
    this.match(t, inv.key);
  }

  /** Mismo cliente, mismo monto, 2 o 3 facturas: solo el concepto, el mes o el folio las distinguen. */
  empateMismoCliente() {
    const c = this.cliente();
    const total = this.montoIngreso();
    const m = this.int(2, 3);
    const servicio = this.pick(SERVICIOS);
    const variante = this.int(0, 2); // 0: mismo servicio, meses distintos; 1: servicios distintos; 2: folio en la referencia
    const meses = this.shuffle(["agosto", "septiembre", "octubre", "noviembre"]).slice(0, m);
    const servicios = this.shuffle([...SERVICIOS]).slice(0, m);
    const invs = Array.from({ length: m }, (_, i) =>
      this.ingreso(c, this.nov(this.int(2, 10)), total, { concepto: variante === 1 ? `${servicios[i]} noviembre` : `${servicio} ${meses[i]}` }),
    );
    const dias = invs.map(() => this.int(13, 24));
    // Los depósitos llegan en un orden que no sigue al de las facturas.
    for (const [i, inv] of this.shuffle([...invs]).entries()) {
      const clave =
        variante === 0
          ? `${sinAcentos(servicio).split(" ")[0]} ${sinAcentos(inv.concepto.split(" ").pop()!).slice(0, 3)}`
          : variante === 1
            ? sinAcentos(inv.concepto).split(" ").slice(0, 2).join(" ")
            : `FACT ${inv.folio}`;
      const t = this.txn(this.nov(dias[i]), "abono", total, `SPEI RECIBIDO ${c.banco} CONCEPTO ${clave}`);
      this.match(t, inv.key);
    }
  }

  /** Un depósito paga exactamente 2 o 3 de las 4 facturas abiertas de un cliente. */
  variasFacturasUnDeposito() {
    const c = this.party();
    for (;;) {
      const montos = Array.from({ length: 4 }, () => this.montoIngreso());
      const s = this.int(2, 3);
      const elegidos = this.shuffle([0, 1, 2, 3]).slice(0, s);
      const total = r2(elegidos.reduce((acc, i) => acc + montos[i], 0));
      // Combinación única de 2 a 4 facturas, y ninguna factura sola parecida al depósito.
      let combos = 0;
      for (let mask = 1; mask < 16; mask++) {
        const idx = [0, 1, 2, 3].filter((i) => mask & (1 << i));
        if (idx.length >= 2 && Math.abs(idx.reduce((a, i) => a + montos[i], 0) - total) <= 0.01) combos++;
      }
      if (combos !== 1 || new Set(montos).size < 4 || montos.some((m) => Math.abs(m - total) <= Math.max(1, m * 0.015))) continue;
      const d = this.int(2, 12);
      const invs = montos.map((m, i) => {
        const pagada = elegidos.includes(i);
        const ppd = !pagada && this.chance(0.5);
        return this.ingreso(c, this.nov(d + this.int(0, 4)), m, ppd ? { metodoPago: "PPD", formaPago: "99" } : {});
      });
      const t = this.txn(this.nov(d + this.int(8, 16)), "abono", total, `SPEI RECIBIDO ${c.banco} PAGO FACTURAS`);
      this.match(t, ...elegidos.map((i) => invs[i].key));
      invs.forEach((inv, i) => {
        if (!elegidos.includes(i) && inv.metodoPago === "PUE") this.finding("CFDI_SIN_PAGO", inv.key);
      });
      return;
    }
  }

  /** Complemento de pago que cubre 1 a 3 facturas PPD (algunas de octubre). */
  complemento() {
    const c = this.party();
    const j = this.int(1, 3);
    const invs = Array.from({ length: j }, () =>
      this.ingreso(c, this.chance(0.6) ? this.oct(this.int(3, 28)) : this.nov(this.int(1, 6)), this.montoIngreso(), { metodoPago: "PPD", formaPago: "99" }),
    );
    const dPago = this.int(9, 25);
    const key = `P-${pad(++this.nPago, 3)}`;
    this.pagos.push({ key, folio: `P${pad(this.nPago, 3)}`, fecha: this.nov(dPago + this.int(1, 4)), fechaPago: this.nov(dPago), contraparte: c, documentos: invs.map((i) => ({ invoiceKey: i.key, monto: i.total })) });
    const t = this.txn(this.nov(dPago + this.int(0, 1)), "abono", invs.reduce((a, i) => a + i.total, 0), this.descAbono(c));
    this.match(t, key);
  }

  ppdSinComplemento() {
    if (this.chance(0.7)) {
      const c = this.cliente(true);
      const d = this.int(1, 18);
      const inv = this.ingreso(c, this.nov(d), this.montoIngreso(), { metodoPago: "PPD", formaPago: "99" });
      const t = this.txn(this.nov(d + this.int(5, 12)), "abono", inv.total, this.descAbono(c));
      this.match(t, inv.key);
      this.finding("PPD_SIN_COMPLEMENTO", inv.key);
    } else {
      const g = this.pick(GIROS.filter((x) => x.forma === "03"));
      const c = this.party(g.giro);
      const d = this.int(1, 18);
      const inv = this.egreso(c, g, this.nov(d), this.montoGasto(g), { metodoPago: "PPD", formaPago: "99" });
      const t = this.txn(this.nov(d + this.int(5, 12)), "cargo", inv.total, this.descCargo(c, g, inv.folio));
      this.match(t, inv.key);
      this.finding("PPD_SIN_COMPLEMENTO", inv.key);
    }
  }

  pueSinPago() {
    if (this.chance(0.7)) {
      const inv = this.ingreso(this.cliente(true), this.nov(this.int(18, 30)), this.montoIngreso());
      this.finding("CFDI_SIN_PAGO", inv.key);
    } else {
      const g = this.pick(GIROS);
      const inv = this.egreso(this.party(g.giro), g, this.nov(this.int(18, 30)), this.montoGasto(g));
      this.finding("CFDI_SIN_PAGO", inv.key);
    }
  }

  ingresoSinCfdi() {
    const t = this.chance(0.5)
      ? this.txn(this.nov(this.int(1, 30)), "abono", this.int(10, 150) * 100, `DEPOSITO EFECTIVO SUCURSAL ${pad(this.int(100, 999), 4)}`)
      : this.txn(this.nov(this.int(1, 30)), "abono", this.int(10, 150) * 100, `SPEI RECIBIDO ${this.persona()}`);
    this.finding("INGRESO_SIN_CFDI", t.key);
  }

  gastoSinCfdi() {
    const t = this.txn(this.nov(this.int(1, 30)), "cargo", this.int(5, 90) * 100, `SPEI ENVIADO ${this.persona()} ${this.pick(["DISENO LOGO", "HONORARIOS", "FOTOGRAFIA", "TRADUCCION", "ASESORIA"])}`);
    this.finding("GASTO_SIN_CFDI", t.key);
  }

  efectivo(mayor: boolean) {
    const g = this.pick(GIROS.filter((x) => x.giro === "PAPELERIA" || x.giro === "COMPUTO" || x.giro === "MENSAJERIA"));
    const total = mayor ? r2(this.int(2001, 9000) + this.int(0, 99) / 100) : r2(this.int(150, 1999) + this.int(0, 99) / 100);
    const inv = this.egreso(this.party(g.giro), g, this.nov(this.int(1, 30)), total, { formaPago: "01" });
    if (mayor) this.finding("EFECTIVO_MAYOR_2000", inv.key);
  }

  usoS01() {
    const c = this.party(this.pick(["RESTAURANTE", "CAFETERIA"]));
    const d = this.int(1, 28);
    const inv = this.egreso(c, { giro: "", concepto: "Consumo de alimentos", rango: [0, 0], forma: "04", centavos: true, plantilla: "" }, this.nov(d), r2(this.int(350, 2800) + this.int(0, 99) / 100), { usoCfdi: "S01", formaPago: "04" });
    const t = this.txn(this.nov(d), "cargo", inv.total, `COMPRA TDC ${c.corto}`);
    this.match(t, inv.key);
    this.finding("USO_SIN_EFECTOS_FISCALES", inv.key);
  }

  diferenciaMonto() {
    const g = this.pick(GIROS.filter((x) => x.rango[0] >= 500));
    const c = this.party(g.giro);
    const d = this.int(1, 26);
    const inv = this.egreso(c, g, this.nov(d), this.montoGasto(g));
    const diff = r2(Math.min(inv.total * 0.012, this.int(100, 3000) / 100)) * (this.chance(0.7) ? 1 : -1);
    const t = this.txn(this.nov(d + this.int(0, 4)), "cargo", inv.total + diff, this.descCargo(c, g, inv.folio));
    this.match(t, inv.key);
    this.finding("DIFERENCIA_MONTO", t.key);
  }

  cfdiAjeno() {
    const g = this.pick(GIROS.filter((x) => x.forma === "03"));
    const c = this.party(g.giro);
    const d = this.int(1, 26);
    const inv = this.egreso(c, g, this.nov(d), this.montoGasto(g), { receptorRfc: "XAXX010101000" });
    const t = this.txn(this.nov(d + this.int(0, 3)), "cargo", inv.total, this.descCargo(c, g, inv.folio));
    this.match(t, inv.key);
    this.finding("CFDI_AJENO", inv.key);
  }

  pueOtroMes() {
    const c = this.cliente(true);
    const inv = this.ingreso(c, this.oct(this.int(12, 28)), this.montoIngreso());
    const t = this.txn(this.nov(this.int(1, 12)), "abono", inv.total, this.descAbono(c));
    this.match(t, inv.key);
    this.finding("PUE_PAGADO_OTRO_MES", inv.key);
  }

  /** Movimientos que no llevan CFDI y no son hallazgo. */
  ruido() {
    const d = this.nov(this.int(1, 30));
    const r = this.int(0, 3);
    if (r === 0) this.txn(d, "cargo", this.int(5, 40) * 100, `RETIRO CAJERO AUTOMATICO SUC ${pad(this.int(100, 999), 4)}`);
    else if (r === 1) this.txn(d, "cargo", this.int(10, 150) * 100, "PAGO TARJETA DE CREDITO");
    else if (r === 2) this.txn(d, "cargo", this.int(10, 200) * 100, "TRASPASO ENTRE CUENTAS PROPIAS");
    else this.txn(d, "cargo", 8.7, "COMISION POR TRANSFERENCIA SPEI");
  }
}

/** Cuántas veces corre cada escenario por unidad de escala. */
const MEZCLA: [keyof Month & string, number][] = [
  ["ingresoSimple", 3],
  ["egresoSimple", 4],
  ["empateMismoCliente", 1],
  ["variasFacturasUnDeposito", 1],
  ["complemento", 1],
  ["ppdSinComplemento", 1],
  ["pueSinPago", 1],
  ["ingresoSinCfdi", 1],
  ["gastoSinCfdi", 1],
  ["usoS01", 1],
  ["diferenciaMonto", 1],
  ["cfdiAjeno", 1],
  ["pueOtroMes", 1],
  ["ruido", 3],
];

export function buildStressDataset({ seed, escala }: StressOptions): SampleDataset {
  const m = new Month(mulberry32(seed * 7919 + escala));
  // Se intercalan los escenarios para que el orden de los archivos no delate su relación.
  const plan: (() => void)[] = [];
  for (let u = 0; u < escala; u++) {
    for (const [name, n] of MEZCLA) for (let i = 0; i < n; i++) plan.push(() => (m[name] as () => void).call(m));
    plan.push(() => m.efectivo(true), () => m.efectivo(false));
  }
  for (const step of m.shuffle(plan)) step();

  m.txn("2026-11-30", "cargo", 250, "COMISION MANEJO DE CUENTA");
  m.txn("2026-11-30", "cargo", 40, "IVA COMISION");

  // El estado de cuenta va en orden de fecha; los CFDI, en un orden que no sigue a los escenarios.
  const txns = [...m.txns].sort((a, b) => a.fecha.localeCompare(b.fecha));
  const invoices = m.shuffle([...m.invoices]);
  const truth: SampleGroundTruth = { matches: m.matches, findings: m.findings };
  return assembleDataset({ invoices, pagos: m.pagos, txns, truth, saldoInicial: 185_430.2, bankName: `estado-de-cuenta-dificil-s${seed}-x${escala}` });
}
