// Meses consecutivos con clientes que pagan desde la cuenta de otra persona o un procesador.
// Las igualas y el procesador compartido generan empates deliberados.
// El pago doble permite medir si reconocer a la pagadora también ayuda en la regla de suma.
// Cada escenario declara su respuesta correcta para evaluar la memoria con datos reproducibles.

import { assembleDataset, type InvoiceSpec, type SampleDataset, type SampleGroundTruth, type TxnSpec } from "./sample";
import { mulberry32 } from "./stress";

const PERIODOS = ["2026-09", "2026-10", "2026-11", "2026-12"];
const MESES = ["septiembre", "octubre", "noviembre", "diciembre"];
const PERSONAS = ["ROBERTO SALAS MENDEZ", "PATRICIA RUIZ OCHOA", "FERNANDO LUNA CASTRO"];
const A = { rfc: "CMA150310AB1", nombre: "CONSULTORIA MAYA SC", banco: "SPEI RECIBIDO LAURA GOMEZ DIAZ" };
const B = { rfc: "GAL180622KM3", nombre: "GRUPO ALTIPLANO SA DE CV", banco: "ABONO TRANSF TESORERIA CORPORATIVA HALCON" };
const E = { rfc: "ECO190415QW2", nombre: "EDITORIAL CORAL SA DE CV" };
const F = { rfc: "LJA170808ZT5", nombre: "LABORATORIOS JADE SA DE CV" };
const CLIENTES = [
  { rfc: "SGO160101SG1", nombre: "SOLUCIONES DEL GOLFO SA DE CV", banco: "SPEI RECIBIDO SOLUCIONES DEL GOLFO" },
  { rfc: "DOL140303DO2", nombre: "DESARROLLOS OLMECA SC", banco: "SPEI RECIBIDO DESARR OLMECA" },
  { rfc: "CSI120505CS3", nombre: "CONSTRUCTORA SIERRA SA DE CV", banco: "SPEI RECIBIDO CONSTRUCTORA SIERRA" },
];
const C4 = { rfc: "IVO110707IV4", nombre: "INDUSTRIAS VOLCAN SA DE CV" };
const PROVEEDORES = [
  { rfc: "PCE050505PP2", nombre: "PAPELERIA CENTRAL SA DE CV", banco: "SPEI ENVIADO PAPELERIA CENTRAL", concepto: "Papeleria y consumibles de oficina" },
  { rfc: "MRA140707MR6", nombre: "MENSAJERIA RAPIDA SA DE CV", banco: "SPEI ENVIADO MENSAJERIA RAPIDA", concepto: "Envio de documentos" },
  { rfc: "TVA990101TT8", nombre: "TELECOMUNICACIONES DEL VALLE SA DE CV", banco: "SPEI ENVIADO TELECOM VALLE", concepto: "Servicio de internet empresarial" },
];

const r2 = (n: number) => Math.round(n * 100) / 100;
const pad = (n: number, ancho = 2) => String(n).padStart(ancho, "0");

function separados(montos: number[]): boolean {
  return montos.every((a, indice) => montos.slice(indice + 1).every((b) => Math.abs(a - b) > 0.03 * Math.max(a, b)));
}

function sortearMontos(int: (minimo: number, maximo: number) => number) {
  for (let intento = 0; intento < 1000; intento++) {
    const iguala = r2(int(16, 24) * 500 * 1.16);
    const doble = [r2(int(45, 70) * 100 * 1.16), r2(int(45, 70) * 100 * 1.16)];
    const clip = r2(int(4, 7) * 500 * 1.16);
    const cobros = Array.from({ length: 4 }, () => r2(int(30, 80) * 500 * 1.16));
    const gastos = Array.from({ length: 3 }, () => r2(int(300, 1900) + int(0, 99) / 100));
    const deposito = int(5, 19) * 100;
    const retiro = int(3, 6) * 1000;
    const suma = r2(doble[0] + doble[1]);
    if (separados([iguala, clip, ...doble, suma, ...cobros, deposito]) && separados([...gastos, retiro, 250, 40])) {
      return { iguala, doble, suma, clip, cobros, gastos, deposito, retiro };
    }
  }
  throw new Error("No se encontraron montos de un mes recurrente con la separación requerida");
}

export function buildRecurringMonths({ seed, meses }: { seed: number; meses: number }): SampleDataset[] {
  if (!Number.isInteger(meses) || meses < 1 || meses > 4) throw new Error("Se requieren entre 1 y 4 meses recurrentes");
  const rnd = mulberry32(seed * 104_729 + 17);
  const int = (minimo: number, maximo: number) => minimo + Math.floor(rnd() * (maximo - minimo + 1));
  const pick = <T>(opciones: readonly T[]): T => opciones[int(0, opciones.length - 1)];
  const chance = (probabilidad: number) => rnd() < probabilidad;

  return PERIODOS.slice(0, meses).map((periodo, indice) => {
    const n = indice + 1;
    const mes = MESES[indice];
    const montos = sortearMontos(int);
    const invoices: InvoiceSpec[] = [];
    const txns: TxnSpec[] = [];
    const truth: SampleGroundTruth = { matches: {}, findings: [] };
    let ingresos = 0;
    let egresos = 0;
    const fecha = (dia: number) => `${periodo}-${pad(dia)}`;

    function factura(
      contraparte: InvoiceSpec["contraparte"],
      dia: number,
      total: number,
      concepto: string,
      direccion: InvoiceSpec["direccion"] = "ingreso",
    ): string {
      const ingreso = direccion === "ingreso";
      const folio = ingreso ? `A${n}${pad(++ingresos)}` : `G${n}${pad(++egresos)}`;
      const key = `m${n}-${ingreso ? "F" : "G"}-${folio}`;
      invoices.push({ key, folio, direccion, contraparte, fecha: fecha(dia), concepto, total, metodoPago: "PUE", formaPago: "03", usoCfdi: "G03" });
      return key;
    }

    function movimiento(dia: number, tipo: TxnSpec["tipo"], monto: number, descripcion: string, ...facturas: string[]): string {
      const key = `m${n}-T${pad(txns.length + 1)}`;
      txns.push({ key, fecha: fecha(dia), descripcion, tipo, monto });
      if (facturas.length) truth.matches[key] = facturas;
      return key;
    }

    const diaIgualas = int(1, 10);
    const diaDoble = int(5, 12);
    const diaClip = int(3, 15);
    const igualaA = factura(A, diaIgualas, montos.iguala, `Iguala mensual ${mes}`);
    const igualaB = factura(B, diaIgualas, montos.iguala, `Iguala mensual ${mes}`);
    const doble1 = factura(A, diaDoble, montos.doble[0], "Desarrollo de reporte trimestral");
    const doble2 = factura(A, diaDoble, montos.doble[1], "Capacitacion de usuarios");
    const clipE = factura(E, diaClip, montos.clip, `Suscripcion de contenidos ${mes}`);
    const clipF = factura(F, diaClip, montos.clip, `Analisis de calidad ${mes}`);
    const cobros = CLIENTES.map((cliente, i) => {
      const dia = int(1, 20);
      const key = factura(cliente, dia, montos.cobros[i], `Servicios de consultoria ${mes}`);
      return { dia, key, ...cliente };
    });
    const sinCobro = factura(C4, int(20, 26), montos.cobros[3], `Desarrollo de sitio ${mes}`);
    truth.findings.push({ code: "CFDI_SIN_PAGO", ref: sinCobro });
    const gastos = PROVEEDORES.map((proveedor, i) => {
      const dia = int(1, 24);
      const key = factura(proveedor, dia, montos.gastos[i], proveedor.concepto, "egreso");
      return { dia, key, ...proveedor };
    });

    const numerosFolio = invoices.map((inv) => inv.folio.match(/\d{3,}/)![0]);
    function ref(): string {
      let referencia: string;
      do {
        referencia = pad(int(0, 9_999_999), 7);
      } while (numerosFolio.some((folio) => referencia.includes(folio)));
      return referencia;
    }
    const conRefOpcional = (descripcion: string) => chance(0.5) ? `${descripcion} REF ${ref()}` : descripcion;

    movimiento(diaIgualas + int(1, 5), "abono", montos.iguala, conRefOpcional(A.banco), igualaA);
    movimiento(diaIgualas + int(1, 5), "abono", montos.iguala, B.banco, igualaB);
    movimiento(diaDoble + int(3, 10), "abono", montos.suma, `${A.banco} PAGO FACTURAS`, doble1, doble2);
    movimiento(diaClip + int(1, 5), "abono", montos.clip, `DEP PAGOS CLIP ${ref()}`, clipE);
    movimiento(diaClip + int(1, 5), "abono", montos.clip, `DEP PAGOS CLIP ${ref()}`, clipF);
    cobros.forEach(({ dia, key, banco }, i) => {
      movimiento(dia + int(0, 6), "abono", montos.cobros[i], i === 1 ? conRefOpcional(banco) : banco, key);
    });
    gastos.forEach(({ dia, key, banco }, i) => {
      movimiento(dia + int(0, 4), "cargo", montos.gastos[i], banco, key);
    });
    const deposito = movimiento(int(1, 28), "abono", montos.deposito, `SPEI RECIBIDO ${pick(PERSONAS)}`);
    truth.findings.push({ code: "INGRESO_SIN_CFDI", ref: deposito });
    movimiento(int(1, 28), "cargo", montos.retiro, "RETIRO CAJERO AUTOMATICO SUC 0451");
    movimiento(28, "cargo", 250, "COMISION MANEJO DE CUENTA");
    movimiento(28, "cargo", 40, "IVA COMISION");

    txns.sort((a, b) => a.fecha.localeCompare(b.fecha));
    return {
      ...assembleDataset({ invoices, pagos: [], txns, truth, saldoInicial: 120_000, bankName: `estado-de-cuenta-recurrente-s${seed}-mes-${n}` }),
      periodo,
    };
  });
}
