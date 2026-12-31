// Comparativa de cuatro modos de conciliación sobre las mismas entradas (ver comparativa.ts).
//
//   npm run eval:comparativa                          mide las reglas y omite los modos con IA, aunque haya claves
//   npm run eval:comparativa:check                    comprueba la matriz completa con un proveedor simulado (CI)
//   npm run eval:comparativa -- --real                consulta al modelo configurado y guarda los resultados
//   npm run eval:comparativa -- --real --reemplazar   lo mismo cuando ya hay resultados guardados
//
// Solo --real carga .env.local, usa la red y escribe src/data/eval-comparativa-v1.json. Necesita MYTRO_PROVIDER=compat,
// MYTRO_FALLBACK_BASE_URL y un modelo (MYTRO_FALLBACK_MODEL) que admita herramientas y salida JSON. Esto último no se
// puede saber sin llamarlo: si no las admite, las corridas quedan como degradadas o con error.

import { existsSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { getProvider } from "../src/lib/ai";
import { perfilConfigurado } from "../src/lib/ai/azure";
import { serviceLabel, type CompatOptions } from "../src/lib/ai/compat";
import { transporteStrands } from "../src/lib/ai/resolutor";
import { planificarCasos, type Caso } from "./casos-comparativa";
import { medirComparativa, MODOS, verificarComparativa, type Comparativa, type Conexion, type MotivoOmision, type Registro } from "./comparativa";
import { medirControlDeterminista } from "./control-determinista";
import { loadEnv } from "./eval-common";
import { proveedorSimulado, USO_SIMULADO } from "./proveedor-simulado";

export const DESTINO = fileURLToPath(new URL("../src/data/eval-comparativa-v1.json", import.meta.url));

export type ModoConsola = "local" | "check" | "real";

export function leerOpciones(args: string[]): { modo: ModoConsola; reemplazar: boolean } {
  const desconocidas = args.filter((a) => !["--check", "--real", "--reemplazar"].includes(a));
  if (desconocidas.length) throw new Error("Opción desconocida; usa --check, --real y --reemplazar");
  const [check, real, reemplazar] = ["--check", "--real", "--reemplazar"].map((a) => args.includes(a));
  if (check && real) throw new Error("--check y --real no se pueden usar juntas");
  if (reemplazar && !real) throw new Error("--reemplazar solo se usa con --real");
  return { modo: real ? "real" : check ? "check" : "local", reemplazar };
}

const EXPLICACION: Record<MotivoOmision, string> = {
  "sin-autorizacion": "no se pidió una corrida real; usa --real",
  "ia-desactivada": "MYTRO_DISABLE_LLM=1 apaga la IA",
  "sin-proveedor": "no hay ningún proveedor configurado",
  "proveedor-incompatible": "el proveedor activo no es la API compatible; usa MYTRO_PROVIDER=compat",
  "destino-no-explicito": "falta el destino en MYTRO_FALLBACK_BASE_URL",
  "destino-invalido": "MYTRO_FALLBACK_BASE_URL no es un destino válido",
};

/** El proveedor activo, sin respaldo, o por qué no sirve para los tres modos. No hace ninguna llamada. */
export function resolverConexion(): Conexion | { omitir: MotivoOmision } {
  // Cada corrida mide un solo modelo.
  process.env.MYTRO_FALLBACK = "0";
  const provider = getProvider();
  if (!provider) return { omitir: process.env.MYTRO_DISABLE_LLM === "1" ? "ia-desactivada" : "sin-proveedor" };
  const t = transporteStrands(provider);
  return t.ok ? { modelo: t.modelo, transporte: t.transporte } : { omitir: t.razon };
}

/** El host de un destino propio puede ser privado: solo se nombra a los servicios conocidos. */
const nombreDestino = (baseURL: string) => (["Groq", "Azure", "Ollama"].includes(serviceLabel(baseURL)) ? serviceLabel(baseURL) : "otra API compatible");

/** Escribe completo o nada. Una colección que no es real no se puede publicar. */
export function guardar(datos: Comparativa, destino: string, reemplazar: boolean) {
  if (datos.origen !== "real" && resolve(destino) === resolve(DESTINO)) throw new Error("Solo se publican corridas reales");
  if (existsSync(destino) && !reemplazar) throw new Error("Ya hay resultados guardados; usa --reemplazar");
  const temporal = `${destino}.${process.pid}.tmp`;
  try {
    writeFileSync(temporal, JSON.stringify(datos, null, 2) + "\n", { flag: "wx" });
    renameSync(temporal, destino);
  } finally {
    rmSync(temporal, { force: true });
  }
}

function imprimir(r: Registro) {
  const c = r.reporte?.conciliacion;
  const tokens = r.tokens ? `${r.tokens.entrada}+${r.tokens.salida} tok` : "tokens desconocidos";
  console.log(`${r.id.padEnd(16)} ${r.modo.padEnd(8)} ${r.estado}${r.motivo ? ` (${r.motivo})` : ""}${c ? ` | TP=${c.tp} FP=${c.fp} FN=${c.fn} | revisión=${r.reporte!.movimientosEnRevision} mov.` : ""}${r.estado === "omitida" ? "" : ` | ${r.duracionMs} ms | ${tokens}`}`);
}

function resumir({ runs }: Comparativa) {
  for (const modo of MODOS) {
    const estados: Record<string, number> = {};
    for (const r of runs) if (r.modo === modo) estados[r.estado] = (estados[r.estado] ?? 0) + 1;
    console.log(`${modo.padEnd(8)} ${Object.entries(estados).map(([e, n]) => `${n} ${e}`).join(", ")}`);
  }
}

/** Matriz completa con los adaptadores y el agente reales sobre un proveedor en memoria. No escribe. */
export async function comprobar(casos: Caso[]): Promise<string[]> {
  const doble = proveedorSimulado();
  const datos = await medirComparativa({ casos, origen: "simulada", conexion: { modelo: "modelo-simulado", transporte: { baseURL: "https://simulado.invalid/v1", fetch: doble.enviar } } });
  const errores = verificarComparativa(datos, casos);
  for (const r of datos.runs) {
    const { total } = r.peticiones!;
    if (!["completa", "sin-consulta"].includes(r.estado)) errores.push(`${r.id} ${r.modo}: ${r.estado} (${r.motivo}) con un proveedor que siempre responde`);
    // El doble sabe cuánto informó: ni tokens perdidos ni contados dos veces.
    if (r.tokens?.entrada !== total * USO_SIMULADO.prompt_tokens || r.tokens?.salida !== total * USO_SIMULADO.completion_tokens) errores.push(`${r.id} ${r.modo}: los tokens no son los que informó el proveedor`);
    if (r.modo !== "llm-solo" && r.reporte!.conciliacion.fp) errores.push(`${r.id} ${r.modo}: el motor afirmó una conciliación falsa`);
  }
  const enviadas = doble.peticiones.length;
  if (enviadas !== datos.runs.reduce((n, r) => n + r.peticiones!.total, 0)) errores.push("hay peticiones sin registrar");
  if (new Set(doble.peticiones.map((p) => `${p.cuerpo.model} ${p.url}`)).size !== 1) errores.push("los modos no usaron el mismo modelo y destino");
  resumir(datos);

  const control = await medirControlDeterminista(casos);
  const suma = (campo: "tp" | "fp" | "fn") => control.reduce((n, r) => n + r.reporte.conciliacion[campo], 0);
  if (control.some((r, i) => r.huella !== casos[i].huella) || suma("fp")) errores.push("el control determinista no corresponde a los casos o afirmó una conciliación falsa");
  console.log(`Control determinista, sin modelo y fuera de la comparación: TP=${suma("tp")} FP=${suma("fp")} FN=${suma("fn")}`);
  console.log(`${enviadas} peticiones simuladas en memoria; sus resultados no miden a ningún modelo`);
  return errores;
}

export interface Dependencias {
  destino?: string;
  cargarEntorno?: () => void;
  casos?: () => Caso[];
  /** Sustituye a la red. La colección queda marcada como simulada. */
  fetch?: CompatOptions["fetch"];
}

/** Devuelve el código de salida. */
export async function ejecutar(args: string[], { destino = DESTINO, cargarEntorno = loadEnv, casos = planificarCasos, fetch }: Dependencias = {}): Promise<number> {
  const { modo, reemplazar } = leerOpciones(args);
  if (modo === "check") {
    const plan = casos();
    const errores = await comprobar(plan);
    for (const e of errores) console.error(e);
    console.log(errores.length ? `FALLA: ${errores.length} problema(s) en la comparativa` : `OK: ${plan.length} casos y ${plan.length * MODOS.length} registros íntegros, sin red ni escritura`);
    return errores.length ? 1 : 0;
  }

  let conexion: Conexion | { omitir: MotivoOmision } = { omitir: "sin-autorizacion" };
  if (modo === "real") {
    if (fetch && resolve(destino) === resolve(DESTINO)) throw new Error("Una corrida simulada no se puede publicar");
    // Antes de cargar claves y de gastar cuota.
    if (existsSync(destino) && !reemplazar) throw new Error("Ya hay resultados guardados; usa --reemplazar para medir de nuevo");
    cargarEntorno();
    conexion = resolverConexion();
    if (!("omitir" in conexion) && fetch) conexion.transporte.fetch = fetch;
    if (!perfilConfigurado().reconocido) console.log("Aviso: MYTRO_FALLBACK_PERFIL tiene un valor desconocido y no se aplica");
  }
  const omitida = "omitir" in conexion ? conexion.omitir : null;
  const plan = casos();
  const datos = await medirComparativa({
    casos: plan,
    conexion,
    origen: omitida ? "local" : fetch ? "simulada" : "real",
    destino: "omitir" in conexion ? null : nombreDestino(conexion.transporte.baseURL),
    alRegistrar: imprimir,
  });
  console.log("");
  resumir(datos);
  const errores = verificarComparativa(datos, plan);
  for (const e of errores) console.error(e);
  if (omitida) {
    console.log(`Modos con IA omitidos: ${EXPLICACION[omitida]}. No se escribió ningún archivo.`);
    return errores.length || modo === "real" ? 1 : 0;
  }
  // Una colección inconsistente no se publica, pero tampoco se pierde lo que ya se pagó.
  const salida = errores.length ? destino.replace(/(\.json)?$/, ".rechazada.json") : destino;
  guardar(datos, salida, reemplazar || errores.length > 0);
  console.log(`Guardado en ${salida}`);
  return errores.length ? 1 : 0;
}

// Solo al ejecutarlo directamente: importarlo no mide, no carga claves ni escribe nada.
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  ejecutar(process.argv.slice(2))
    .then((codigo) => { process.exitCode = codigo; })
    .catch((e) => {
      console.error((e as Error).message);
      process.exitCode = 1;
    });
}
