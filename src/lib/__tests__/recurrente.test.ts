import { describe, expect, it } from "vitest";
import { parseBankCsv } from "../bank-csv";
import { parseCfdi } from "../cfdi";
import { decisionesDelOraculo, evaluate } from "../evaluate";
import { enConflicto, MEMORIA_VACIA, type MemoriaAlias } from "../memoria";
import { runPipeline } from "../pipeline";
import { buildPaymentEvents, nameScore, scorePair } from "../reconcile";
import { buildRecurringMonths } from "../recurrente";
import { aplicarRevision } from "../revision";
import { USER_RFC, type SampleDataset } from "../sample";
import type { ReconciliationResult, ReviewItem } from "../types";

const semillas = [1, 2, 3];
const dosDigitos = (n: number) => String(n).padStart(2, "0");
const claveFactura = (mes: number, n: number) => `m${mes}-F-A${mes}${dosDigitos(n)}`;
const claveMovimiento = (mes: number, n: number) => `m${mes}-T${dosDigitos(n)}`;

function leerMes(ds: SampleDataset) {
  return {
    cfdis: ds.cfdiFiles.map((f) => parseCfdi(f.content, f.name)),
    txns: parseBankCsv(ds.bankCsv.content),
  };
}

describe("Meses recurrentes", () => {
  it("genera los mismos meses para la misma semilla", () => {
    const meses = buildRecurringMonths({ seed: 1, meses: 3 });
    expect(buildRecurringMonths({ seed: 1, meses: 3 })).toEqual(meses);
    expect(buildRecurringMonths({ seed: 2, meses: 3 })[0].bankCsv.content).not.toBe(meses[0].bankCsv.content);
  });

  it("valida la cantidad de meses y devuelve los periodos en orden", () => {
    for (const meses of [0, 5, 1.5]) expect(() => buildRecurringMonths({ seed: 1, meses })).toThrow();
    expect(buildRecurringMonths({ seed: 1, meses: 3 }).map((mes) => mes.periodo)).toEqual([
      "2026-09",
      "2026-10",
      "2026-11",
    ]);
  });

  it.each(semillas)("semilla %i: genera los CFDI y movimientos de la respuesta correcta con UUID únicos", (seed) => {
    const uuidsDeTodosLosMeses = new Set<string>();
    for (const ds of buildRecurringMonths({ seed, meses: 3 })) {
      const { cfdis, txns } = leerMes(ds);
      const uuids = new Set(cfdis.map((c) => c.uuid));
      const txnIds = new Set(txns.map((t) => t.id));
      expect(cfdis).toHaveLength(13);
      expect(txns).toHaveLength(15);

      for (const [clave, facturas] of Object.entries(ds.truth.matches)) {
        expect(txnIds.has(ds.txnIdByKey[clave])).toBe(true);
        for (const factura of facturas) expect(uuids.has(ds.uuidByKey[factura])).toBe(true);
      }
      for (const { ref } of ds.truth.findings) {
        expect(uuids.has(ds.uuidByKey[ref]) || txnIds.has(ds.txnIdByKey[ref])).toBe(true);
      }
      const facturasConciliadas = Object.values(ds.truth.matches).flat();
      expect(new Set(facturasConciliadas).size).toBe(facturasConciliadas.length);
      for (const uuid of uuids) uuidsDeTodosLosMeses.add(uuid);
    }
    expect(uuidsDeTodosLosMeses.size).toBe(39);
  });

  it.each(semillas)("semilla %i: separa los montos más de un 3 %% dentro de cada dirección", (seed) => {
    const meses = buildRecurringMonths({ seed, meses: 3 });
    meses.forEach((ds, i) => {
      const mes = i + 1;
      const { cfdis, txns } = leerMes(ds);
      const cfdiPorUuid = new Map(cfdis.map((c) => [c.uuid, c]));
      const txnPorId = new Map(txns.map((t) => [t.id, t]));
      const movimientosDeUnaFactura = new Set<string>();
      for (const [clave, facturas] of Object.entries(ds.truth.matches)) {
        if (facturas.length !== 1) continue;
        const id = ds.txnIdByKey[clave];
        expect(txnPorId.get(id)!.monto).toBe(cfdiPorUuid.get(ds.uuidByKey[facturas[0]])!.total);
        movimientosDeUnaFactura.add(id);
      }

      // Los empates intencionales aportan un solo monto cada uno.
      for (const [primera, segunda] of [[1, 2], [5, 6]]) {
        expect(cfdiPorUuid.get(ds.uuidByKey[claveFactura(mes, primera)])!.total).toBe(
          cfdiPorUuid.get(ds.uuidByKey[claveFactura(mes, segunda)])!.total,
        );
      }
      const omitir = [2, 6].map((n) => ds.uuidByKey[claveFactura(mes, n)]);
      const movimientosRestantes = txns.filter((t) => !movimientosDeUnaFactura.has(t.id));
      const ingresos = [
        ...cfdis.filter((c) => c.emisor.rfc === USER_RFC && !omitir.includes(c.uuid)).map((c) => c.total),
        ...movimientosRestantes.filter((t) => t.tipo === "abono").map((t) => t.monto),
      ];
      const egresos = [
        ...cfdis.filter((c) => c.emisor.rfc !== USER_RFC).map((c) => c.total),
        ...movimientosRestantes.filter((t) => t.tipo === "cargo").map((t) => t.monto),
      ];
      expect(ingresos).toHaveLength(10);
      expect(egresos).toHaveLength(6);
      for (const montos of [ingresos, egresos]) {
        montos.forEach((a, j) => {
          for (const b of montos.slice(j + 1)) {
            expect(Math.abs(a - b), `${ds.periodo}: ${a} y ${b}`).toBeGreaterThan(0.03 * Math.max(a, b));
          }
        });
      }
    });
  });

  it.each(semillas)("semilla %i: las descripciones no contienen los dígitos de un folio del mes", (seed) => {
    for (const ds of buildRecurringMonths({ seed, meses: 3 })) {
      const { cfdis, txns } = leerMes(ds);
      for (const c of cfdis) {
        const digitos = c.folio!.match(/\d{3,}/)![0];
        for (const t of txns) expect(t.descripcion).not.toContain(digitos);
      }
    }
  });

  it.each(semillas)("semilla %i: G-3, los nombres de A, B, E y F no identifican sus cobros", (seed) => {
    buildRecurringMonths({ seed, meses: 3 }).forEach((ds, i) => {
      const mes = i + 1;
      const { cfdis, txns } = leerMes(ds);
      const eventos = buildPaymentEvents(cfdis, USER_RFC);
      for (const [factura, movimiento] of [[1, 1], [3, 3], [2, 2], [5, 4], [5, 5], [6, 4], [6, 5]]) {
        const ev = eventos.find((e) => e.sourceUuid === ds.uuidByKey[claveFactura(mes, factura)])!;
        const txn = txns.find((t) => t.id === ds.txnIdByKey[claveMovimiento(mes, movimiento)])!;
        expect(nameScore(ev.contraparteNombre, ev.contraparteRfc, txn.descripcion)).toBeLessThan(0.5);
      }
    });
  });

  it.each(semillas)("semilla %i: G-4, solo se califican pares correctos o de los empates diseñados", (seed) => {
    buildRecurringMonths({ seed, meses: 3 }).forEach((ds, i) => {
      const mes = i + 1;
      const { cfdis, txns } = leerMes(ds);
      const eventos = buildPaymentEvents(cfdis, USER_RFC);
      const clavePorTxn = new Map(Object.entries(ds.txnIdByKey).map(([clave, id]) => [id, clave]));
      const cruces = new Map(
        [[1, 2], [2, 1], [4, 6], [5, 5]].map(([movimiento, factura]) => [
          claveMovimiento(mes, movimiento),
          claveFactura(mes, factura),
        ]),
      );
      for (const txn of txns) {
        const clave = clavePorTxn.get(txn.id)!;
        const candidatas = (ds.truth.matches[clave] ?? []).map((factura) => ds.uuidByKey[factura]);
        const cruce = cruces.get(clave);
        if (cruce) candidatas.push(ds.uuidByKey[cruce]);
        for (const ev of eventos) {
          if (scorePair(ev, txn) !== null) {
            expect(candidatas, `${clave} → ${ev.folio}`).toContain(ev.sourceUuid);
          }
        }
      }
    });
  });

  it.each(semillas)("semilla %i: G-1 y G-2, el primer mes tiene dos empates y tres hallazgos de más", async (seed) => {
    const [ds] = buildRecurringMonths({ seed, meses: 1 });
    const result = await runPipeline(ds.cfdiFiles, { ...ds.bankCsv, kind: "csv" });
    expect(result.review).toHaveLength(2);
    const grupos = result.review.map((item) => ({
      txns: [...item.txnIds].sort(),
      facturas: item.eventIds.map((id) => result.events.find((ev) => ev.id === id)!.sourceUuid).sort(),
    }));
    expect(grupos).toContainEqual({
      txns: [1, 2].map((n) => ds.txnIdByKey[claveMovimiento(1, n)]).sort(),
      facturas: [1, 2].map((n) => ds.uuidByKey[claveFactura(1, n)]).sort(),
    });
    expect(grupos).toContainEqual({
      txns: [4, 5].map((n) => ds.txnIdByKey[claveMovimiento(1, n)]).sort(),
      facturas: [5, 6].map((n) => ds.uuidByKey[claveFactura(1, n)]).sort(),
    });

    const evaluacion = evaluate(result, ds);
    expect(evaluacion.conciliacion.fp).toBe(0);
    expect(evaluacion.hallazgos.fp).toBe(3);
    expect(evaluacion.errores.filter((error) => error.startsWith("Hallazgo de más:")).sort()).toEqual([
      `Hallazgo de más: CFDI_SIN_PAGO:${claveFactura(1, 3)}`,
      `Hallazgo de más: CFDI_SIN_PAGO:${claveFactura(1, 4)}`,
      `Hallazgo de más: INGRESO_SIN_CFDI:${claveMovimiento(1, 3)}`,
    ]);
  });
});

describe("Protocolo de memoria", () => {
  function conciliar(ds: SampleDataset, memoria: MemoriaAlias) {
    return runPipeline(ds.cfdiFiles, { ...ds.bankCsv, kind: "csv" }, { memoria });
  }

  async function revisarMes(ds: SampleDataset, memoria = MEMORIA_VACIA) {
    let result = await conciliar(ds, memoria);
    for (const item of [...result.review]) {
      ({ result, memoria } = aplicarRevision(result, item.id, decisionesDelOraculo(item, result, ds), memoria, `${ds.periodo}-28`));
    }
    return memoria;
  }

  function comprobarGrupoClip(result: ReconciliationResult, ds: SampleDataset, mes: number) {
    expect(result.review).toHaveLength(1);
    const [grupo] = result.review;
    expect([...grupo.txnIds].sort()).toEqual([4, 5].map((n) => ds.txnIdByKey[claveMovimiento(mes, n)]).sort());
    const facturas = grupo.eventIds.map((id) => result.events.find((ev) => ev.id === id)!.sourceUuid);
    expect(facturas.sort()).toEqual([5, 6].map((n) => ds.uuidByKey[claveFactura(mes, n)]).sort());
  }

  it("G-6: aprende cuatro alias en el primer mes y marca los dos de CLIP en conflicto", async () => {
    const [ds] = buildRecurringMonths({ seed: 1, meses: 1 });
    const memoria = await revisarMes(ds);

    expect(memoria.alias).toHaveLength(4);
    expect(memoria.alias.map(({ tokens, rfc }) => ({ tokens, rfc }))).toEqual(expect.arrayContaining([
      { tokens: ["DIAZ", "GOMEZ", "LAURA"], rfc: "CMA150310AB1" },
      { tokens: ["CORPORATIVA", "HALCON", "TESORERIA"], rfc: "GAL180622KM3" },
      { tokens: ["CLIP"], rfc: "ECO190415QW2" },
      { tokens: ["CLIP"], rfc: "LJA170808ZT5" },
    ]));
    expect(memoria.alias.filter((alias) => enConflicto(memoria, alias)).map((alias) => alias.rfc).sort()).toEqual([
      "ECO190415QW2",
      "LJA170808ZT5",
    ]);
  });

  it.each(semillas)("semilla %i: G-5, usa la memoria del primer mes y solo deja CLIP en revisión", async (seed) => {
    const [primero, segundo] = buildRecurringMonths({ seed, meses: 2 });
    const result = await conciliar(segundo, await revisarMes(primero));
    comprobarGrupoClip(result, segundo, 2);

    const eventoId = (n: number) => result.events.find((ev) => ev.sourceUuid === segundo.uuidByKey[claveFactura(2, n)])!.id;
    const match = (n: number) => result.matches.find((m) => m.txnId === segundo.txnIdByKey[claveMovimiento(2, n)]);
    for (const [n, palabras] of [[1, "DIAZ GOMEZ LAURA"], [2, "CORPORATIVA HALCON TESORERIA"]] as const) {
      expect(match(n)).toMatchObject({
        method: "exacto",
        eventIds: [eventoId(n)],
        razones: expect.arrayContaining([`contraparte reconocida por un alias aprendido (${palabras})`]),
      });
    }
    const doble = match(3)!;
    expect(doble.method).toBe("suma");
    expect([...doble.eventIds].sort()).toEqual([eventoId(3), eventoId(4)].sort());
    expect(evaluate(result, segundo).hallazgos).toMatchObject({ fp: 0, fn: 0 });
  });

  it("mantiene solo el empate de CLIP y ningún hallazgo de más en el tercer mes", async () => {
    const [primero, segundo, tercero] = buildRecurringMonths({ seed: 1, meses: 3 });
    const memoria = await revisarMes(segundo, await revisarMes(primero));
    const result = await conciliar(tercero, memoria);

    comprobarGrupoClip(result, tercero, 3);
    expect(evaluate(result, tercero).hallazgos.fp).toBe(0);
  });

  it("elige ninguna factura si falta una parte de la respuesta correcta entre las candidatas", async () => {
    const [ds] = buildRecurringMonths({ seed: 1, meses: 1 });
    const result = await conciliar(ds, MEMORIA_VACIA);
    const txnId = ds.txnIdByKey[claveMovimiento(1, 3)];
    const eventoId = result.events.find((ev) => ev.sourceUuid === ds.uuidByKey[claveFactura(1, 3)])!.id;
    const item: ReviewItem = { id: "respuesta-incompleta", motivo: "Candidatas incompletas", txnIds: [txnId], eventIds: [eventoId] };

    expect(decisionesDelOraculo(item, result, ds)).toEqual([{ txnId, eventIds: [] }]);
  });
});
