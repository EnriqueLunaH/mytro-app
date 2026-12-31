import { z } from "zod";
import { clean, nameScore, STOPWORDS } from "./texto";
import type { BankTxn, Match, PaymentEvent } from "./types";

export interface AliasAprendido {
  /** Palabras significativas de la descripción, sin repetir y en orden alfabético. */
  tokens: string[];
  /** RFC de la contraparte que la persona confirmó. */
  rfc: string;
  /** Nombre de la contraparte (para mostrarlo). */
  nombre: string;
  /** Descripción del movimiento del que se aprendió, cortada a 60 caracteres. */
  ejemplo: string;
  /** Periodo del estado de cuenta donde se aprendió, p. ej. "2026-09". */
  periodo: string;
  /** Fecha de la confirmación, YYYY-MM-DD. */
  fecha: string;
}

export interface MemoriaAlias {
  version: 1;
  alias: AliasAprendido[];
}

export const MEMORIA_VACIA: MemoriaAlias = { version: 1, alias: [] };
export const MAX_ALIAS = 500;

export const RUIDO_BANCARIO = new Set(`
SPEI RECIBIDO RECIBIDA ENVIADO ENVIADA ABONO CARGO TRANSF TRANSFERENCIA TRASPASO DEP DEPOSITO
PAGO PAGOS REF REFERENCIA CONCEPTO COMPRA TDC TDD DOMICILIACION FACT FACTURA FACTURAS CLABE CTA
CUENTA BANCO SUC SUCURSAL EFECTIVO CHEQUE RETIRO CAJERO AUTOMATICO COMISION IVA POR PARA CON
ENE FEB MAR ABR MAY JUN JUL AGO SEP OCT NOV DIC ENERO FEBRERO MARZO ABRIL MAYO JUNIO JULIO AGOSTO
SEPTIEMBRE OCTUBRE NOVIEMBRE DICIEMBRE
`.trim().split(/\s+/));

export function tokensAlias(descripcion: string): string[] | null {
  // Más de 30 letras no cabe en el esquema de parseMemoria: un alias así invalidaría toda la memoria.
  const palabras = clean(descripcion).split(" ").filter(
    (palabra) => palabra.length >= 3 && palabra.length <= 30 && !/\d/.test(palabra) && !STOPWORDS.has(palabra) && !RUIDO_BANCARIO.has(palabra),
  );
  const tokens = [...new Set(palabras)].sort();
  if (tokens.length > 6 || !tokens.some((palabra) => palabra.length >= 4)) return null;
  return tokens;
}

export function coincide(alias: AliasAprendido, descripcion: string): boolean {
  const palabras = new Set(clean(descripcion).split(" "));
  return alias.tokens.every((token) => palabras.has(token));
}

/** Conciliación automática en la que un alias identificó a la contraparte. */
export const respaldadaPorAlias = ({ method, razones }: Match) =>
  method !== "humano" && razones.some((razon) => razon.startsWith("contraparte reconocida por un alias aprendido"));

export function rfcPorAlias(memoria: MemoriaAlias, descripcion: string): { rfc: string; tokens: string[] } | null {
  let mejor: AliasAprendido | undefined;
  for (const alias of memoria.alias) {
    if (!coincide(alias, descripcion)) continue;
    if (mejor && mejor.rfc !== alias.rfc) return null;
    if (!mejor || alias.tokens.length > mejor.tokens.length) mejor = alias;
  }
  return mejor ? { rfc: mejor.rfc, tokens: mejor.tokens } : null;
}

function mismosTokens(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((token, indice) => token === b[indice]);
}

export function enConflicto(memoria: MemoriaAlias, alias: AliasAprendido): boolean {
  return memoria.alias.some((otro) => otro.rfc !== alias.rfc && mismosTokens(otro.tokens, alias.tokens));
}

export function aprenderAlias(
  memoria: MemoriaAlias,
  { txn, evento, periodo, fecha }: { txn: BankTxn; evento: PaymentEvent; periodo: string; fecha: string },
): {
  memoria: MemoriaAlias;
  aprendido: AliasAprendido | null;
  motivo: "aprendido" | "nombre-ya-reconocido" | "sin-tokens" | "invalido" | "duplicado" | "lleno";
} {
  if (nameScore(evento.contraparteNombre, evento.contraparteRfc, txn.descripcion) >= 0.5) {
    return { memoria, aprendido: null, motivo: "nombre-ya-reconocido" };
  }
  const tokens = tokensAlias(txn.descripcion);
  if (!tokens) return { memoria, aprendido: null, motivo: "sin-tokens" };
  const rfc = evento.contraparteRfc;
  // Un CFDI puede no traer Nombre; el esquema exige uno, así que se muestra el RFC.
  const nombre = (evento.contraparteNombre.trim() || rfc).slice(0, 200);
  const aprendido = { tokens, rfc, nombre, ejemplo: txn.descripcion.slice(0, 60), periodo, fecha };
  // Un solo alias fuera del esquema haría que parseMemoria rechace la memoria completa.
  if (!esquemaAlias.safeParse(aprendido).success) return { memoria, aprendido: null, motivo: "invalido" };
  if (memoria.alias.some((alias) => alias.rfc === rfc && mismosTokens(alias.tokens, tokens))) {
    return { memoria, aprendido: null, motivo: "duplicado" };
  }
  if (memoria.alias.length >= MAX_ALIAS) return { memoria, aprendido: null, motivo: "lleno" };
  return { memoria: { ...memoria, alias: [...memoria.alias, aprendido] }, aprendido, motivo: "aprendido" };
}

export function olvidarAlias(memoria: MemoriaAlias, indice: number): MemoriaAlias {
  if (!Number.isInteger(indice) || indice < 0 || indice >= memoria.alias.length) return memoria;
  return { ...memoria, alias: memoria.alias.filter((_, i) => i !== indice) };
}

const esquemaAlias = z.object({
  tokens: z.array(z.string().regex(/^[A-Z]{3,30}$/)).min(1).max(6).transform((tokens) => [...new Set(tokens)].sort()),
  rfc: z.string().regex(/^[A-ZÑ&]{3,4}\d{6}[A-Z0-9]{3}$/),
  nombre: z.string().min(1).max(200),
  ejemplo: z.string().max(120),
  periodo: z.string().max(40),
  fecha: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
});

const esquemaMemoria = z.object({
  version: z.literal(1),
  alias: z.array(esquemaAlias).max(MAX_ALIAS),
});

export function parseMemoria(valor: unknown): MemoriaAlias | null {
  const resultado = esquemaMemoria.safeParse(valor);
  return resultado.success ? resultado.data : null;
}
