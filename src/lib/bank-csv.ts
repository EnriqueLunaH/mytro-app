// Agente 2a — Lector de estados de cuenta en CSV (determinista).
// Reconoce encabezados comunes de bancos mexicanos y fechas DD/MM/AAAA o AAAA-MM-DD.

import type { BankTxn } from "./types";

export class BankParseError extends Error {}

/** Separa una línea CSV respetando comillas. */
function splitCsvLine(line: string, sep: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (quoted && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else quoted = !quoted;
    } else if (ch === sep && !quoted) {
      out.push(cur);
      cur = "";
    } else cur += ch;
  }
  out.push(cur);
  return out.map((s) => s.trim());
}

const norm = (s: string) =>
  s
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z]/g, "");

const HEADERS = {
  fecha: ["fecha", "fechaoperacion", "fechadeoperacion", "date"],
  descripcion: ["descripcion", "concepto", "detalle", "description", "movimiento"],
  cargo: ["cargo", "cargos", "retiro", "retiros", "debito", "debit"],
  abono: ["abono", "abonos", "deposito", "depositos", "credito", "credit"],
  importe: ["importe", "monto", "amount"],
  saldo: ["saldo", "balance"],
};

function findCol(headers: string[], names: string[]): number {
  return headers.findIndex((h) => names.includes(norm(h)));
}

export function parseAmount(raw: string): number {
  const s = raw.replace(/[$\s]/g, "");
  if (!s) return 0;
  const neg = /^\(.*\)$/.test(s) || s.startsWith("-");
  const n = Number(s.replace(/[(),-]/g, "").replace(/,/g, ""));
  if (!Number.isFinite(n)) throw new BankParseError(`monto ilegible: "${raw}"`);
  return neg ? -n : n;
}

export function parseDate(raw: string): string {
  const s = raw.trim();
  let m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = s.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{2,4})$/);
  if (m) {
    const year = m[3].length === 2 ? `20${m[3]}` : m[3];
    return `${year}-${m[2].padStart(2, "0")}-${m[1].padStart(2, "0")}`;
  }
  throw new BankParseError(`fecha ilegible: "${raw}"`);
}

export function parseBankCsv(csv: string): BankTxn[] {
  const lines = csv.replace(/^﻿/, "").split(/\r?\n/).filter((l) => l.trim());
  if (lines.length < 2) throw new BankParseError("el CSV no tiene movimientos");
  const sep = (lines[0].match(/;/g)?.length ?? 0) > (lines[0].match(/,/g)?.length ?? 0) ? ";" : ",";
  const headers = splitCsvLine(lines[0], sep);
  const col = {
    fecha: findCol(headers, HEADERS.fecha),
    descripcion: findCol(headers, HEADERS.descripcion),
    cargo: findCol(headers, HEADERS.cargo),
    abono: findCol(headers, HEADERS.abono),
    importe: findCol(headers, HEADERS.importe),
    saldo: findCol(headers, HEADERS.saldo),
  };
  if (col.fecha < 0 || col.descripcion < 0) throw new BankParseError(`no encontré columnas de fecha y descripción en: ${headers.join(" | ")}`);
  if ((col.cargo < 0 || col.abono < 0) && col.importe < 0) throw new BankParseError("no encontré columnas de cargo/abono ni de importe");

  const txns: BankTxn[] = [];
  lines.slice(1).forEach((line, i) => {
    const cells = splitCsvLine(line, sep);
    let tipo: BankTxn["tipo"];
    let monto: number;
    if (col.cargo >= 0 && col.abono >= 0) {
      const cargo = parseAmount(cells[col.cargo] ?? "");
      const abono = parseAmount(cells[col.abono] ?? "");
      if (cargo && abono) throw new BankParseError(`fila ${i + 2}: tiene cargo y abono a la vez`);
      tipo = cargo ? "cargo" : "abono";
      monto = Math.abs(cargo || abono);
    } else {
      const imp = parseAmount(cells[col.importe] ?? "");
      tipo = imp < 0 ? "cargo" : "abono";
      monto = Math.abs(imp);
    }
    if (!monto) return; // filas informativas sin importe
    txns.push({
      id: `txn-${String(txns.length + 1).padStart(3, "0")}`,
      fecha: parseDate(cells[col.fecha] ?? ""),
      descripcion: cells[col.descripcion] ?? "",
      tipo,
      monto: Math.round(monto * 100) / 100,
      saldo: col.saldo >= 0 && cells[col.saldo] ? parseAmount(cells[col.saldo]) : undefined,
    });
  });
  return txns;
}

/**
 * Verificación de integridad: cada saldo debe ser el anterior ± el movimiento.
 * Devuelve los índices de filas donde la cadena de saldos se rompe.
 * Es la red de seguridad que permite detectar errores del extractor con IA.
 */
export function checkBalanceChain(txns: BankTxn[], saldoInicial?: number): { ok: boolean; breaks: number[] } {
  const breaks: number[] = [];
  let prev = saldoInicial;
  txns.forEach((t, i) => {
    if (t.saldo == null) {
      prev = undefined;
      return;
    }
    if (prev != null) {
      const expected = prev + (t.tipo === "abono" ? t.monto : -t.monto);
      if (Math.abs(expected - t.saldo) > 0.015) breaks.push(i);
    }
    prev = t.saldo;
  });
  return { ok: breaks.length === 0, breaks };
}
