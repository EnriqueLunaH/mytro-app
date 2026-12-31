import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST } from "@/app/api/reconcile/route";
import { borrarLegado, hayLegado } from "@/components/memoria-local";
import { abrirSesion, estadoDelAprendizaje, type SesionMemoria } from "@/components/sesion-memoria";
import { cuerpoCarga, cuerpoDemo, hayDecisiones, recibir, revisar, type Estado, type Solicitud } from "@/components/solicitud";
import { translateStep, translateTraceDetail } from "@/i18n/analysis";
import { messages } from "@/i18n/messages";
import { claveContexto, contextoCarga, contextoMuestra, type ContextoMemoria } from "../contexto-memoria";
import { decisionesDelOraculo } from "../evaluate";
import { createResolver, getProvider } from "../llm";
import { MEMORIA_VACIA, type AliasAprendido, type MemoriaAlias } from "../memoria";
import type { Resolver } from "../reconcile";
import { buildRecurringMonths } from "../recurrente";
import { aplicarRevisionConMemoria } from "../revision";
import { USER_RFC } from "../sample";
import type { ReconciliationResult, TraceEvent } from "../types";

vi.mock("../llm", async (original) => ({
  ...(await original<typeof import("../llm")>()),
  getProvider: vi.fn(() => null),
  createResolver: vi.fn(),
}));

// Usa la función real; solo una prueba sustituye su respuesta.
vi.mock("../revision", async (original) => {
  const real = await original<typeof import("../revision")>();
  return { ...real, aplicarRevisionConMemoria: vi.fn(real.aplicarRevisionConMemoria) };
});

const LEGADO = "mytro-memoria-v1";
const TITULAR_A = "AAA010101AA1";
const TITULAR_B = "BBB020202BB2";
const nov = contextoMuestra("nov")!;
const recurrente = contextoMuestra("recurrente-1")!;
const cargaA = contextoCarga(TITULAR_A)!;
const cargaB = contextoCarga(TITULAR_B)!;
const FECHA = "2026-09-30";

const alias = (token: string, rfc = "CMA150310AB1"): AliasAprendido => ({
  tokens: [token], rfc, nombre: `CLIENTE ${token}`, ejemplo: `SPEI RECIBIDO ${token}`, periodo: "2026-09", fecha: "2026-09-28",
});
const memoriaCon = (...lista: AliasAprendido[]): MemoriaAlias => ({ version: 1, alias: lista });
const NORTE = alias("NORTE");
const CENTRO = alias("CENTRO");
const SUR = alias("SURESTE");

type Operacion = "getItem" | "setItem" | "removeItem";

/** localStorage simulado: lo comparten las dos sesiones, igual que dos pestañas del mismo origen. */
class AlmacenCompartido {
  datos = new Map<string, string>();
  escrituras: string[] = [];
  falla: Operacion | null = null;
  private pasar(operacion: Operacion, clave: string) {
    if (operacion !== "getItem") this.escrituras.push(clave);
    if (this.falla === operacion) throw new Error(`falla simulada en ${operacion}`);
  }
  getItem(clave: string) { this.pasar("getItem", clave); return this.datos.get(clave) ?? null; }
  setItem(clave: string, valor: string) { this.pasar("setItem", clave); this.datos.set(clave, valor); }
  removeItem(clave: string) { this.pasar("removeItem", clave); this.datos.delete(clave); }
}

/** Candado con nombre y orden de llegada, como navigator.locks. */
class CandadosSimulados {
  nombres: string[] = [];
  private colas = new Map<string, Promise<unknown>>();
  request<T>(nombre: string, operar: () => T): Promise<T> {
    this.nombres.push(nombre);
    const turno = (this.colas.get(nombre) ?? Promise.resolve()).then(operar);
    this.colas.set(nombre, turno.catch(() => undefined));
    return turno;
  }
  /** Mantiene ocupado el candado hasta llamar a la función que devuelve. */
  ocupar(nombre: string): () => void {
    let liberar = () => {};
    void this.request(nombre, () => new Promise<void>((resolver) => { liberar = resolver; }));
    // La cola llama a la función en un microturno; hasta entonces, liberar aún no está asignada.
    return () => void Promise.resolve().then(() => Promise.resolve()).then(() => liberar());
  }
}

let almacen: AlmacenCompartido;
let candados: CandadosSimulados;
const guardada = (c: ContextoMemoria): MemoriaAlias | null => JSON.parse(almacen.datos.get(claveContexto(c)!) ?? "null");
const sembrar = (c: ContextoMemoria, m: MemoriaAlias) => almacen.datos.set(claveContexto(c)!, JSON.stringify(m));

beforeEach(() => {
  almacen = new AlmacenCompartido();
  candados = new CandadosSimulados();
  vi.stubGlobal("window", { localStorage: almacen });
  vi.stubGlobal("navigator", { locks: candados });
  vi.mocked(getProvider).mockReturnValue(null);
});
afterEach(() => vi.unstubAllGlobals());

const meses = buildRecurringMonths({ seed: 1, meses: 3 });
const peticionDemo = (cuerpo: object | string) =>
  new Request("http://localhost/api/reconcile", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: typeof cuerpo === "string" ? cuerpo : JSON.stringify(cuerpo),
  });
const peticionCarga = (body: FormData) => new Request("http://localhost/api/reconcile", { method: "POST", body });

async function resultadoDe(peticion: Request): Promise<ReconciliationResult> {
  const res = await POST(peticion);
  const datos = await res.json();
  expect(res.status, datos.error).toBe(200);
  return datos.result;
}
const pedirDemo = (ejemplo: string, memoria = MEMORIA_VACIA) =>
  resultadoDe(peticionDemo(cuerpoDemo({ banco: "csv", idioma: "es", ejemplo, contexto: contextoMuestra(ejemplo), memoria })));

/** Confirma todos los grupos del mes con la respuesta correcta. */
async function confirmarTodo(sesion: SesionMemoria, inicial: ReconciliationResult, mes = 1) {
  let result = inicial;
  while (result.review.length) {
    const item = result.review[0];
    const salida = (await sesion.confirmar(result, item.id, decisionesDelOraculo(item, result, meses[mes - 1]), FECHA))!;
    result = salida.result;
    await salida.guardado;
  }
  return result;
}
/** Confirma el primer grupo que enseña un alias. */
async function confirmarUno(sesion: SesionMemoria, inicial: ReconciliationResult) {
  for (const item of inicial.review) {
    const antes = sesion.vista().memoria.alias.length;
    const salida = (await sesion.confirmar(inicial, item.id, decisionesDelOraculo(item, inicial, meses[0]), FECHA))!;
    await salida.guardado;
    if (sesion.vista().memoria.alias.length > antes) return salida.result;
  }
  throw new Error("Ningún grupo enseñó un alias");
}

function archivosDeCarga(rfc?: string) {
  const form = new FormData();
  for (const f of meses[1].cfdiFiles) form.append("cfdi", new File([f.content], f.name));
  form.append("banco", new File([meses[1].bankCsv.content], "banco.csv"));
  if (rfc !== undefined) form.append("rfc", rfc);
  return form;
}

const solicitud = (id: number, contexto: ContextoMemoria | null = nov): Solicitud => ({ id, origen: "demo", contexto });

describe("Solicitudes y respuestas", () => {
  it("adjunta contexto y memoria como objetos en la demo y como texto en la carga", () => {
    const memoria = memoriaCon(NORTE);
    expect(JSON.parse(cuerpoDemo({ banco: "csv", idioma: "en", ejemplo: "recurrente-2", contexto: recurrente, memoria }))).toEqual({
      banco: "csv", idioma: "en", ejemplo: "recurrente-2", contextoMemoria: recurrente, memoria,
    });
    const original = archivosDeCarga(TITULAR_A);
    const form = cuerpoCarga(original, { idioma: "en", contexto: cargaA, memoria });
    expect(JSON.parse(form.get("memoria") as string)).toEqual(memoria);
    expect(JSON.parse(form.get("contextoMemoria") as string)).toEqual(cargaA);
    expect(form.getAll("cfdi")).toHaveLength(meses[1].cfdiFiles.length);
    expect(original.has("memoria")).toBe(false);
  });

  it("A2: sin RFC omite ambos campos; con RFC explícito viaja solo su memoria", async () => {
    sembrar(cargaA, memoriaCon(NORTE));
    sembrar(cargaB, memoriaCon(CENTRO));
    for (const rfc of [undefined, "", "XAXX010101000", "no-valido"]) {
      const contexto = contextoCarga(rfc);
      const { memoria } = (await abrirSesion(contexto)).vista();
      const form = cuerpoCarga(archivosDeCarga(rfc), { idioma: "es", contexto, memoria });
      expect(form.has("memoria")).toBe(false);
      expect(form.has("contextoMemoria")).toBe(false);
    }
    const { memoria } = (await abrirSesion(cargaA)).vista();
    const texto = cuerpoCarga(archivosDeCarga(TITULAR_A), { idioma: "es", contexto: cargaA, memoria }).get("memoria") as string;
    expect(texto).toContain("NORTE");
    expect(texto).not.toContain("CENTRO");
  });

  it("omite ambos campos si no hay alias", () => {
    const cuerpo = JSON.parse(cuerpoDemo({ banco: "csv", idioma: "es", ejemplo: "nov", contexto: nov, memoria: MEMORIA_VACIA }));
    expect(Object.keys(cuerpo).sort()).toEqual(["banco", "ejemplo", "idioma"]);
  });

  it("A1: una respuesta anterior nunca reemplaza a otra más reciente", async () => {
    const result = await pedirDemo("nov");
    const sesion = await abrirSesion(nov);
    const cargando: Estado = { kind: "loading", solicitud: solicitud(2) };
    const vieja = { kind: "done", result, sesion } as const;
    expect(recibir(cargando, 1, vieja)).toBe(cargando);
    expect(recibir(cargando, 1, { kind: "error", message: "x" })).toBe(cargando);
    const listo = recibir(cargando, 2, vieja);
    expect(listo).toMatchObject({ kind: "done", solicitud: { id: 2 } });
    expect(recibir(listo, 1, { kind: "error", message: "x" })).toBe(listo);
    expect(revisar(listo, 1, { ...result, review: [] })).toBe(listo);
    expect(revisar(cargando, 2, result)).toBe(cargando);
  });

  it("detecta si el reporte tiene decisiones temporales", async () => {
    const result = await pedirDemo("recurrente-1");
    const sesion = await abrirSesion(null);
    const listo = recibir({ kind: "loading", solicitud: solicitud(1) }, 1, { kind: "done", result, sesion });
    expect(hayDecisiones(listo)).toBe(false);
    const item = result.review[0];
    const { result: revisado } = (await sesion.confirmar(result, item.id, item.txnIds.map((txnId) => ({ txnId, eventIds: [] })), FECHA))!;
    expect(hayDecisiones(revisar(listo, 1, revisado))).toBe(true);
  });
});

describe("Memoria del reporte", () => {
  it("A1: los meses 2 y 3 recuperan lo confirmado en el mes 1 aunque se elija noviembre", async () => {
    const sesion = await abrirSesion(contextoMuestra("recurrente-1"));
    const lento = await pedirDemo("recurrente-1", sesion.vista().memoria);
    // Mientras tanto se eligió noviembre: su contexto no cambia el del reporte.
    const sesionNov = await abrirSesion(nov);
    await confirmarTodo(sesion, lento);

    for (const mes of [2, 3]) {
      const { memoria } = (await abrirSesion(contextoMuestra(`recurrente-${mes}`))).vista();
      expect(memoria.alias.length).toBeGreaterThan(0);
      const result = await pedirDemo(`recurrente-${mes}`, memoria);
      expect(result.trace.find((t) => t.step === "Usar memoria de alias")!.detail).toMatch(/^[1-9]/);
    }
    expect(sesionNov.vista().memoria).toEqual(MEMORIA_VACIA);
    expect([...almacen.datos.keys()]).toEqual([claveContexto(recurrente)]);
  });

  it("abrir una sesión y recibir un resultado con IA o reglas no escribe nada", async () => {
    const resolver: Resolver = async (grupo) =>
      grupo.pairs.slice(0, 1).map((p) => ({ txnId: p.txnId, eventId: p.eventId, confidence: 0.99, razon: "sugerencia" }));
    vi.mocked(getProvider).mockReturnValue({ name: "gemini", model: "simulado" } as unknown as ReturnType<typeof getProvider>);
    vi.mocked(createResolver).mockReturnValue({ resolver, usage: () => undefined } as unknown as ReturnType<typeof createResolver>);
    await abrirSesion(recurrente);
    const result = await pedirDemo("recurrente-1");
    expect(createResolver).toHaveBeenCalled();
    expect(result.matches.length).toBeGreaterThan(0);
    expect(almacen.escrituras).toEqual([]);
  });

  it("una decisión inválida o repetida no cambia el reporte ni la memoria", async () => {
    const sesion = await abrirSesion(recurrente);
    const result = await pedirDemo("recurrente-1");
    expect(await sesion.confirmar(result, "no-existe", [], FECHA)).toBeNull();
    expect(await sesion.confirmar(result, result.review[0].id, [], FECHA)).toBeNull();
    expect(almacen.escrituras).toEqual([]);
  });

  it("«ninguna de estas facturas» no enseña ni escribe", async () => {
    const sesion = await abrirSesion(recurrente);
    const result = await pedirDemo("recurrente-1");
    const item = result.review[0];
    await (await sesion.confirmar(result, item.id, item.txnIds.map((txnId) => ({ txnId, eventIds: [] })), FECHA))!.guardado;
    expect(almacen.escrituras).toEqual([]);
  });

  it("sin contexto conserva las decisiones solo en el reporte", async () => {
    const sesion = await abrirSesion(null);
    const result = await confirmarTodo(sesion, await pedirDemo("recurrente-1"));
    expect(result.matches.some((m) => m.method === "humano")).toBe(true);
    expect(sesion.vista().aviso).toBeNull();
    expect(almacen.datos.size).toBe(0);
  });

  it("dos confirmaciones seguidas, sin esperar el guardado, conservan ambos aprendizajes", async () => {
    const sesion = await abrirSesion(recurrente);
    let result = await pedirDemo("recurrente-1");
    const guardados: Promise<void>[] = [];
    while (result.review.length) {
      const item = result.review[0];
      const salida = (await sesion.confirmar(result, item.id, decisionesDelOraculo(item, result, meses[0]), FECHA))!;
      result = salida.result;
      guardados.push(salida.guardado);
    }
    // Abrir otra solicitud espera su turno: ya ve lo que se estaba guardando.
    const siguiente = await abrirSesion(recurrente);
    await Promise.all(guardados);
    expect(sesion.vista()).toMatchObject({ aviso: null });
    expect(siguiente.vista().memoria).toEqual(sesion.vista().memoria);
    expect(guardada(recurrente)).toEqual(sesion.vista().memoria);
    expect(guardada(recurrente)!.alias.length).toBeGreaterThan(1);
  });

  it("A4: si falla la escritura, conserva la decisión, avisa y lo guarda en el siguiente intento", async () => {
    almacen.datos.set(LEGADO, "{legado roto");
    const sesion = await abrirSesion(recurrente);
    almacen.falla = "setItem";
    const result = await confirmarUno(sesion, await pedirDemo("recurrente-1"));
    expect(result.matches.some((m) => m.method === "humano")).toBe(true);
    expect(sesion.vista().aviso).toBe("guardado");
    expect(almacen.datos.get(LEGADO)).toBe("{legado roto");

    almacen.falla = null;
    await confirmarTodo(sesion, result);
    expect(sesion.vista().aviso).toBeNull();
    expect(guardada(recurrente)).toEqual(sesion.vista().memoria);
  });

  it("distingue los fallos de lectura, guardado y borrado", async () => {
    sembrar(cargaA, memoriaCon(NORTE));
    almacen.falla = "getItem";
    const ilegible = await abrirSesion(cargaA);
    expect(ilegible.vista()).toMatchObject({ aviso: "lectura", memoria: MEMORIA_VACIA });

    // Al volver el acceso hay una memoria que esta sesión no conocía: no la pisa.
    almacen.falla = null;
    await confirmarUno(ilegible, await pedirDemo("recurrente-1"));
    expect(ilegible.vista().aviso).toBe("conflicto");
    expect(guardada(cargaA)).toEqual(memoriaCon(NORTE));

    const sesion = await abrirSesion(cargaA);
    almacen.falla = "setItem";
    await sesion.olvidar(NORTE);
    expect(sesion.vista()).toMatchObject({ aviso: "borrado", memoria: memoriaCon(NORTE) });
    almacen.falla = "removeItem";
    await sesion.olvidarTodo();
    expect(sesion.vista()).toMatchObject({ aviso: "borrado", memoria: memoriaCon(NORTE) });
  });

  it("protege la memoria dañada hasta que se restablece", async () => {
    const clave = claveContexto(cargaA)!;
    almacen.datos.set(clave, "{roto");
    const sesion = await abrirSesion(cargaA);
    expect(sesion.vista()).toMatchObject({ aviso: "danada", memoria: MEMORIA_VACIA });
    const result = await confirmarUno(sesion, await pedirDemo("recurrente-1"));
    expect(sesion.vista().aviso).toBe("danada");
    expect(almacen.datos.get(clave)).toBe("{roto");

    await sesion.restablecer();
    expect(sesion.vista()).toMatchObject({ aviso: null, memoria: MEMORIA_VACIA });
    expect(almacen.datos.has(clave)).toBe(false);
    await confirmarTodo(sesion, result);
    expect(guardada(cargaA)!.alias.length).toBeGreaterThan(0);
  });

  it("distingue lo guardado dañado de una memoria nueva inválida", async () => {
    const result = await pedirDemo("recurrente-1");
    sembrar(cargaA, memoriaCon(NORTE));
    // La fecha inválida impide aprender: la memoria guardada no se toca ni se declara dañada.
    const sesion = await abrirSesion(cargaA);
    const item = result.review[0];
    await (await sesion.confirmar(result, item.id, decisionesDelOraculo(item, result, meses[0]), "fecha"))!.guardado;
    expect(guardada(cargaA)).toEqual(memoriaCon(NORTE));
    expect(sesion.vista().aviso).toBeNull();

    // Aunque la revisión devolviera una memoria inválida, no se guarda ni se culpa a la que ya había.
    vi.mocked(aplicarRevisionConMemoria).mockResolvedValueOnce({ result, memoria: memoriaCon(alias("NORTE", "RFC MALO")), aprendidos: [CENTRO], noAprendidos: [], automaticasExtra: [], atribuciones: {}, pasada: "completa" });
    const invalida = await abrirSesion(cargaA);
    await (await invalida.confirmar(result, item.id, decisionesDelOraculo(item, result, meses[0]), FECHA))!.guardado;
    expect(invalida.vista().aviso).toBe("invalida");
    expect(guardada(cargaA)).toEqual(memoriaCon(NORTE));

    // Se daña después de abrir el reporte.
    almacen.datos.set(claveContexto(cargaA)!, "{roto");
    await confirmarUno(sesion, result);
    expect(sesion.vista().aviso).toBe("danada");
    expect(almacen.datos.get(claveContexto(cargaA)!)).toBe("{roto");
  });

  it("no pisa ni restablece una memoria que otra pestaña ya reparó", async () => {
    almacen.datos.set(claveContexto(cargaA)!, "{roto");
    const sesion = await abrirSesion(cargaA);
    sembrar(cargaA, memoriaCon(CENTRO));
    await confirmarUno(sesion, await pedirDemo("recurrente-1"));
    expect(sesion.vista().aviso).toBe("conflicto");
    expect(guardada(cargaA)).toEqual(memoriaCon(CENTRO));
    await sesion.restablecer();
    expect(sesion.vista().aviso).toBe("conflicto");
    expect(guardada(cargaA)).toEqual(memoriaCon(CENTRO));
  });

  it("A4: detecta y borra el legado sin tocar los contextos", () => {
    sembrar(cargaA, memoriaCon(NORTE));
    almacen.datos.set(LEGADO, "{roto");
    expect(hayLegado()).toEqual({ ok: true, valor: true });
    expect(borrarLegado().ok).toBe(true);
    expect([...almacen.datos.keys()]).toEqual([claveContexto(cargaA)]);
  });
});

describe.each(["con candados", "sin candados"])("A5: escrituras obsoletas (%s)", (modo) => {
  beforeEach(() => {
    if (modo === "sin candados") vi.stubGlobal("navigator", {});
  });

  it("A5.1 y A5.5: el segundo cliente no borra lo que añadió el primero y conserva su decisión", async () => {
    sembrar(recurrente, memoriaCon(SUR));
    const [uno, dos] = [await abrirSesion(recurrente), await abrirSesion(recurrente)];
    const inicial = await pedirDemo("recurrente-1");
    await confirmarUno(uno, inicial);
    const trasUno = guardada(recurrente)!;
    expect(trasUno.alias.length).toBeGreaterThan(1);

    // El segundo confirma otro grupo desde su copia anterior.
    const item = inicial.review.at(-1)!;
    const salida = (await dos.confirmar(inicial, item.id, decisionesDelOraculo(item, inicial, meses[0]), FECHA))!;
    await salida.guardado;
    expect(salida.result.matches.some((m) => m.method === "humano")).toBe(true);
    expect(dos.vista().aviso).toBe("conflicto");
    expect(guardada(recurrente)).toEqual(trasUno);

    // Reintentar sin actualizar sigue sin pisar nada; actualizar recupera lo guardado.
    await confirmarTodo(dos, salida.result);
    expect(guardada(recurrente)).toEqual(trasUno);
    await dos.recargar();
    expect(dos.vista()).toMatchObject({ aviso: null, memoria: trasUno });
    await dos.olvidar(SUR);
    expect(guardada(recurrente)).toEqual(memoriaCon(...trasUno.alias.slice(1)));
  });

  it("A5.2: los alias eliminados no reaparecen", async () => {
    sembrar(recurrente, memoriaCon(NORTE, CENTRO));
    const [uno, dos] = [await abrirSesion(recurrente), await abrirSesion(recurrente)];
    await uno.olvidarTodo();
    await confirmarUno(dos, await pedirDemo("recurrente-1"));
    expect(dos.vista().aviso).toBe("conflicto");
    expect(guardada(recurrente)).toBeNull();
    await dos.recargar();
    expect(dos.vista()).toMatchObject({ aviso: null, memoria: MEMORIA_VACIA });
  });

  it("A5.3: olvidar desde una copia anterior no elimina otro alias", async () => {
    sembrar(cargaA, memoriaCon(NORTE, CENTRO, SUR));
    const [uno, dos] = [await abrirSesion(cargaA), await abrirSesion(cargaA)];
    await uno.olvidar(NORTE);
    await dos.olvidar(dos.vista().memoria.alias[0]);
    expect(dos.vista().aviso).toBe("conflicto");
    expect(guardada(cargaA)).toEqual(memoriaCon(CENTRO, SUR));
    // Tras actualizar, el alias elegido antes ya no existe y su lugar lo ocupa otro.
    await dos.recargar();
    await dos.olvidar(NORTE);
    expect(guardada(cargaA)).toEqual(memoriaCon(CENTRO, SUR));
  });

  it("olvidar dos veces el mismo alias no elimina el siguiente", async () => {
    sembrar(cargaA, memoriaCon(NORTE, CENTRO));
    const sesion = await abrirSesion(cargaA);
    await Promise.all([sesion.olvidar(NORTE), sesion.olvidar(NORTE)]);
    expect(guardada(cargaA)).toEqual(memoriaCon(CENTRO));
  });

  it("«olvidar todo» no borra lo que otro cliente añadió sin que se viera", async () => {
    sembrar(cargaA, memoriaCon(NORTE));
    const sesion = await abrirSesion(cargaA);
    sembrar(cargaA, memoriaCon(NORTE, CENTRO));
    await sesion.olvidarTodo();
    expect(sesion.vista().aviso).toBe("conflicto");
    expect(guardada(cargaA)).toEqual(memoriaCon(NORTE, CENTRO));
  });

  it("A5.4: los cambios en otro contexto no generan conflicto", async () => {
    sembrar(cargaA, memoriaCon(NORTE));
    const [a, b, muestra] = [await abrirSesion(cargaA), await abrirSesion(cargaB), await abrirSesion(nov)];
    const result = await pedirDemo("recurrente-1");
    await confirmarUno(b, result);
    await confirmarUno(muestra, result);
    await confirmarUno(a, result);
    expect([a, b, muestra].map((s) => s.vista().aviso)).toEqual([null, null, null]);
    expect(guardada(cargaA)).toEqual(memoriaCon(NORTE, ...guardada(cargaB)!.alias));
  });
});

describe("A6: una operación pendiente no borra lo que se aprende después", () => {
  const TOKENS = ["DIAZ GOMEZ LAURA", "CORPORATIVA HALCON TESORERIA"];
  const guardados = () => (guardada(recurrente)?.alias ?? []).map((a) => a.tokens.join(" "));
  const enMemoria = (s: SesionMemoria) => s.vista().memoria.alias.map((a) => a.tokens.join(" "));

  /** Lanza la operación con el candado ocupado y confirma a Laura y Halcón sin esperarla. */
  async function confirmarDurante(sesion: SesionMemoria, result: ReconciliationResult, operar: () => Promise<void>) {
    const item = result.review[0];
    const confirmar = () => sesion.confirmar(result, item.id, decisionesDelOraculo(item, result, meses[0]), FECHA);
    const liberar = candados.ocupar(claveContexto(recurrente)!);
    const operacion = operar();
    const primera = await confirmar();
    liberar();
    await operacion;
    // Si la sesión rechazó la confirmación, la persona la repite al terminar la operación.
    const salida = primera ?? (await confirmar())!;
    await salida.guardado;
    expect(salida.result.matches.filter((m) => m.method === "humano")).toHaveLength(2);
    return salida.result;
  }

  it("A6.1: borrado total pendiente", async () => {
    sembrar(recurrente, memoriaCon(NORTE));
    const sesion = await abrirSesion(recurrente);
    await confirmarDurante(sesion, await pedirDemo("recurrente-1"), sesion.olvidarTodo);
    expect(guardados()).toEqual(TOKENS);
    expect(enMemoria(sesion)).toEqual(TOKENS);
  });

  it("A6.1: borrado total pendiente de los mismos alias que se vuelven a confirmar", async () => {
    const sesion = await abrirSesion(recurrente);
    const result = await pedirDemo("recurrente-1");
    await confirmarUno(sesion, result);
    expect(guardados()).toEqual(TOKENS);
    await confirmarDurante(sesion, result, sesion.olvidarTodo);
    expect(guardados()).toEqual(TOKENS);
  });

  it("A6.2: recarga pendiente tras un conflicto, sin resucitar lo eliminado", async () => {
    sembrar(recurrente, memoriaCon(NORTE, CENTRO));
    const [uno, dos] = [await abrirSesion(recurrente), await abrirSesion(recurrente)];
    await dos.olvidarTodo();
    await uno.olvidar(NORTE);
    expect(uno.vista().aviso).toBe("conflicto");
    await confirmarDurante(uno, await pedirDemo("recurrente-1"), uno.recargar);
    expect(guardados()).toEqual(TOKENS);
    expect(enMemoria(uno)).toEqual(TOKENS);
    expect(uno.vista().aviso).toBeNull();
  });

  it("A6.3: restablecimiento pendiente de una memoria dañada", async () => {
    almacen.datos.set(claveContexto(recurrente)!, "{roto");
    const sesion = await abrirSesion(recurrente);
    await confirmarDurante(sesion, await pedirDemo("recurrente-1"), sesion.restablecer);
    expect(guardados()).toEqual(TOKENS);
    expect(sesion.vista().aviso).toBeNull();
  });

  it("A6.3: olvido individual pendiente, también del alias que se vuelve a confirmar", async () => {
    sembrar(recurrente, memoriaCon(NORTE, CENTRO));
    const sesion = await abrirSesion(recurrente);
    const result = await pedirDemo("recurrente-1");
    await confirmarDurante(sesion, result, () => sesion.olvidar(NORTE));
    expect(guardados()).toEqual(["CENTRO", ...TOKENS]);
    const laura = sesion.vista().memoria.alias[1];
    await confirmarDurante(sesion, result, () => sesion.olvidar(laura));
    expect(guardados().sort()).toEqual(["CENTRO", ...TOKENS].sort());
  });

  it("restablecer dos veces seguidas no inventa un conflicto", async () => {
    almacen.datos.set(claveContexto(recurrente)!, "{roto");
    const sesion = await abrirSesion(recurrente);
    await Promise.all([sesion.restablecer(), sesion.restablecer()]);
    expect(sesion.vista().aviso).toBeNull();
  });
});

it("A6: mientras hay una operación pendiente se rechaza la confirmación, sin cambiar nada, y luego se acepta", async () => {
  sembrar(recurrente, memoriaCon(NORTE));
  const sesion = await abrirSesion(recurrente);
  const result = await pedirDemo("recurrente-1");
  const item = result.review[0];
  const decisiones = decisionesDelOraculo(item, result, meses[0]);
  const vistas: boolean[] = [];
  sesion.suscribir(() => vistas.push(sesion.vista().ocupada));
  const liberar = candados.ocupar(claveContexto(recurrente)!);
  const operaciones = [sesion.olvidar(NORTE), sesion.recargar()];
  expect(sesion.vista().ocupada).toBe(true);
  const antes = sesion.vista();
  expect(await sesion.confirmar(result, item.id, decisiones, FECHA)).toBeNull();
  expect(sesion.vista()).toBe(antes);
  liberar();
  await operaciones[0];
  expect(sesion.vista().memoria).toEqual(MEMORIA_VACIA);
  await operaciones[1];
  expect(sesion.vista().ocupada).toBe(false);
  expect(vistas.at(-1)).toBe(false);
  expect(await sesion.confirmar(result, item.id, decisiones, FECHA)).not.toBeNull();
});

it("si la recarga no puede leer, no descarta nada y se puede repetir", async () => {
  sembrar(cargaA, memoriaCon(NORTE));
  const sesion = await abrirSesion(cargaA);
  sembrar(cargaA, memoriaCon(CENTRO));
  await sesion.olvidar(NORTE);
  almacen.falla = "getItem";
  await sesion.recargar();
  expect(sesion.vista()).toMatchObject({ aviso: "recarga", memoria: memoriaCon(NORTE), ocupada: false });
  almacen.falla = null;
  await sesion.recargar();
  expect(sesion.vista()).toMatchObject({ aviso: null, memoria: memoriaCon(CENTRO) });
});

describe("A7 y A8: reintento y estado real del aprendizaje", () => {
  const estado = (s: SesionMemoria) => estadoDelAprendizaje(s.vista());
  const nada = { guardados: 0, pendientes: 0, temporales: 0, noGuardados: 0, olvidados: 0 };

  /** Reporte ya revisado por completo cuyo aprendizaje no se pudo guardar. */
  async function conGuardadoFallido(contexto = recurrente) {
    const sesion = await abrirSesion(contexto);
    almacen.falla = "setItem";
    const result = await confirmarTodo(sesion, await pedirDemo("recurrente-1"));
    expect(result.review).toEqual([]);
    expect(sesion.vista()).toMatchObject({ aviso: "guardado", reintentable: true });
    return { sesion, result, aprendidos: sesion.vista().aprendidos.length };
  }

  it("A7.1: tras fallar la última revisión, reintentar la deja disponible para el mes siguiente", async () => {
    const { sesion, result, aprendidos } = await conGuardadoFallido();
    const copia = structuredClone(result);
    expect(estado(sesion)).toEqual({ ...nada, pendientes: aprendidos });
    expect((await abrirSesion(contextoMuestra("recurrente-2"))).vista().memoria).toEqual(MEMORIA_VACIA);

    // Si vuelve a fallar, todo sigue pendiente.
    await sesion.reintentar();
    expect(sesion.vista()).toMatchObject({ aviso: "guardado", reintentable: true });

    almacen.falla = null;
    await sesion.reintentar();
    expect(sesion.vista()).toMatchObject({ aviso: null, reintentable: false });
    expect(estado(sesion)).toEqual({ ...nada, guardados: aprendidos });
    expect(result).toEqual(copia);
    const { memoria } = (await abrirSesion(contextoMuestra("recurrente-2"))).vista();
    const mes2 = await pedirDemo("recurrente-2", memoria);
    expect(mes2.trace.find((t) => t.step === "Usar memoria de alias")!.detail).toMatch(/^[1-9]/);
  });

  it("A7.2: el reintento no pisa lo que otra pestaña añadió, borró o dañó", async () => {
    for (const [cambio, aviso] of [
      [() => sembrar(recurrente, memoriaCon(CENTRO)), "conflicto"],
      [() => almacen.datos.delete(claveContexto(recurrente)!), "conflicto"],
      [() => almacen.datos.set(claveContexto(recurrente)!, "{roto"), "danada"],
    ] as const) {
      almacen.falla = null;
      sembrar(recurrente, memoriaCon(NORTE));
      const { sesion, aprendidos } = await conGuardadoFallido();
      almacen.falla = null;
      cambio();
      const antes = almacen.datos.get(claveContexto(recurrente)!);
      await sesion.reintentar();
      expect(sesion.vista()).toMatchObject({ aviso, reintentable: false });
      expect(estado(sesion)).toEqual({ ...nada, noGuardados: aprendidos });
      await sesion.reintentar();
      expect(almacen.datos.get(claveContexto(recurrente)!)).toBe(antes);
    }
  });

  it("A7.3: dos reintentos rápidos escriben una sola vez y no duplican alias", async () => {
    const { sesion, aprendidos } = await conGuardadoFallido();
    almacen.falla = null;
    almacen.escrituras = [];
    await Promise.all([sesion.reintentar(), sesion.reintentar()]);
    expect(almacen.escrituras).toEqual([claveContexto(recurrente)]);
    expect(guardada(recurrente)!.alias).toHaveLength(aprendidos);
    expect(sesion.vista().aprendidos).toHaveLength(aprendidos);
  });

  it("A7.4: sin RFC apto el aprendizaje es temporal y no hay nada que reintentar", async () => {
    const sesion = await abrirSesion(contextoCarga(""));
    await confirmarTodo(sesion, await pedirDemo("recurrente-1"));
    const { aprendidos, reintentable } = sesion.vista();
    expect(aprendidos.length).toBeGreaterThan(0);
    expect(reintentable).toBe(false);
    expect(estado(sesion)).toEqual({ ...nada, temporales: aprendidos.length });
    await sesion.reintentar();
    expect(almacen.escrituras).toEqual([]);
  });

  it("un borrado fallido no quita el reintento pendiente", async () => {
    const { sesion } = await conGuardadoFallido();
    await sesion.olvidar(sesion.vista().memoria.alias[0]);
    expect(sesion.vista()).toMatchObject({ aviso: "borrado", reintentable: true });
    almacen.falla = null;
    await sesion.reintentar();
    expect(guardada(recurrente)).toEqual(sesion.vista().memoria);
  });

  it("A8: el estado sigue al alias mientras se guarda, si se olvida y si otra pestaña lo borra", async () => {
    const sesion = await abrirSesion(recurrente);
    const result = await pedirDemo("recurrente-1");
    const item = result.review[0];
    const liberar = candados.ocupar(claveContexto(recurrente)!);
    const { guardado } = (await sesion.confirmar(result, item.id, decisionesDelOraculo(item, result, meses[0]), FECHA))!;
    expect(estado(sesion)).toEqual({ ...nada, pendientes: 2 });
    liberar();
    await guardado;
    expect(estado(sesion)).toEqual({ ...nada, guardados: 2 });
    await sesion.olvidar(sesion.vista().memoria.alias[0]);
    expect(estado(sesion)).toEqual({ ...nada, guardados: 1, olvidados: 1 });
    almacen.datos.clear();
    await sesion.olvidarTodo();
    expect(sesion.vista().aviso).toBe("conflicto");
    expect(estado(sesion)).toEqual({ ...nada, noGuardados: 1, olvidados: 1 });
  });

  it("A8: los textos distinguen los cuatro estados en ambos idiomas", () => {
    for (const lang of ["es", "en"] as const) {
      const textos = (["learned", "guardados", "pendientes", "temporales"] as const).map((clave) => messages[lang][`learning.${clave}`]);
      expect(new Set(textos).size).toBe(4);
      expect(messages[lang]["memory.description"]).toMatch(lang === "es" ? /solo .*si queda guardada/i : /only if it is saved/);
      expect(messages[lang]["memory.notice.guardado"]).toMatch(lang === "es" ? /aún no lo usarán.*reintentarlo/ : /not use it yet.*retry/);
    }
  });
});

it("las operaciones de un contexto se serializan con su propio candado", async () => {
  await (await abrirSesion(cargaA)).olvidarTodo();
  await abrirSesion(null);
  expect(candados.nombres).toEqual([claveContexto(cargaA), claveContexto(cargaA)]);
});

it("si el navegador rechaza el candado, la operación se hace una sola vez", async () => {
  vi.stubGlobal("navigator", { locks: { request: () => Promise.reject(new Error("SecurityError")) } });
  sembrar(cargaA, memoriaCon(NORTE));
  await (await abrirSesion(cargaA)).olvidar(NORTE);
  expect(almacen.escrituras).toEqual([claveContexto(cargaA)]);
});

it("el cliente ya no usa la memoria global", () => {
  const leer = (archivo: string) => readFileSync(join(process.cwd(), "src/components", archivo), "utf8");
  for (const archivo of ["Reconciler.tsx", "MemoryPanel.tsx", "sesion-memoria.ts", "solicitud.ts"]) {
    expect(/cargarMemoria|guardarMemoria|mytro-memoria-v1|localStorage/.test(leer(archivo)), archivo).toBe(false);
  }
  expect(leer("memoria-local.ts")).not.toMatch(/cargarMemoria|guardarMemoria/);
});

describe("POST /api/reconcile: contexto de la memoria", () => {
  const TITULAR = USER_RFC;
  const comparable = ({ matches, review, findings, resumen }: ReconciliationResult) => ({ matches, review, findings, resumen });
  const avisos = (trace: TraceEvent[]) => trace.filter((t) => ["Memoria de alias", "Alias memory"].includes(t.step));
  let util: MemoriaAlias;
  let control: ReturnType<typeof comparable>;

  beforeEach(async () => {
    const sesion = await abrirSesion(recurrente);
    await confirmarTodo(sesion, await pedirDemo("recurrente-1"));
    util = sesion.vista().memoria;
    control = comparable(await pedirDemo("recurrente-2"));
  });

  const demo = (extra: object) => peticionDemo({ banco: "csv", idioma: "es", ejemplo: "recurrente-2", ...extra });
  function carga(rfc: string | undefined, campos: Record<string, string>) {
    const form = archivosDeCarga(rfc);
    for (const [campo, valor] of Object.entries(campos)) form.set(campo, valor);
    return peticionCarga(form);
  }
  const texto = (contexto: unknown) => ({ contextoMemoria: JSON.stringify(contexto), memoria: JSON.stringify(util) });

  it("usa la memoria cuyo contexto corresponde, en demo y en carga", async () => {
    const titular = contextoCarga(TITULAR)!;
    for (const peticion of [
      demo({ contextoMemoria: recurrente, memoria: util }),
      carga(TITULAR, texto(titular)),
      carga(` ${TITULAR.toLowerCase()} `, texto(titular)),
    ]) {
      const result = await resultadoDe(peticion);
      expect(avisos(result.trace)).toEqual([]);
      expect(result.trace.some((t) => t.step === "Usar memoria de alias")).toBe(true);
      expect(comparable(result)).not.toEqual(control);
    }
  });

  it("A3: ignora con aviso la memoria sin contexto, con otro contexto o mal formada", async () => {
    const casos: [string, Request][] = [
      ["demo sin contexto", demo({ memoria: util })],
      ["demo con otro contexto", demo({ contextoMemoria: nov, memoria: util })],
      ["demo con contexto de carga", demo({ contextoMemoria: cargaA, memoria: util })],
      ["demo mal formada", demo({ contextoMemoria: recurrente, memoria: { version: 9 } })],
      ["carga sin contexto", carga(TITULAR, { memoria: JSON.stringify(util) })],
      ["carga con otro RFC", carga(TITULAR, texto(cargaA))],
      ["carga sin RFC explícito", carga(undefined, texto(contextoCarga(TITULAR)))],
      ["carga mal formada", carga(TITULAR, { ...texto(contextoCarga(TITULAR)), memoria: "{roto" })],
      ["carga con contexto ilegible", carga(TITULAR, { ...texto(null), contextoMemoria: "{roto" })],
      ["carga demasiado larga", carga(TITULAR, { ...texto(contextoCarga(TITULAR)), memoria: JSON.stringify(util).padEnd(200_001) })],
    ];
    for (const [nombre, peticion] of casos) {
      const result = await resultadoDe(peticion);
      expect(comparable(result), nombre).toEqual(control);
      expect(avisos(result.trace), nombre).toHaveLength(1);
      expect(avisos(result.trace)[0].status, nombre).toBe("aviso");
      expect(result.trace.some((t) => t.step === "Usar memoria de alias"), nombre).toBe(false);
      const aviso = JSON.stringify(avisos(result.trace));
      for (const a of util.alias) for (const dato of [a.rfc, a.nombre, a.ejemplo]) expect(aviso, nombre).not.toContain(dato);
    }
  });

  it("un ejemplo desconocido excluye los alias aunque se use noviembre", async () => {
    const sinMemoria = comparable(await pedirDemo("nov"));
    for (const ejemplo of ["otro", undefined, "recurrente-9"]) {
      const result = await resultadoDe(demo({ ejemplo, contextoMemoria: nov, memoria: util }));
      expect(comparable(result)).toEqual(sinMemoria);
      expect(avisos(result.trace)).toHaveLength(1);
    }
  });

  it("sin memoria enviada no avisa, y el contexto solo tampoco", async () => {
    for (const extra of [{}, { memoria: null }, { contextoMemoria: nov }]) {
      expect(avisos((await resultadoDe(demo(extra))).trace)).toEqual([]);
    }
  });

  it("los avisos salen en el idioma pedido y la interfaz los traduce", async () => {
    for (const extra of [{ memoria: util }, { contextoMemoria: recurrente, memoria: "x" }]) {
      const [es] = avisos((await resultadoDe(demo(extra))).trace);
      const [en] = avisos((await resultadoDe(demo({ ...extra, idioma: "en" }))).trace);
      expect(en.step).toBe("Alias memory");
      expect(translateStep(es.step, "en")).toBe(en.step);
      expect(translateTraceDetail(es.detail, "en")).toBe(en.detail);
    }
  });

  it("conserva los errores de validación del formulario", async () => {
    const res = await POST(carga("no-valido", texto(cargaA)));
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/RFC/);
  });
});
