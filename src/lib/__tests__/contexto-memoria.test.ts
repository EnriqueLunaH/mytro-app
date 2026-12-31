import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  borrarContexto,
  borrarLegado,
  cargarMemoria,
  guardarContexto,
  guardarMemoria,
  hayLegado,
  leerContexto,
} from "../../components/memoria-local";
import { claveContexto, contextoCarga, contextoMuestra, parseContexto, type ContextoMemoria } from "../contexto-memoria";
import { decisionesDelOraculo } from "../evaluate";
import { MAX_ALIAS, MEMORIA_VACIA, type AliasAprendido, type MemoriaAlias } from "../memoria";
import { runPipeline } from "../pipeline";
import { buildRecurringMonths } from "../recurrente";
import { aplicarRevision } from "../revision";

const LEGADO = "mytro-memoria-v1";
const CLAVE_NOV = `${LEGADO}:muestra:nov`;
const CLAVE_RECURRENTE = `${LEGADO}:muestra:recurrente`;
// Titulares: contribuyentes cuya contabilidad se concilia.
const TITULAR_A = "AAA010101AA1";
const TITULAR_B = "BBB020202BB2";
const CLAVE_A = `${LEGADO}:carga:${TITULAR_A}`;
const CLAVE_B = `${LEGADO}:carga:${TITULAR_B}`;
// Contrapartes: a quién reconoce cada alias.
const CONTRAPARTE_1 = "CMA150310AB1";
const CONTRAPARTE_2 = "ECO190415QW2";

const alias = (rfc: string, tokens = ["GOMEZ", "LAURA"]): AliasAprendido => ({
  tokens,
  rfc,
  nombre: `CONTRAPARTE ${rfc}`,
  ejemplo: "SPEI RECIBIDO LAURA GOMEZ",
  periodo: "2026-09",
  fecha: "2026-09-28",
});
const memoriaCon = (...lista: AliasAprendido[]): MemoriaAlias => ({ version: 1, alias: lista });
const memoria1 = memoriaCon(alias(CONTRAPARTE_1));
const memoria2 = memoriaCon(alias(CONTRAPARTE_2));

type Operacion = "getItem" | "setItem" | "removeItem";

/** localStorage en memoria: registra cada acceso y puede fallar en la operación indicada. */
class AlmacenSimulado {
  datos = new Map<string, string>();
  accesos: [Operacion, string][] = [];
  falla: Operacion | null = null;

  private registrar(operacion: Operacion, clave: string) {
    this.accesos.push([operacion, clave]);
    if (this.falla === operacion) throw new Error(`falla simulada en ${operacion}`);
  }
  getItem(clave: string) {
    this.registrar("getItem", clave);
    return this.datos.get(clave) ?? null;
  }
  setItem(clave: string, valor: string) {
    this.registrar("setItem", clave);
    this.datos.set(clave, valor);
  }
  removeItem(clave: string) {
    this.registrar("removeItem", clave);
    this.datos.delete(clave);
  }
  copia() {
    return Object.fromEntries(this.datos);
  }
  clavesUsadas() {
    return [...new Set(this.accesos.map(([, clave]) => clave))];
  }
}

let almacen: AlmacenSimulado;
const carga = (rfc: string) => contextoCarga(rfc)!;
const muestra = (ejemplo: string) => contextoMuestra(ejemplo)!;
const ok = <T>(valor: T) => ({ ok: true, valor });
const error = (motivo: "contexto" | "datos" | "almacenamiento") => ({ ok: false, motivo });

beforeEach(() => {
  almacen = new AlmacenSimulado();
  vi.stubGlobal("window", { localStorage: almacen });
});
afterEach(() => vi.unstubAllGlobals());

describe("Contexto de la memoria", () => {
  it("asigna noviembre y los tres meses recurrentes a dos series", () => {
    expect(contextoMuestra("nov")).toEqual({ tipo: "muestra", serie: "nov" });
    for (const mes of [1, 2, 3]) {
      expect(contextoMuestra(`recurrente-${mes}`)).toEqual({ tipo: "muestra", serie: "recurrente" });
    }
  });

  it.each([undefined, null, "", "NOV", " nov", "recurrente", "recurrente-0", "recurrente-4", "recurrente-10", "constructor", "__proto__", 1, {}, ["nov"]])(
    "no da contexto a la muestra desconocida %j",
    (ejemplo) => expect(contextoMuestra(ejemplo)).toBeNull(),
  );

  it.each([
    [TITULAR_A, TITULAR_A],
    [`  ${TITULAR_A.toLowerCase()}\t\n`, TITULAR_A],
    ["goma800101ab1", "GOMA800101AB1"],
    ["ñ&a010101aa1", "Ñ&A010101AA1"],
  ])("normaliza el RFC %j", (rfc, esperado) => {
    expect(contextoCarga(rfc)).toEqual({ tipo: "carga", rfc: esperado });
  });

  it.each([
    undefined, null, "", "   ", "RFC INVALIDO", "AA010101AA1", "AAAAA010101AA1", `${TITULAR_A}X`, `${TITULAR_A}:x`, "AAA 010101AA1",
    `${TITULAR_A}\n${TITULAR_B}`, "ſAA010101AA1", "ßA010101AA1", 123, {}, [TITULAR_A], { toString: () => TITULAR_A },
    "XAXX010101000", "XEXX010101000", " xaxx010101000 ", "xexx010101000",
  ])("no da contexto al RFC %j", (rfc) => expect(contextoCarga(rfc)).toBeNull());

  it("genera una clave canónica por contexto, distinta de la antigua", () => {
    expect(claveContexto(muestra("nov"))).toBe(CLAVE_NOV);
    expect(claveContexto(muestra("recurrente-2"))).toBe(CLAVE_RECURRENTE);
    expect(claveContexto(carga(TITULAR_A))).toBe(CLAVE_A);
    expect(claveContexto({ tipo: "carga", rfc: ` ${TITULAR_A.toLowerCase()} ` })).toBe(CLAVE_A);
  });

  it("reconstruye un contexto recibido como JSON y descarta los campos ajenos", () => {
    expect(parseContexto({ tipo: "carga", rfc: ` ${TITULAR_A.toLowerCase()} `, serie: "nov" })).toEqual(carga(TITULAR_A));
    expect(parseContexto({ tipo: "muestra", serie: "recurrente", rfc: TITULAR_A })).toEqual(muestra("recurrente-1"));
  });
});

const contextosInvalidos: unknown[] = [
  undefined, null, "nov", 7, [], {},
  { tipo: "muestra" },
  { tipo: "muestra", serie: "recurrente-1" },
  { tipo: "muestra", serie: "../carga" },
  { tipo: "muestra", serie: ["nov"] },
  { tipo: "carga" },
  { tipo: "carga", rfc: "" },
  { tipo: "carga", rfc: "XAXX010101000" },
  { tipo: "carga", rfc: "xexx010101000" },
  { tipo: "carga", rfc: `${TITULAR_A}:otro` },
  { tipo: "carga", rfc: [TITULAR_A] },
  { tipo: "otro", rfc: TITULAR_A, serie: "nov" },
];

describe("Memoria local por contexto", () => {
  it("comparte entre los tres meses lo aprendido al confirmar el mes 1 y deja vacío noviembre", async () => {
    const ds = buildRecurringMonths({ seed: 1, meses: 3 })[0];
    let result = await runPipeline(ds.cfdiFiles, { ...ds.bankCsv, kind: "csv" }, { llmModel: null });
    let memoria: MemoriaAlias = MEMORIA_VACIA;
    while (result.review.length) {
      const item = result.review[0];
      ({ result, memoria } = aplicarRevision(result, item.id, decisionesDelOraculo(item, result, ds), memoria, "2026-09-30"));
    }
    expect(memoria.alias.length).toBeGreaterThan(0);

    expect(guardarContexto(muestra("recurrente-1"), memoria)).toEqual(ok(undefined));
    for (const mes of [1, 2, 3]) expect(leerContexto(muestra(`recurrente-${mes}`))).toEqual(ok(memoria));
    expect(leerContexto(muestra("nov"))).toEqual(ok(MEMORIA_VACIA));
    expect(leerContexto(carga(TITULAR_A))).toEqual(ok(MEMORIA_VACIA));
    // Solo se guarda la memoria: nada del reporte ni de los archivos.
    expect(almacen.copia()).toEqual({ [CLAVE_RECURRENTE]: JSON.stringify(memoria) });
  });

  it("separa los mismos tokens con contrapartes distintas de dos contribuyentes", () => {
    guardarContexto(carga(TITULAR_A), memoria1);
    guardarContexto(carga(TITULAR_B), memoria2);

    expect(leerContexto(carga(TITULAR_A))).toEqual(ok(memoria1));
    expect(leerContexto(carga(TITULAR_B))).toEqual(ok(memoria2));
    expect(Object.keys(almacen.copia())).toEqual([CLAVE_A, CLAVE_B]);
  });

  it("usa el RFC del titular en la clave aunque un alias tenga ese RFC como contraparte", () => {
    guardarContexto(carga(TITULAR_A), memoriaCon(alias(TITULAR_B)));
    expect(leerContexto(carga(TITULAR_B))).toEqual(ok(MEMORIA_VACIA));
    expect(Object.keys(almacen.copia())).toEqual([CLAVE_A]);
  });

  it("accede al mismo contexto con el RFC en minúsculas y con espacios", () => {
    guardarContexto(carga(`  ${TITULAR_A.toLowerCase()} `), memoria1);
    expect(leerContexto(carga(TITULAR_A))).toEqual(ok(memoria1));
    expect(leerContexto({ tipo: "carga", rfc: ` ${TITULAR_A.toLowerCase()}` })).toEqual(ok(memoria1));
  });

  it("borra solo el contexto pedido, con la misma contraparte en ambos titulares", () => {
    almacen.datos.set(LEGADO, " {roto");
    for (const c of [carga(TITULAR_A), carga(TITULAR_B), muestra("nov"), muestra("recurrente-1")]) guardarContexto(c, memoria1);
    const esperado = almacen.copia();
    delete esperado[CLAVE_A];

    expect(borrarContexto(carga(` ${TITULAR_A.toLowerCase()} `))).toEqual(ok(undefined));
    expect(almacen.copia()).toEqual(esperado);
    expect(leerContexto(carga(TITULAR_A))).toEqual(ok(MEMORIA_VACIA));
  });

  it("cada operación toca una sola clave", () => {
    for (const operar of [leerContexto, borrarContexto, (c: ContextoMemoria) => guardarContexto(c, memoria1)]) {
      almacen.accesos = [];
      operar(carga(TITULAR_A));
      expect(almacen.clavesUsadas()).toEqual([CLAVE_A]);
    }
  });

  it("un contexto inválido no lee ni escribe ninguna clave", () => {
    almacen.datos.set(LEGADO, "{}");
    const antes = almacen.copia();
    for (const valor of contextosInvalidos) {
      const c = valor as ContextoMemoria;
      expect(parseContexto(valor)).toBeNull();
      expect(claveContexto(valor)).toBeNull();
      expect(leerContexto(c)).toEqual(error("contexto"));
      expect(guardarContexto(c, memoria1)).toEqual(error("contexto"));
      expect(borrarContexto(c)).toEqual(error("contexto"));
    }
    expect(almacen.accesos).toEqual([]);
    expect(almacen.copia()).toEqual(antes);
  });

  it("devuelve una memoria vacía propia cuando la clave no existe", () => {
    const primera = leerContexto(carga(TITULAR_A));
    if (!primera.ok) throw new Error(primera.motivo);
    primera.valor.alias.push(alias(CONTRAPARTE_1));
    expect(leerContexto(carga(TITULAR_B))).toEqual(ok({ version: 1, alias: [] }));
    expect(MEMORIA_VACIA.alias).toEqual([]);
  });

  const datosDanados = [
    "{roto", "", "null", "[]", '{"version":2,"alias":[]}',
    JSON.stringify(memoriaCon(alias("RFC INVALIDO"))),
    JSON.stringify(memoriaCon(...Array.from({ length: MAX_ALIAS + 1 }, () => alias(CONTRAPARTE_1)))),
  ];

  it.each(datosDanados.map((texto) => [texto.slice(0, 60), texto]))("protege los datos dañados %j hasta que se borran", (_, texto) => {
    almacen.datos.set(CLAVE_A, texto);
    // Sin leer antes: guardar comprueba por sí mismo lo que hay.
    expect(guardarContexto(carga(TITULAR_A), memoria1)).toEqual(error("datos"));
    expect(leerContexto(carga(TITULAR_A))).toEqual(error("datos"));
    expect(almacen.copia()).toEqual({ [CLAVE_A]: texto });

    expect(borrarContexto(carga(TITULAR_A))).toEqual(ok(undefined));
    expect(guardarContexto(carga(TITULAR_A), memoria1)).toEqual(ok(undefined));
    expect(leerContexto(carga(TITULAR_A))).toEqual(ok(memoria1));
  });

  it("la memoria dañada de un contribuyente no afecta a otro", () => {
    almacen.datos.set(CLAVE_A, "{roto");
    expect(leerContexto(carga(TITULAR_B))).toEqual(ok(MEMORIA_VACIA));
    expect(guardarContexto(carga(TITULAR_B), memoria2)).toEqual(ok(undefined));
    expect(leerContexto(carga(TITULAR_B))).toEqual(ok(memoria2));
    expect(almacen.datos.get(CLAVE_A)).toBe("{roto");
  });

  it("no guarda una memoria inválida y conserva la anterior", () => {
    guardarContexto(carga(TITULAR_A), memoria1);
    const antes = almacen.copia();
    const invalidas: unknown[] = [undefined, null, "x", {}, { version: 2, alias: [] }, memoriaCon(alias("RFC INVALIDO")), memoriaCon(alias(CONTRAPARTE_2), alias(CONTRAPARTE_2, []))];
    for (const m of invalidas) expect(guardarContexto(carga(TITULAR_A), m as MemoriaAlias)).toEqual(error("datos"));
    expect(almacen.copia()).toEqual(antes);
  });

  it("descarta los campos que no son de la memoria", () => {
    const conExtras = { version: 1, alias: [{ ...alias(CONTRAPARTE_1), sugerenciaIa: "x" }], reporte: { txns: [1] } };
    expect(guardarContexto(carga(TITULAR_A), conExtras as unknown as MemoriaAlias)).toEqual(ok(undefined));
    expect(almacen.copia()).toEqual({ [CLAVE_A]: JSON.stringify(memoria1) });
  });

  it("aplica MAX_ALIAS a cada contribuyente por separado", () => {
    const llena = memoriaCon(...Array.from({ length: MAX_ALIAS }, (_, i) => alias(`ECO190415${String(i).padStart(3, "0")}`)));
    expect(guardarContexto(carga(TITULAR_A), llena)).toEqual(ok(undefined));
    expect(guardarContexto(carga(TITULAR_A), memoriaCon(...llena.alias, alias(CONTRAPARTE_1)))).toEqual(error("datos"));
    expect(leerContexto(carga(TITULAR_A))).toEqual(ok(llena));
    expect(guardarContexto(carga(TITULAR_B), memoria2)).toEqual(ok(undefined));
    expect(leerContexto(carga(TITULAR_B))).toEqual(ok(memoria2));
  });
});

describe("Almacenamiento inaccesible", () => {
  const todas = {
    leerContexto: () => leerContexto(carga(TITULAR_A)),
    guardarContexto: () => guardarContexto(carga(TITULAR_A), memoria2),
    borrarContexto: () => borrarContexto(carga(TITULAR_A)),
    hayLegado,
    borrarLegado,
  };

  it.each([
    ["sin navegador", undefined],
    ["sin localStorage", {}],
    ["con localStorage nulo", { localStorage: null }],
    ["con acceso denegado", { get localStorage() { throw new Error("SecurityError"); } }],
  ])("responde con error %s", (_, ventana) => {
    vi.stubGlobal("window", ventana);
    for (const operar of Object.values(todas)) expect(operar()).toEqual(error("almacenamiento"));
  });

  it.each<[Operacion, (keyof typeof todas)[]]>([
    ["getItem", ["leerContexto", "guardarContexto", "hayLegado"]],
    ["setItem", ["guardarContexto"]],
    ["removeItem", ["borrarContexto", "borrarLegado"]],
  ])("si falla %s, avisa y conserva los datos", (operacion, afectadas) => {
    almacen.datos.set(LEGADO, "legado");
    guardarContexto(carga(TITULAR_A), memoria1);
    const antes = almacen.copia();
    almacen.falla = operacion;
    for (const nombre of afectadas) expect(todas[nombre](), nombre).toEqual(error("almacenamiento"));
    expect(almacen.copia()).toEqual(antes);
  });
});

describe("Memoria antigua sin titular", () => {
  it.each(["{roto", "", JSON.stringify(memoria1)])("detecta %j sin leerla en ningún contexto ni modificarla", (texto) => {
    expect(hayLegado()).toEqual(ok(false));
    almacen.datos.set(LEGADO, texto);
    expect(hayLegado()).toEqual(ok(true));
    for (const c of [muestra("nov"), muestra("recurrente-1"), carga(TITULAR_A)]) {
      expect(leerContexto(c)).toEqual(ok(MEMORIA_VACIA));
      expect(guardarContexto(c, memoria2)).toEqual(ok(undefined));
      expect(almacen.datos.get(LEGADO)).toBe(texto);
      expect(borrarContexto(c)).toEqual(ok(undefined));
      expect(almacen.datos.get(LEGADO)).toBe(texto);
    }
  });

  it("borra solo la clave antigua y conserva todos los contextos", () => {
    for (const c of [carga(TITULAR_A), carga(TITULAR_B), muestra("nov"), muestra("recurrente-1")]) guardarContexto(c, memoria1);
    const contextos = almacen.copia();
    almacen.datos.set(LEGADO, "{roto");
    expect(borrarLegado()).toEqual(ok(undefined));
    expect(almacen.copia()).toEqual(contextos);
    expect(hayLegado()).toEqual(ok(false));
  });

  it("mantiene operativas las funciones que usa el cliente actual", () => {
    expect(cargarMemoria()).toEqual(MEMORIA_VACIA);
    guardarMemoria(memoria1);
    expect(cargarMemoria()).toEqual(memoria1);
    expect(almacen.copia()).toEqual({ [LEGADO]: JSON.stringify(memoria1) });
  });
});
