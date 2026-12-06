import { describe, expect, it } from "vitest";
import {
  aprenderAlias,
  coincide,
  enConflicto,
  MAX_ALIAS,
  MEMORIA_VACIA,
  olvidarAlias,
  parseMemoria,
  rfcPorAlias,
  tokensAlias,
  type AliasAprendido,
  type MemoriaAlias,
} from "../memoria";
import type { BankTxn, PaymentEvent } from "../types";

const descripcionLaura = "SPEI RECIBIDO LAURA GOMEZ DIAZ";
const aliasLaura: AliasAprendido = {
  tokens: ["DIAZ", "GOMEZ", "LAURA"],
  rfc: "CMA150310AB1",
  nombre: "CONSULTORIA MAYA SC",
  ejemplo: descripcionLaura,
  periodo: "2026-09",
  fecha: "2026-09-28",
};
const aliasClip: AliasAprendido = {
  ...aliasLaura,
  tokens: ["CLIP"],
  rfc: "ECO190415QW2",
  nombre: "EDITORIAL CORAL SA DE CV",
  ejemplo: "DEP PAGOS CLIP 7765432",
};
const otroAliasClip: AliasAprendido = {
  ...aliasClip,
  rfc: "LJA170808ZT5",
  nombre: "LABORATORIOS JADE SA DE CV",
};
const eventoLaura: PaymentEvent = {
  id: "evento-1",
  kind: "PUE",
  direccion: "ingreso",
  monto: 11600,
  fecha: "2026-09-03",
  contraparteRfc: aliasLaura.rfc,
  contraparteNombre: aliasLaura.nombre,
  cfdiUuids: ["factura-1"],
  sourceUuid: "factura-1",
  concepto: "Iguala mensual",
};
const txnLaura: BankTxn = {
  id: "txn-001",
  fecha: "2026-09-05",
  descripcion: descripcionLaura,
  tipo: "abono",
  monto: 11600,
};
const datosAprendizaje = {
  txn: txnLaura,
  evento: eventoLaura,
  periodo: aliasLaura.periodo,
  fecha: aliasLaura.fecha,
};

const memoriaCon = (...alias: AliasAprendido[]): MemoriaAlias => ({ version: 1, alias });
const memoriaLlena = memoriaCon(
  ...Array.from({ length: MAX_ALIAS }, (_, indice) => ({
    ...aliasClip,
    rfc: `ECO190415${String(indice).padStart(3, "0")}`,
  })),
);

describe("Memoria de alias", () => {
  it("extrae las palabras significativas de la descripción", () => {
    expect(tokensAlias("SPEI RECIBIDO LAURA GOMEZ DIAZ REF 0012345")).toEqual(["DIAZ", "GOMEZ", "LAURA"]);
    expect(tokensAlias("DEP PAGOS CLIP 7765432")).toEqual(["CLIP"]);
    expect(tokensAlias("ABONO TRANSF TESORERIA CORPORATIVA HALCON")).toEqual(["CORPORATIVA", "HALCON", "TESORERIA"]);
    expect(tokensAlias("DEPOSITO EFECTIVO SUCURSAL 0451")).toBeNull();
    expect(tokensAlias("RETIRO CAJERO AUTOMATICO SUC 0451")).toBeNull();
    expect(tokensAlias("COMPRA TDC LA CASONA REST")).toEqual(["CASONA", "REST"]);
    expect(tokensAlias("SPEI ENVIADO JUAN PEREZ GARCIA DISENO LOGO")).toEqual(["DISENO", "GARCIA", "JUAN", "LOGO", "PEREZ"]);
    expect(tokensAlias("SPEI RECIBIDO ABC XYZ")).toBeNull();
    expect(tokensAlias("UNO DOSS TRESS CUATRO CINCO SEISS SIETE")).toBeNull();
  });

  it("exige todas las palabras completas del alias", () => {
    expect(coincide(aliasLaura, "SPEI RECIBIDO LAURA GOMEZ DIAZ PAGO FACTURAS")).toBe(true);
    expect(coincide(aliasLaura, "SPEI RECIBIDO LAURA GOMEZ")).toBe(false);
    expect(coincide(aliasLaura, "SPEI RECIBIDO LAURAS GOMEZ DIAZ")).toBe(false);
  });

  it("elige el alias más largo de un RFC y descarta coincidencias con RFC distintos", () => {
    const aliasCorto = { ...aliasLaura, tokens: ["LAURA"] };
    expect(rfcPorAlias(memoriaCon(aliasClip), descripcionLaura)).toBeNull();
    expect(rfcPorAlias(memoriaCon(aliasLaura), descripcionLaura)).toEqual({ rfc: aliasLaura.rfc, tokens: aliasLaura.tokens });
    expect(rfcPorAlias(memoriaCon(aliasCorto, aliasLaura), descripcionLaura)).toEqual({
      rfc: aliasLaura.rfc,
      tokens: aliasLaura.tokens,
    });
    expect(rfcPorAlias(memoriaCon(aliasClip, otroAliasClip), aliasClip.ejemplo)).toBeNull();
  });

  it("no aprende cuando el nombre ya se reconoce", () => {
    const respuesta = aprenderAlias(MEMORIA_VACIA, {
      ...datosAprendizaje,
      txn: { ...txnLaura, descripcion: "SPEI RECIBIDO SERV INTEGRALES BAJIO" },
      evento: {
        ...eventoLaura,
        contraparteRfc: "SBA180725HG2",
        contraparteNombre: "SERVICIOS INTEGRALES DEL BAJIO SC",
      },
    });
    expect(respuesta).toEqual({ memoria: MEMORIA_VACIA, aprendido: null, motivo: "nombre-ya-reconocido" });
  });

  it("no aprende de una descripción sin palabras significativas", () => {
    const respuesta = aprenderAlias(MEMORIA_VACIA, {
      ...datosAprendizaje,
      txn: { ...txnLaura, descripcion: "DEPOSITO EFECTIVO SUCURSAL 0451" },
    });
    expect(respuesta).toEqual({ memoria: MEMORIA_VACIA, aprendido: null, motivo: "sin-tokens" });
  });

  it("no guarda un alias repetido para el mismo RFC", () => {
    const memoria = memoriaCon(aliasLaura);
    expect(aprenderAlias(memoria, datosAprendizaje)).toEqual({ memoria, aprendido: null, motivo: "duplicado" });
  });

  it("no guarda un alias nuevo si ya hay 500", () => {
    expect(aprenderAlias(memoriaLlena, datosAprendizaje)).toEqual({
      memoria: memoriaLlena,
      aprendido: null,
      motivo: "lleno",
    });
  });

  it("agrega el alias aprendido sin cambiar la memoria original", () => {
    const memoria = memoriaCon(aliasClip);
    const original = structuredClone(memoria);
    expect(aprenderAlias(memoria, datosAprendizaje)).toEqual({
      memoria: memoriaCon(aliasClip, aliasLaura),
      aprendido: aliasLaura,
      motivo: "aprendido",
    });
    expect(memoria).toEqual(original);
  });

  it("marca conflicto solo entre alias con las mismas palabras y distintos RFC", () => {
    expect(enConflicto(memoriaCon(aliasClip, otroAliasClip), aliasClip)).toBe(true);
    expect(enConflicto(memoriaCon(aliasClip, { ...aliasClip }), aliasClip)).toBe(false);
  });

  it("olvida el alias del índice pedido", () => {
    const memoria = memoriaCon(aliasLaura, aliasClip);
    expect(olvidarAlias(memoria, 0)).toEqual(memoriaCon(aliasClip));
    expect(olvidarAlias(memoria, 2)).toEqual(memoria);
  });

  it("valida una memoria y ordena las palabras de su alias", () => {
    expect(parseMemoria(memoriaCon({ ...aliasLaura, tokens: ["LAURA", "DIAZ", "GOMEZ"] }))).toEqual(memoriaCon(aliasLaura));
  });

  it("rechaza datos que no cumplen el esquema", () => {
    expect(parseMemoria({ ...MEMORIA_VACIA, version: 2 })).toBeNull();
    expect(parseMemoria(memoriaCon(...memoriaLlena.alias, aliasLaura))).toBeNull();
    expect(parseMemoria(memoriaCon({ ...aliasClip, tokens: ["clip"] }))).toBeNull();
    expect(parseMemoria(memoriaCon({ ...aliasClip, tokens: ["CLIP1"] }))).toBeNull();
    expect(parseMemoria(memoriaCon({ ...aliasClip, rfc: "RFC INVALIDO" }))).toBeNull();
    expect(parseMemoria(memoriaCon({ ...aliasClip, fecha: "28/09/2026" }))).toBeNull();
    expect(parseMemoria(null)).toBeNull();
    expect(parseMemoria("memoria")).toBeNull();
  });
});
