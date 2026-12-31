// La segunda pasada dentro de una sesión: dobles clics, operaciones que se cruzan, fallos y cambio de reporte.
// El cálculo se detiene con promesas controladas para forzar cada orden.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { abrirSesion, anticipar, estadoDeAlias, type SesionMemoria } from "@/components/sesion-memoria";
import { confirmarGrupo, preguntaDeReemplazo, type Estado } from "@/components/solicitud";
import { messages } from "@/i18n/messages";
import { claveContexto, contextoCarga, contextoMuestra, type ContextoMemoria } from "../contexto-memoria";
import { decisionesDelOraculo } from "../evaluate";
import { MEMORIA_VACIA, type MemoriaAlias } from "../memoria";
import { runPipeline } from "../pipeline";
import { reconcile } from "../reconcile";
import { buildRecurringMonths } from "../recurrente";
import type { ReconciliationResult } from "../types";

vi.mock("../reconcile", async (original) => {
  const real = await original<typeof import("../reconcile")>();
  return { ...real, reconcile: vi.fn(real.reconcile) };
});

const FECHA = "2026-09-28";
const [ds] = buildRecurringMonths({ seed: 1, meses: 1 });
const recurrente = contextoMuestra("recurrente-1")!;
const carga = contextoCarga("AAA010101AA1")!;
const T03 = ds.txnIdByKey["m1-T03"];
const CLIP = ds.txnIdByKey["m1-T04"];

let datos: Map<string, string>;
let fallaEscritura: boolean;
let turnos: number;
const guardada = (c: ContextoMemoria): MemoriaAlias | null => JSON.parse(datos.get(claveContexto(c)!) ?? "null");
const palabras = (m: MemoriaAlias | null) => (m?.alias ?? []).map((a) => a.tokens.join(" ")).sort();
const LAURA_Y_HALCON = ["CORPORATIVA HALCON TESORERIA", "DIAZ GOMEZ LAURA"];
let inicial: ReconciliationResult;

beforeEach(async () => {
  datos = new Map();
  fallaEscritura = false;
  turnos = 0;
  vi.stubGlobal("window", {
    localStorage: {
      getItem: (k: string) => datos.get(k) ?? null,
      setItem: (k: string, v: string) => {
        if (fallaEscritura) throw new Error("sin espacio");
        datos.set(k, v);
      },
      removeItem: (k: string) => datos.delete(k),
    },
  });
  let cola: Promise<unknown> = Promise.resolve();
  vi.stubGlobal("navigator", {
    locks: {
      request: (_: string, operar: () => unknown) => {
        turnos++;
        return (cola = cola.then(operar));
      },
    },
  });
  inicial = await runPipeline(ds.cfdiFiles, { ...ds.bankCsv, kind: "csv" });
});
afterEach(() => vi.unstubAllGlobals());

/** Detiene la próxima segunda pasada hasta llamar a la función que devuelve; con un error, la hace fallar. */
function detenerPasada(): (error?: Error) => void {
  let seguir: (error?: Error) => void = () => {};
  const puerta = new Promise<void>((resolver, rechazar) => { seguir = (error) => (error ? rechazar(error) : resolver()); });
  vi.mocked(reconcile).mockImplementationOnce(async (...args) => {
    await puerta;
    const real = await vi.importActual<typeof import("../reconcile")>("../reconcile");
    return real.reconcile(...args);
  });
  return (error) => seguir(error);
}

/** Igual que la interfaz: guarda lo último publicado y confirma con `confirmarGrupo`. */
async function abrirReporte(contexto: ContextoMemoria | null = recurrente, id = 1) {
  const sesion = await abrirSesion(contexto);
  let estado: Estado = { kind: "done", solicitud: { id, origen: "demo", contexto }, result: inicial, sesion };
  const publicados: Estado[] = [];
  const pantalla = {
    leer: () => estado,
    publicar: (nuevo: Estado) => {
      estado = nuevo;
      publicados.push(nuevo);
    },
  };
  const result = () => (estado.kind === "done" ? estado.result : inicial);
  const confirmar = (txnId: string) => {
    const item = result().review.find((g) => g.txnIds.includes(txnId)) ?? inicial.review.find((g) => g.txnIds.includes(txnId))!;
    return confirmarGrupo(pantalla, id, item.id, decisionesDelOraculo(item, inicial, ds), FECHA);
  };
  /** Laura y Halcón con las facturas intercambiadas, y las huellas que vería la persona. */
  const item = inicial.review.find((g) => g.txnIds.includes(ds.txnIdByKey["m1-T01"]))!;
  const correctas = decisionesDelOraculo(item, inicial, ds);
  const cruzadas = correctas.map((d, i) => ({ ...d, eventIds: correctas[1 - i].eventIds }));
  const huellas = () => anticipar(sesion.vista(), inicial, item.id, cruzadas, FECHA).map((p) => p.huella);
  const cruzar = (autorizaciones?: string[]) => confirmarGrupo(pantalla, id, item.id, cruzadas, FECHA, autorizaciones);
  return { sesion, pantalla, publicados, result, confirmar, huellas, cruzar, laura: () => confirmar(ds.txnIdByKey["m1-T01"]), clip: () => confirmar(CLIP) };
}
const humanos = (r: ReconciliationResult) => r.matches.filter((m) => m.method === "humano").length;
const reposo = async (sesion: SesionMemoria) => vi.waitFor(() => expect(sesion.vista().aprendidos.map((a) => estadoDeAlias(sesion.vista(), a))).not.toContain("pendientes"));

describe("Publicación", () => {
  it("publica una sola vez el resultado, la memoria y el aviso, con lo humano separado de lo automático", async () => {
    const { sesion, publicados, laura } = await abrirReporte();
    await laura();
    expect(publicados).toHaveLength(1);
    expect(publicados[0]).toMatchObject({ kind: "done", confirmacion: { decididos: 2, sinFactura: 0, pasada: "completa", automaticasExtra: [{ txnId: T03 }] } });
    expect(sesion.vista()).toMatchObject({ ocupada: false, confirmando: false });
    await reposo(sesion);
    expect(palabras(guardada(recurrente))).toEqual(LAURA_Y_HALCON);
  });

  it("no pide el candado del navegador mientras calcula", async () => {
    const { sesion, laura } = await abrirReporte();
    const antes = turnos;
    const seguir = detenerPasada();
    const confirmacion = laura();
    expect(sesion.vista()).toMatchObject({ ocupada: true, confirmando: true });
    expect(turnos).toBe(antes);
    seguir();
    await confirmacion;
    expect(turnos).toBe(antes + 1);
  });
});

describe("A5: aprendizaje dentro del reporte", () => {
  it("sin RFC apto, el alias resuelve otro movimiento y queda como temporal, sin guardarse ni pasar a otro contexto", async () => {
    const { sesion, result, laura } = await abrirReporte(null);
    await laura();
    expect(result().matches.some((m) => m.txnId === T03)).toBe(true);
    expect(sesion.vista().aprendidos.map((a) => estadoDeAlias(sesion.vista(), a))).toEqual(["temporales", "temporales"]);
    expect(datos.size).toBe(0);
    expect((await abrirSesion(carga)).vista().memoria).toEqual(MEMORIA_VACIA);
  });

  it("si falla el guardado, la conciliación sigue siendo válida; el reintento guarda sin repetirla", async () => {
    fallaEscritura = true;
    const { sesion, result, publicados, laura } = await abrirReporte();
    await laura();
    await vi.waitFor(() => expect(sesion.vista()).toMatchObject({ aviso: "guardado", reintentable: true }));
    const copia = structuredClone(result());
    expect(copia.matches.some((m) => m.txnId === T03)).toBe(true);
    expect(sesion.vista().aprendidos.map((a) => estadoDeAlias(sesion.vista(), a))).toEqual(["pendientes", "pendientes"]);
    expect(datos.size).toBe(0);

    fallaEscritura = false;
    vi.mocked(reconcile).mockClear();
    await sesion.reintentar();
    expect(sesion.vista()).toMatchObject({ aviso: null, reintentable: false });
    expect(palabras(guardada(recurrente))).toEqual(LAURA_Y_HALCON);
    expect(result()).toEqual(copia);
    expect(publicados).toHaveLength(1);
    expect(reconcile).not.toHaveBeenCalled();
  });
});

describe("A6: estado asíncrono", () => {
  it("un doble clic aplica la decisión una sola vez", async () => {
    const { sesion, publicados, result, laura } = await abrirReporte();
    const seguir = detenerPasada();
    const clics = [laura(), laura()];
    seguir();
    await Promise.all(clics);
    await laura(); // otro clic, ya con el grupo resuelto
    expect(publicados).toHaveLength(1);
    expect(humanos(result())).toBe(2);
    expect(result().trace.filter((t) => t.agent === "Revisión humana")).toHaveLength(1);
    await reposo(sesion);
    expect(palabras(guardada(recurrente))).toEqual(LAURA_Y_HALCON);
    expect(sesion.vista().aprendidos).toHaveLength(2);
  });

  it("dos grupos confirmados seguidos: el segundo espera y al repetirlo parte del primero", async () => {
    const { sesion, publicados, result, laura, clip } = await abrirReporte();
    const seguir = detenerPasada();
    const primera = laura();
    await clip();
    expect(publicados).toHaveLength(0);
    seguir();
    await primera;
    expect(result().review.map((g) => g.txnIds.includes(CLIP))).toEqual([true]);
    await clip();
    expect(humanos(result())).toBe(4);
    expect(new Set(result().matches.map((m) => m.txnId)).size).toBe(result().matches.length);
    expect(result().matches.some((m) => m.txnId === T03)).toBe(true);
    await reposo(sesion);
    expect(guardada(recurrente)!.alias).toHaveLength(4);
  });

  it("si cambia el reporte durante el cálculo, no lo toca y guarda lo aprendido solo en su contexto", async () => {
    const viejo = await abrirReporte(recurrente, 1);
    const seguir = detenerPasada();
    const confirmacion = viejo.laura();
    const nuevo = await abrirReporte(carga, 2);
    const estadoNuevo = nuevo.pantalla.leer();
    viejo.pantalla.publicar(estadoNuevo);
    viejo.publicados.length = 0;
    seguir();
    await confirmacion;
    await reposo(viejo.sesion);
    expect(viejo.publicados).toEqual([]);
    expect(viejo.pantalla.leer()).toBe(estadoNuevo);
    expect(nuevo.sesion.vista().memoria).toEqual(MEMORIA_VACIA);
    expect([...datos.keys()]).toEqual([claveContexto(recurrente)]);
  });

  it.each(["olvidarTodo", "recargar", "olvidar"] as const)("«%s» durante el cálculo se hace después y no deja memoria fantasma", async (operacion) => {
    const previo = { tokens: ["NORTE"], rfc: "SGO160101SG1", nombre: "N", ejemplo: "NORTE", periodo: "2026-08", fecha: "2026-08-28" };
    datos.set(claveContexto(recurrente)!, JSON.stringify({ version: 1, alias: [previo] }));
    const { sesion, result, publicados, laura, clip } = await abrirReporte();
    const seguir = detenerPasada();
    const confirmacion = laura();
    const pendiente = operacion === "olvidar" ? sesion.olvidar(previo) : sesion[operacion]();
    seguir();
    await confirmacion;
    // La decisión se publicó, pero hasta que termine la otra operación no se acepta una más.
    expect(humanos(result())).toBe(2);
    await pendiente;
    expect(sesion.vista()).toMatchObject({ ocupada: false, confirmando: false, aviso: null });
    const esperado = { olvidarTodo: [], olvidar: LAURA_Y_HALCON, recargar: [...LAURA_Y_HALCON, "NORTE"].sort() }[operacion];
    expect(palabras(guardada(recurrente))).toEqual(esperado);
    expect(palabras(sesion.vista().memoria)).toEqual(esperado);
    await clip();
    expect(publicados).toHaveLength(2);
  });

  it("una excepción en la segunda pasada conserva la decisión y lo aprendido, avisa y libera la sesión", async () => {
    const { sesion, publicados, result, laura, clip } = await abrirReporte();
    const seguir = detenerPasada();
    const confirmacion = laura();
    seguir(new Error("falla simulada"));
    await confirmacion;
    expect(publicados).toHaveLength(1);
    expect(publicados[0]).toMatchObject({ confirmacion: { decididos: 2, pasada: "fallida", automaticasExtra: [] } });
    expect(humanos(result())).toBe(2);
    expect(result().matches.some((m) => m.txnId === T03)).toBe(false);
    await reposo(sesion);
    expect(palabras(guardada(recurrente))).toEqual(LAURA_Y_HALCON);
    await clip();
    expect(humanos(result())).toBe(4);
  });
});

describe("010-B: alias con evidencia en contra", () => {
  it("sin autorización se concilia, pero no queda en memoria, almacenamiento, pendientes ni segunda pasada", async () => {
    const { sesion, publicados, result, cruzar } = await abrirReporte();
    const antes = turnos;
    await cruzar();
    expect(humanos(result())).toBe(2);
    expect(result().matches.some((m) => m.txnId === T03)).toBe(false);
    expect(publicados[0]).toMatchObject({ confirmacion: { decididos: 2, automaticasExtra: [], noAprendidos: [{ evidencia: "contradiccion-directa" }, { evidencia: "asignacion-competidora" }] } });
    expect(sesion.vista()).toMatchObject({ memoria: MEMORIA_VACIA, aprendidos: [], aviso: null, reintentable: false, ocupada: false });
    expect(turnos).toBe(antes);
    expect(datos.size).toBe(0);
    expect(preguntaDeReemplazo({ kind: "done", solicitud: { id: 1, origen: "demo", contexto: recurrente }, result: result(), sesion })).toBeNull();
    expect((await abrirSesion(recurrente)).vista().memoria).toEqual(MEMORIA_VACIA);
  });

  it("con autorización se aprende solo lo autorizado, y con un fallo de guardado la decisión se conserva", async () => {
    fallaEscritura = true;
    const { sesion, result, huellas, cruzar } = await abrirReporte();
    await cruzar(huellas().slice(0, 1));
    await vi.waitFor(() => expect(sesion.vista()).toMatchObject({ aviso: "guardado", reintentable: true }));
    expect(humanos(result())).toBe(2);
    expect(palabras(sesion.vista().memoria)).toEqual(["DIAZ GOMEZ LAURA"]);
    fallaEscritura = false;
    await sesion.reintentar();
    expect(palabras(guardada(recurrente))).toEqual(["DIAZ GOMEZ LAURA"]);
  });

  it("una huella vista en otro contexto no autoriza nada", async () => {
    const otra = (await abrirReporte(carga, 2)).huellas();
    const { sesion, result, cruzar } = await abrirReporte();
    await cruzar(otra);
    expect(humanos(result())).toBe(2);
    expect(sesion.vista().memoria).toEqual(MEMORIA_VACIA);
  });

  it("sin contexto propio, lo autorizado es temporal y un doble clic no lo duplica", async () => {
    const { sesion, publicados, huellas, cruzar } = await abrirReporte(null);
    const autorizadas = huellas();
    await Promise.all([cruzar(autorizadas), cruzar(autorizadas)]);
    expect(publicados).toHaveLength(1);
    expect(sesion.vista().aprendidos.map((a) => estadoDeAlias(sesion.vista(), a))).toEqual(["temporales", "temporales"]);
    expect(datos.size).toBe(0);
  });
});

describe("A7: reemplazar el reporte", () => {
  it("solo pregunta si hay una confirmación en curso o aprendizaje sin guardar", async () => {
    expect(preguntaDeReemplazo({ kind: "idle" })).toBeNull();
    const { sesion, pantalla, laura, clip } = await abrirReporte();
    expect(preguntaDeReemplazo(pantalla.leer())).toBeNull();
    const seguir = detenerPasada();
    const confirmacion = laura();
    expect(preguntaDeReemplazo(pantalla.leer())).toBe("replace.confirming");
    seguir();
    await confirmacion;
    await reposo(sesion);
    expect(preguntaDeReemplazo(pantalla.leer())).toBeNull();

    fallaEscritura = true;
    await clip();
    await vi.waitFor(() => expect(sesion.vista().aviso).toBe("guardado"));
    expect(preguntaDeReemplazo(pantalla.leer())).toBe("replace.unsaved");
    fallaEscritura = false;
    await sesion.reintentar();
    expect(preguntaDeReemplazo(pantalla.leer())).toBeNull();
  });

  it("también pregunta si un conflicto impidió guardar, y no por lo que se sabía temporal", async () => {
    const conConflicto = await abrirReporte();
    datos.set(claveContexto(recurrente)!, JSON.stringify({ version: 1, alias: [{ tokens: ["NORTE"], rfc: "SGO160101SG1", nombre: "N", ejemplo: "", periodo: "", fecha: FECHA }] }));
    await conConflicto.laura();
    await vi.waitFor(() => expect(conConflicto.sesion.vista().aviso).toBe("conflicto"));
    expect(preguntaDeReemplazo(conConflicto.pantalla.leer())).toBe("replace.unsaved");

    const temporal = await abrirReporte(null);
    await temporal.laura();
    expect(preguntaDeReemplazo(temporal.pantalla.leer())).toBeNull();
  });

  it("los textos nuevos existen en ambos idiomas y distinguen dónde quedó el aprendizaje", () => {
    const claves = (Object.keys(messages.es) as (keyof typeof messages.es)[]).filter((k) => /^(confirmation|replace|learn)\.|^review\.confirming$/.test(k));
    expect(claves.length).toBeGreaterThan(10);
    for (const clave of claves) expect(messages.es[clave], clave).not.toBe(messages.en[clave]);
    for (const lang of ["es", "en"] as const) {
      const alcances = claves.filter((k) => k.startsWith("confirmation.scope.")).map((k) => messages[lang][k]);
      expect(new Set(alcances).size).toBe(5);
    }
  });
});
