// Integridad de un estado de cuenta leído por la IA (texto o PDF): los saldos impresos deben
// explicarse con los movimientos extraídos. Lo usan el extractor, para decidir si reintenta, y el
// orquestador, para decidir si puede conciliar. Todo se calcula en centavos enteros.

import { palabras } from "./texto";
import type { BankTxn } from "./types";

/**
 * - `cuadra`: se comprobó y es correcto.
 * - `omitida`: faltan datos para comprobarlo; no dice nada a favor ni en contra.
 * - `descuadre`: los datos se contradicen.
 */
export type EstadoComprobacion = "cuadra" | "omitida" | "descuadre";

export interface EvidenciaSaldos {
  txns: BankTxn[];
  saldoInicial?: number;
  saldoFinal?: number;
  /** Diferencias (centavos) de una extracción anterior que la nueva dejó sin poder comprobar. */
  pendientes?: number[];
  /** Movimientos de una extracción anterior que ya no aparecen y cuya eliminación no tiene respaldo. */
  desaparecidos?: number;
}

export interface VerificacionSaldos {
  /** false solo si hay una contradicción o se perdió evidencia; una comprobación omitida no impide continuar. */
  ok: boolean;
  /** Pérdida de evidencia documental: no implica una diferencia monetaria demostrable. */
  desaparecidos: number;
  filas: {
    estado: EstadoComprobacion;
    /** Índices de las filas cuyo saldo se comparó con el saldo conocido anterior. */
    contrastadas: number[];
    /** Diferencia en centavos: saldo impreso − saldo esperado. */
    rupturas: { indice: number; diferencia: number }[];
    pendientes: number[];
  };
  cierre: {
    estado: EstadoComprobacion;
    /** Centavos. Ausentes si no hubo contra qué comparar el saldo final. */
    esperado?: number;
    declarado?: number;
    diferencia?: number;
  };
}

const TOLERANCIA_CENTAVOS = 1;

const centavos = (n: number) => Math.round(n * 100);
const excede = (diferencia: number) => Math.abs(diferencia) > TOLERANCIA_CENTAVOS;

/**
 * Comprueba por separado los saldos por fila y el cierre global (inicial + abonos − cargos = final).
 * Una cadena de filas correcta no demuestra que el documento esté completo: pueden faltar movimientos al final.
 */
export function verificarSaldos({ txns, saldoInicial, saldoFinal, pendientes = [], desaparecidos = 0 }: EvidenciaSaldos): VerificacionSaldos {
  const contrastadas: number[] = [];
  const rupturas: { indice: number; diferencia: number }[] = [];
  let neto = 0;
  // Saldo que debería haber según el último saldo conocido y los movimientos posteriores.
  let corriente = saldoInicial == null ? undefined : centavos(saldoInicial);
  txns.forEach((t, indice) => {
    neto += importe(t);
    if (corriente != null) corriente += importe(t);
    if (t.saldo == null) return;
    const saldo = centavos(t.saldo);
    if (corriente != null) {
      contrastadas.push(indice);
      if (excede(saldo - corriente)) rupturas.push({ indice, diferencia: saldo - corriente });
    }
    corriente = saldo;
  });

  // Sin saldo inicial, el último saldo por fila puede contradecir el cierre, pero no confirmarlo:
  // no prueba que el principio del documento esté completo.
  const esperado = saldoInicial == null ? corriente : centavos(saldoInicial) + neto;
  let cierre: VerificacionSaldos["cierre"] = { estado: "omitida" };
  if (saldoFinal != null && esperado != null) {
    const declarado = centavos(saldoFinal);
    const diferencia = declarado - esperado;
    cierre = { estado: excede(diferencia) ? "descuadre" : saldoInicial == null ? "omitida" : "cuadra", esperado, declarado, diferencia };
  }

  const filas: VerificacionSaldos["filas"] = {
    estado: rupturas.length || pendientes.length ? "descuadre" : contrastadas.length ? "cuadra" : "omitida",
    contrastadas,
    rupturas,
    pendientes,
  };
  return { ok: filas.estado !== "descuadre" && cierre.estado !== "descuadre" && !desaparecidos, desaparecidos, filas, cierre };
}

/** Importe en centavos con signo: positivo si es abono. */
const importe = (t: BankTxn) => (t.tipo === "abono" ? centavos(t.monto) : -centavos(t.monto));
const mismoImporte = (a: BankTxn, b: BankTxn) => a.tipo === b.tipo && !excede(importe(a) - importe(b));
const mismoSaldo = (a: BankTxn, b: BankTxn) => a.saldo != null && b.saldo != null && !excede(centavos(a.saldo) - centavos(b.saldo));
const mismaDescripcion = (a: BankTxn, b: BankTxn) => palabras(a.descripcion).join(" ") === palabras(b.descripcion).join(" ");
const mismoTexto = (a: BankTxn, b: BankTxn) => a.fecha === b.fecha && mismaDescripcion(a, b);

/**
 * Para cada fila de `previa`, el índice de la misma fila en `nueva` o −1 si ya no está. Cada fila nueva se usa
 * una sola vez, sin importar su posición. Van primero las filas idénticas, empezando por las que ya cuadraban,
 * para que una fila rota no tome el lugar de otra correcta con el mismo texto.
 */
function emparejar(previa: BankTxn[], nueva: BankTxn[], rotas: Set<number>): number[] {
  const parejas = previa.map(() => -1);
  const usadas = new Set<number>();
  const enOrden = previa.map((_, i) => i);
  const pasada = (indices: number[], misma: (a: BankTxn, b: BankTxn) => boolean) => {
    for (const i of indices) {
      if (parejas[i] >= 0) continue;
      const j = nueva.findIndex((t, k) => !usadas.has(k) && misma(previa[i], t));
      if (j < 0) continue;
      parejas[i] = j;
      usadas.add(j);
    }
  };
  const sanas = enOrden.filter((i) => !rotas.has(i));
  pasada([...sanas, ...rotas], (a, b) => mismoTexto(a, b) && mismoImporte(a, b) && mismoSaldo(a, b));
  pasada(enOrden, (a, b) => mismoTexto(a, b) && mismoImporte(a, b) && b.saldo == null);
  // Fila corregida: cambió el importe o el saldo. Si cambiaron ambos, nada indica que sea el mismo movimiento.
  pasada(enOrden, (a, b) => mismoTexto(a, b) && (mismoImporte(a, b) || mismoSaldo(a, b)));
  // Otro importe y sin saldo: vale si la fila estaba rota (se le restaura el saldo) o si nunca lo tuvo.
  pasada(enOrden.filter((i) => rotas.has(i) || previa[i].saldo == null), (a, b) => mismoTexto(a, b) && b.saldo == null);
  // Texto releído: en una fila que cuadraba, el importe, el saldo y la fecha o la descripción la identifican.
  pasada(sanas, (a, b) => mismoImporte(a, b) && mismoSaldo(a, b) && (a.fecha === b.fecha || mismaDescripcion(a, b)));
  return parejas;
}

/**
 * Completa una segunda extracción con lo que la primera ya había observado. Omitir un dato no corrige una
 * discrepancia: se restauran los extremos y los saldos de las filas que no cuadraban, y si aun así no se
 * puede comprobar una diferencia anterior, queda en `pendientes`.
 *
 * Tampoco puede perder movimientos, cuadraran o no. Quitar uno solo se acepta si era una copia de otro que sigue
 * ahí, o si el resultado cuadra con los saldos inicial y final de la primera extracción: los que cambian o aparecen
 * en la misma lectura que lo quitó no son un respaldo independiente. El resto se cuenta en `desaparecidos`.
 */
export function conservarEvidencia(previa: EvidenciaSaldos, nueva: EvidenciaSaldos): EvidenciaSaldos {
  const antes = verificarSaldos(previa);
  const rotas = new Set(antes.filas.rupturas.map((r) => r.indice));
  const parejas = emparejar(previa.txns, nueva.txns, rotas);

  const txns = [...nueva.txns];
  for (const i of rotas) {
    const j = parejas[i];
    if (j >= 0 && txns[j].saldo == null) txns[j] = { ...txns[j], saldo: previa.txns[i].saldo };
  }
  const evidencia: EvidenciaSaldos = { txns, saldoInicial: nueva.saldoInicial ?? previa.saldoInicial, saldoFinal: nueva.saldoFinal ?? previa.saldoFinal };

  const ahora = verificarSaldos(evidencia);
  const contrastadas = new Set(ahora.filas.contrastadas);
  const conRuptura = new Set(ahora.filas.rupturas.map((r) => r.indice));
  /** Copia de un movimiento que sí cuadraba y que sigue presente y comprobado en la nueva lectura. */
  const eraDuplicada = (i: number) =>
    previa.txns.some((t, k) => {
      const fila = previa.txns[i];
      return !rotas.has(k) && mismoTexto(t, fila) && mismoImporte(t, fila) && mismoSaldo(t, fila) && contrastadas.has(parejas[k]) && !conRuptura.has(parejas[k]);
    });
  const cambios = compararLecturas(previa, evidencia);
  const extremosPrevios = previa.saldoInicial != null && previa.saldoFinal != null && !cambios.saldoInicial && !cambios.saldoFinal;
  const respaldada = (i: number) => (extremosPrevios && ahora.cierre.estado === "cuadra") || eraDuplicada(i);
  const desaparecidos = parejas.filter((j, i) => j < 0 && !respaldada(i)).length;
  const pendientes = antes.filas.rupturas
    .filter(({ indice }) => {
      const j = parejas[indice];
      // Si sigue presente basta con que se haya contrastado: si aún no cuadra, ya consta en `rupturas`.
      return j >= 0 ? !contrastadas.has(j) : !respaldada(indice);
    })
    .map((r) => r.diferencia);
  // El cierre contradecía al último saldo por fila y ahora no hay con qué compararlo.
  if (antes.cierre.estado === "descuadre" && ahora.cierre.diferencia == null) pendientes.push(antes.cierre.diferencia!);

  return { ...evidencia, ...(pendientes.length ? { pendientes } : {}), ...(desaparecidos ? { desaparecidos } : {}) };
}

/** Qué cambió la segunda extracción respecto de la primera. */
export interface CambiosRelectura {
  movimientos: boolean;
  saldoInicial: boolean;
  saldoFinal: boolean;
}

/** Un extremo omitido o que antes no se había leído no cuenta como cambio. */
export function compararLecturas(previa: EvidenciaSaldos, nueva: EvidenciaSaldos): CambiosRelectura {
  const cambio = (a?: number, b?: number) => a != null && b != null && excede(centavos(a) - centavos(b));
  return {
    movimientos: previa.txns.length !== nueva.txns.length || previa.txns.some((t, i) => !mismoImporte(t, nueva.txns[i])),
    saldoInicial: cambio(previa.saldoInicial, nueva.saldoInicial),
    saldoFinal: cambio(previa.saldoFinal, nueva.saldoFinal),
  };
}
