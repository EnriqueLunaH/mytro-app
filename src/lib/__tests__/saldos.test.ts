import { describe, expect, it } from "vitest";
import { compararLecturas, conservarEvidencia, verificarSaldos, type EvidenciaSaldos } from "../saldos";
import type { BankTxn } from "../types";

/** Movimiento: importe con signo (positivo = abono), saldo impreso y descripción. */
const t = (importe: number, saldo?: number, descripcion = "MOV"): BankTxn => ({
  id: "txn",
  fecha: "2026-11-01",
  descripcion,
  tipo: importe > 0 ? "abono" : "cargo",
  monto: Math.abs(importe),
  saldo,
});

describe("Verificación de saldos en centavos", () => {
  it("separa las filas del cierre: una cadena correcta puede ocultar movimientos faltantes", () => {
    const v = verificarSaldos({ txns: [t(500, 1500)], saldoInicial: 1000, saldoFinal: 1800 });
    expect(v.ok).toBe(false);
    expect(v.filas.estado).toBe("cuadra");
    expect(v.cierre).toEqual({ estado: "descuadre", esperado: 150_000, declarado: 180_000, diferencia: 30_000 });
  });

  it.each([
    [0.01, "cuadra"],
    [-0.01, "cuadra"],
    [0.02, "descuadre"],
    [-0.02, "descuadre"],
  ])("una diferencia de %d da «%s» en filas y en cierre", (delta, estado) => {
    // 0.1 + 0.2 no es exacto en punto flotante.
    const saldo = 0.3 + delta;
    expect(verificarSaldos({ txns: [t(0.2, saldo)], saldoInicial: 0.1 }).filas.estado).toBe(estado);
    expect(verificarSaldos({ txns: [t(0.2)], saldoInicial: 0.1, saldoFinal: saldo }).cierre.estado).toBe(estado);
  });

  it("cero es un saldo, no un dato ausente", () => {
    expect(verificarSaldos({ txns: [t(500), t(-500)], saldoInicial: 0, saldoFinal: 0 }).cierre.estado).toBe("cuadra");
    expect(verificarSaldos({ txns: [t(500)], saldoInicial: 0, saldoFinal: 0 }).cierre).toMatchObject({ estado: "descuadre", diferencia: -50_000 });
    expect(verificarSaldos({ txns: [t(-500, 0), t(100, 100)] }).filas).toMatchObject({ estado: "cuadra", contrastadas: [1] });
  });

  it("cuenta solo las filas contrastadas y cruza las que no traen saldo", () => {
    const txns = [t(500, 1500), t(100), t(200, 1800)];
    expect(verificarSaldos({ txns }).filas).toMatchObject({ estado: "cuadra", contrastadas: [2] });
    txns[2].saldo = 1700;
    expect(verificarSaldos({ txns }).filas).toMatchObject({ estado: "descuadre", rupturas: [{ indice: 2, diferencia: -10_000 }] });
  });

  it("sin saldo inicial, el último saldo puede contradecir el cierre pero no confirmarlo", () => {
    expect(verificarSaldos({ txns: [t(500, 1500)], saldoFinal: 1500 }).cierre.estado).toBe("omitida");
    expect(verificarSaldos({ txns: [t(500, 1500)], saldoFinal: 1800 }).cierre).toMatchObject({ estado: "descuadre", diferencia: 30_000 });
  });
});

describe("La segunda extracción no puede borrar una discrepancia", () => {
  const segunda = (previa: EvidenciaSaldos, nueva: EvidenciaSaldos) => verificarSaldos(conservarEvidencia(previa, nueva));
  const cierre: EvidenciaSaldos = { txns: [t(500, 1500)], saldoInicial: 1000, saldoFinal: 1800 };
  const fila: EvidenciaSaldos = { txns: [t(500, 1500, "A"), t(-100, 1300, "B")] };

  it("restaura los extremos omitidos, incluido el inicial", () => {
    expect(segunda(cierre, { txns: [t(500, 1500)] }).cierre.diferencia).toBe(30_000);
    expect(segunda({ ...cierre, saldoInicial: 0 }, { txns: [t(500)] }).cierre.diferencia).toBe(130_000);
  });

  it("acepta un extremo corregido", () => {
    expect(segunda(cierre, { ...cierre, saldoFinal: 1500 }).ok).toBe(true);
  });

  it("deja pendiente la fila que ya no se puede contrastar", () => {
    const v = segunda(fila, { txns: [t(500, undefined, "A"), t(-100, undefined, "B")] });
    expect(v.filas).toMatchObject({ estado: "descuadre", rupturas: [], pendientes: [-10_000] });
  });

  it("deja pendiente la fila eliminada si nada respalda la eliminación", () => {
    const sinFila = { txns: [t(500, 1500, "A")] };
    expect(segunda(fila, sinFila).filas.pendientes).toEqual([-10_000]);
    // Unos extremos que solo aparecen en la lectura que eliminó la fila no son respaldo independiente.
    expect(segunda(fila, { ...sinFila, saldoInicial: 1000, saldoFinal: 1500 }).ok).toBe(false);
    expect(segunda({ ...fila, saldoInicial: 1000, saldoFinal: 1500 }, sinFila).ok).toBe(true);
  });

  it("acepta la fila corregida, por importe, por saldo o por un movimiento agregado", () => {
    expect(segunda(fila, { txns: [t(500, 1500, "A"), t(-200, undefined, "B")] }).ok).toBe(true);
    expect(segunda(fila, { txns: [t(500, 1500, "A"), t(-100, 1400, "B")] }).ok).toBe(true);
    expect(segunda(fila, { txns: [t(500, 1500, "A"), t(-100, undefined, "X"), t(-100, 1300, "B")] }).ok).toBe(true);
  });

  it("acepta que desaparezca una fila duplicada", () => {
    expect(segunda({ txns: [t(-100, 1500, "Z"), t(500, 2000, "A"), t(500, 2000, "A")] }, { txns: [t(-100, 1500, "Z"), t(500, 2000, "A")] }).ok).toBe(true);
  });

  // C no cuadra: 1800 − 200 = 1600, no 1300, que además es el saldo correcto de A.
  const A = t(300, 1300, "A");
  const B = t(500, 1800, "B");
  const C = t(-200, 1300, "C");
  const abc: EvidenciaSaldos = { txns: [A, B, C], saldoInicial: 1000 };
  const dia = (x: BankTxn, fecha: string): BankTxn => ({ ...x, fecha });

  it.each<[string, BankTxn, BankTxn[]]>([
    ["comparte solo el saldo", C, [A, B]],
    ["comparte saldo y fecha, con otra descripción e importe", C, [A, B, t(-500, 1300, "D")]],
    ["comparte saldo y descripción, con otra fecha", dia(t(-200, 1300, "A"), "2026-11-03"), [A, B]],
    ["comparte fecha, descripción y saldo, con otro importe", t(-200, 1300, "A"), [A, B]],
    ["comparte fecha, descripción, importe y saldo, con otra dirección", t(-300, 1300, "A"), [A, B]],
    ["comparte fecha y descripción, con otro importe y otro saldo", C, [A, B, t(-50, 1750, "C")]],
  ])("otro movimiento que %s no resuelve la fila eliminada", (_caso, rota, txns) => {
    const v = segunda({ ...abc, txns: [A, B, rota] }, { txns, saldoInicial: 1000 });
    expect(v.ok).toBe(false);
    expect(v.filas.pendientes).toHaveLength(1);
  });

  it("no confunde la fila rota eliminada con otra correcta de la misma fecha y descripción", () => {
    const previa = { txns: [t(-10, 980, "COMISION"), t(-20, 960, "COMISION")], saldoInicial: 1000 };
    expect(segunda(previa, { txns: [t(-20, 960, "COMISION")], saldoInicial: 980 }).filas.pendientes).toEqual([-1000]);
  });

  it("acepta quitar una copia real, con cualquier formato de la descripción y dentro de la tolerancia", () => {
    const copia = t(500, 1800.01, "  b ");
    expect(segunda({ ...abc, txns: [A, B, copia] }, { txns: [A, B], saldoInicial: 1000 }).ok).toBe(true);
    // Si la copia sigue ahí, la discrepancia también.
    expect(segunda({ ...abc, txns: [A, B, copia] }, { txns: [A, B, copia], saldoInicial: 1000 }).ok).toBe(false);
    // Si desaparecen ambas, no queda un original que lo respalde.
    expect(segunda({ ...abc, txns: [A, B, copia] }, { txns: [A], saldoInicial: 1000 }).ok).toBe(false);
  });

  it("acepta la eliminación que respalda el cierre global y la rechaza si el cierre no cuadra", () => {
    const conCierre = (saldoFinal: number) => ({ ...abc, saldoFinal });
    expect(segunda(conCierre(1800), { txns: [A, B], saldoInicial: 1000, saldoFinal: 1800 }).ok).toBe(true);
    expect(segunda(conCierre(1800), { txns: [A, B], saldoFinal: 1800.01 }).ok).toBe(true);
    expect(segunda(conCierre(1300), { txns: [A, B], saldoInicial: 1000, saldoFinal: 1300 }).ok).toBe(false);
    // Cierre leído por primera vez, o modificado, junto con la eliminación.
    expect(segunda(abc, { txns: [A, B], saldoInicial: 1000, saldoFinal: 1800 }).ok).toBe(false);
    expect(segunda(conCierre(1300), { txns: [A, B], saldoInicial: 1000, saldoFinal: 1800 }).ok).toBe(false);
  });

  it("compara las lecturas con la tolerancia y sin contar los saldos omitidos o recién leídos", () => {
    const base = { txns: [A], saldoInicial: 0, saldoFinal: 1300 };
    const nada = { movimientos: false, saldoInicial: false, saldoFinal: false };
    expect(compararLecturas(base, { txns: [A], saldoFinal: 1300.01 })).toEqual(nada);
    expect(compararLecturas({ txns: [A] }, base)).toEqual(nada);
    expect(compararLecturas(base, { ...base, saldoFinal: 1300.02 })).toEqual({ ...nada, saldoFinal: true });
    expect(compararLecturas(base, { txns: [A, B], saldoInicial: 5 })).toEqual({ movimientos: true, saldoInicial: true, saldoFinal: false });
  });

  it("conserva un cierre que solo contradecía al último saldo por fila", () => {
    const sinInicial = { txns: [t(500, 1500)], saldoFinal: 1800 };
    expect(segunda(sinInicial, { txns: [t(500)] }).ok).toBe(false);
    expect(segunda(sinInicial, { txns: [t(500, 1500), t(300, 1800)] }).ok).toBe(true);
  });
});

describe("Los movimientos ya observados no desaparecen sin respaldo", () => {
  const segunda = (previa: EvidenciaSaldos, nueva: EvidenciaSaldos) => verificarSaldos(conservarEvidencia(previa, nueva));
  // A no cuadra por $100; B sí cuadra respecto del saldo de A.
  const A = t(500, 1400, "A");
  const B = t(300, 1700, "B");
  const corregida = t(400, 1400, "A");
  const previa: EvidenciaSaldos = { txns: [A, B], saldoInicial: 1000 };

  it("corregir una fila no justifica perder otra que cuadraba, y no inventa una diferencia", () => {
    const v = segunda(previa, { txns: [corregida], saldoInicial: 1000 });
    expect(v).toMatchObject({ ok: false, desaparecidos: 1, filas: { estado: "cuadra", rupturas: [], pendientes: [] }, cierre: { estado: "omitida" } });
  });

  it.each<[string, BankTxn[]]>([
    ["otro movimiento en su lugar, con el mismo número de filas", [corregida, t(50, 1450, "D")]],
    ["otro con la misma fecha y descripción, sin importe ni saldo en común", [corregida, t(50, 1450, "B")]],
    ["otro con la misma fecha y descripción, otro importe y sin saldo", [corregida, t(50, undefined, "B")]],
    ["más filas que antes", [corregida, t(50, 1450, "D"), t(50, 1500, "E")]],
  ])("bloquea aunque la segunda lectura traiga %s", (_caso, txns) => {
    expect(segunda(previa, { txns, saldoInicial: 1000 })).toMatchObject({ ok: false, desaparecidos: 1 });
  });

  it("cuenta la multiplicidad de movimientos con el mismo texto e importe", () => {
    const dos = [t(-10, 1390, "COMISION"), t(-10, 1380, "COMISION")];
    expect(segunda({ txns: [A, ...dos], saldoInicial: 1000 }, { txns: [corregida, dos[0]] })).toMatchObject({ ok: false, desaparecidos: 1 });
    expect(segunda({ txns: [A, ...dos], saldoInicial: 1000 }, { txns: [corregida, ...dos] }).ok).toBe(true);
  });

  it("los extremos de la misma lectura que elimina la fila no la justifican", () => {
    const con = { txns: [t(500, 1500, "A"), t(300, 1800, "B")], saldoInicial: 1000, saldoFinal: 2100 };
    expect(segunda(con, { txns: [con.txns[0]], saldoInicial: 1000, saldoFinal: 1500 })).toMatchObject({ ok: false, desaparecidos: 1, cierre: { estado: "cuadra" } });
    // Lo mismo si se ajusta el saldo inicial para perder la primera fila.
    expect(segunda(con, { txns: [con.txns[1]], saldoInicial: 1500, saldoFinal: 1800 })).toMatchObject({ ok: false, desaparecidos: 1 });
  });

  it("acepta la eliminación si cuadra con los extremos de la primera lectura", () => {
    const conResumen = { txns: [t(500, 1500, "A"), t(500, undefined, "TOTAL ABONOS")], saldoInicial: 1000, saldoFinal: 1500 };
    expect(segunda(conResumen, { txns: [conResumen.txns[0]], saldoInicial: 1000, saldoFinal: 1500 })).toMatchObject({ ok: true, desaparecidos: 0 });
    expect(segunda(conResumen, { txns: [conResumen.txns[0]] }).ok).toBe(true);
  });

  it("acepta filas identificables: reordenadas, con importe corregido, sin saldo o con el texto releído", () => {
    // La primera lectura las trajo en otro orden.
    const desorden = { txns: [t(300, 1700, "B"), t(400, 1400, "A")], saldoInicial: 1000 };
    expect(segunda(desorden, { txns: [desorden.txns[1], desorden.txns[0]] })).toMatchObject({ ok: true, desaparecidos: 0 });
    expect(segunda(previa, { txns: [corregida, t(300, undefined, "B")] }).ok).toBe(true);
    expect(segunda(previa, { txns: [corregida, t(300, 1700, "B REF 123")] }).ok).toBe(true);
    expect(segunda(previa, { txns: [corregida, { ...B, fecha: "2026-11-02" }] }).ok).toBe(true);
    // Importe corregido en una fila que nunca tuvo saldo.
    const hueco = { txns: [t(300, undefined, "X"), t(100, 1600, "Y")], saldoInicial: 1000 };
    expect(segunda(hueco, { txns: [t(500, undefined, "X"), hueco.txns[1]] }).ok).toBe(true);
  });
});
