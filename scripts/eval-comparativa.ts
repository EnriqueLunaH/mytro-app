// Comparativa de cuatro modos de conciliación sobre las mismas entradas (ver comparativa.ts).
//
//   npm run eval:comparativa                          mide las reglas y omite los modos con IA, aunque haya claves
//   npm run eval:comparativa:check                    comprueba la matriz completa con un proveedor simulado (CI)
//   npm run eval:comparativa -- --diagnostico         revisa la configuración local, sin red ni escritura
//   npm run eval:comparativa -- --real                consulta al modelo configurado y guarda los resultados
//   npm run eval:comparativa -- --real --reemplazar   lo mismo cuando ya hay resultados guardados
//
// Solo --diagnostico y --real cargan .env.local. Solo --real usa la red y escribe src/data/eval-comparativa-v1.json. Necesita MYTRO_PROVIDER=compat,
// MYTRO_FALLBACK_BASE_URL y un modelo (MYTRO_FALLBACK_MODEL) que admita herramientas y salida JSON. Esto último no se
// puede saber sin llamarlo: si no las admite, las corridas quedan como degradadas o con error.

import { existsSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { getProvider } from "../src/lib/ai";
import { esAzure, normalizarEndpointAzure, perfilConfigurado } from "../src/lib/ai/azure";
import { serviceLabel, type CompatOptions } from "../src/lib/ai/compat";
import { transporteStrands } from "../src/lib/ai/resolutor";
import { planificarCasos, type Caso } from "./casos-comparativa";
import { limitesDeSalida, medirComparativa, MODOS, MODOS_IA, verificarComparativa, type Comparativa, type Conexion, type MotivoOmision, type Registro } from "./comparativa";
import { medirControlDeterminista } from "./control-determinista";
import { loadEnv } from "./eval-common";
import { proveedorSimulado, USO_SIMULADO } from "./proveedor-simulado";

export const DESTINO = fileURLToPath(new URL("../src/data/eval-comparativa-v1.json", import.meta.url));

export type ModoConsola = "local" | "check" | "diagnostico" | "real";

export function leerOpciones(args: string[]): { modo: ModoConsola; reemplazar: boolean } {
  const desconocidas = args.filter((a) => !["--check", "--diagnostico", "--real", "--reemplazar"].includes(a));
  if (desconocidas.length) throw new Error("Opción desconocida; usa --check, --diagnostico, --real y --reemplazar");
  const modos = (["check", "diagnostico", "real"] as const).filter((m) => args.includes(`--${m}`));
  if (modos.length > 1) throw new Error(`${modos.map((m) => `--${m}`).join(" y ")} no se pueden usar juntas`);
  const reemplazar = args.includes("--reemplazar");
  if (reemplazar && modos[0] !== "real") throw new Error("--reemplazar solo se usa con --real");
  return { modo: modos[0] ?? "local", reemplazar };
}

/** Lo que impide medir con la configuración. Los primeros son también motivos de omisión de la colección. */
export type Problema = Exclude<MotivoOmision, "sin-autorizacion"> | "modelo-ausente" | "credencial-ausente" | "ruta-incompatible" | "perfil-desconocido";

const EXPLICACION: Record<Problema, string> = {
  "ia-desactivada": "MYTRO_DISABLE_LLM=1 apaga la IA",
  "sin-proveedor": "no hay ningún proveedor configurado",
  "proveedor-incompatible": "el proveedor activo no es la API compatible; usa MYTRO_PROVIDER=compat",
  "destino-no-explicito": "falta el destino en MYTRO_FALLBACK_BASE_URL",
  "destino-invalido": "MYTRO_FALLBACK_BASE_URL no es un destino válido",
  "modelo-ausente": "falta el modelo en MYTRO_FALLBACK_MODEL; la comparativa no usa uno predeterminado",
  "credencial-ausente": "falta la clave en MYTRO_FALLBACK_API_KEY; Azure y Groq la necesitan",
  "ruta-incompatible": "en Azure, MYTRO_FALLBACK_BASE_URL debe terminar en /openai/v1",
  "perfil-desconocido": "MYTRO_FALLBACK_PERFIL tiene un valor desconocido",
};

/** El host de un destino propio puede ser privado: solo se nombra a los servicios conocidos. */
const nombreDestino = (baseURL: string) => (["Groq", "Azure", "Ollama"].includes(serviceLabel(baseURL)) ? serviceLabel(baseURL) : "otra API compatible");

export interface Validacion {
  /** Vacío si se puede medir. */
  problemas: Problema[];
  /** Con qué medir los tres modos. `null` si hay algún problema. */
  conexion: Conexion | null;
  proveedor: string | null;
  /** Lo que se sabe del destino, aunque haya problemas. Sin clave ni URL. `null` si no hay un destino utilizable. */
  destino: { modelo: string | null; servicio: string; perfil?: string; credencial: boolean; rutaValida: boolean; maxTokens?: number } | null;
}

/** Las únicas reglas de configuración: --diagnostico las muestra y --real no mide si alguna falla. No hace ninguna llamada. */
export function validarConfiguracion(): Validacion {
  // Cada corrida mide un solo modelo.
  process.env.MYTRO_FALLBACK = "0";
  const provider = getProvider();
  const proveedor = provider?.name ?? null;
  const sinDestino = (problema: Problema): Validacion => ({ problemas: [problema], conexion: null, proveedor, destino: null });
  if (!provider) return sinDestino(process.env.MYTRO_DISABLE_LLM === "1" ? "ia-desactivada" : "sin-proveedor");
  const t = transporteStrands(provider);
  if (!t.ok) return sinDestino(t.razon);

  const { baseURL, apiKey, maxOutputTokens } = t.transporte;
  const servicio = nombreDestino(baseURL);
  const { perfil, reconocido } = perfilConfigurado();
  // Sin MYTRO_FALLBACK_MODEL, la aplicación pone uno predeterminado: aquí mediría otro modelo sin avisar.
  const modelo = process.env.MYTRO_FALLBACK_MODEL?.trim() ? t.modelo : null;
  const credencial = !!apiKey?.trim();
  const rutaValida = !esAzure(baseURL) || normalizarEndpointAzure(baseURL) === baseURL.replace(/\/+$/, "").toLowerCase();
  const problemas: Problema[] = [];
  if (!modelo) problemas.push("modelo-ausente");
  // Ollama y otros servicios propios pueden no pedir clave.
  if (!credencial && (servicio === "Azure" || servicio === "Groq")) problemas.push("credencial-ausente");
  if (!rutaValida) problemas.push("ruta-incompatible");
  if (!reconocido) problemas.push("perfil-desconocido");
  return {
    problemas,
    conexion: problemas.length ? null : { modelo: t.modelo, transporte: t.transporte },
    proveedor,
    destino: { modelo, servicio, perfil, credencial, rutaValida, maxTokens: maxOutputTokens },
  };
}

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

/** Tapa claves y destinos en un texto, por si alguno quedó en la variable equivocada (p. ej. la clave como modelo). */
function ocultar(texto: string): string {
  const privados = Object.entries(process.env).flatMap(([k, v]) => {
    if (!v || !/(_KEY|_TOKEN|_SECRET|_ENDPOINT|_URL)$/.test(k)) return [];
    return URL.canParse(v) ? [v, new URL(v).hostname] : [v];
  });
  return privados.filter((v) => v.length > 3).sort((a, b) => b.length - a.length).reduce((t, v) => t.replaceAll(v, "[oculto]"), texto);
}

const explicar = (p: Problema) => `PROBLEMA: ${EXPLICACION[p]}`;

/** Describe la configuración ya cargada. No abre conexiones: crear un proveedor no llama a nadie. */
export function diagnosticar(casos: Caso[], destino: string): { listo: boolean; lineas: string[] } {
  const respaldo = process.env.MYTRO_FALLBACK === "0" ? "apagado" : "la configuración lo permite, pero la medición lo apaga";
  const { problemas, proveedor, destino: d } = validarConfiguracion();
  const lineas = [`Proveedor: ${proveedor ?? "ninguno"}`];
  if (d)
    lineas.push(
      `Modelo: ${d.modelo ?? "sin indicar"}`,
      `Servicio: ${d.servicio}${d.perfil ? `, perfil ${d.perfil}` : ""}`,
      `Credencial: ${d.credencial ? "presente" : "ausente"}`,
      `Destino: ${d.rutaValida ? "estructura válida" : "ruta no compatible"}`,
    );
  // Si alguna no se pudiera resolver, cargar el entorno habría fallado antes.
  lineas.push("Referencias entre variables: sin problemas", `Respaldo: ${respaldo}`, "Tokens de salida por llamada (solicitado / tope del adaptador / enviado):");
  const limites = limitesDeSalida(d?.maxTokens);
  for (const m of MODOS_IA) lineas.push(`  ${m.padEnd(8)} ${limites[m].solicitado} / ${limites[m].adaptador} / ${limites[m].efectivo}`);
  lineas.push(`Plan: ${casos.length} casos y ${casos.length * MODOS.length} ejecuciones, ${casos.length * MODOS_IA.length} de ellas en modos con IA`);
  if (existsSync(destino)) lineas.push("Ya hay una medición guardada: --real pedirá --reemplazar");
  lineas.push(
    ...problemas.map(explicar),
    problemas.length ? "La configuración no está lista para --real." : "La configuración local es coherente.",
    "Esto no demuestra que el modelo esté disponible, que haya cuota ni que admita herramientas y salida JSON: solo se sabe al llamarlo.",
  );
  return { listo: !problemas.length, lineas: lineas.map(ocultar) };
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

  if (modo === "diagnostico") {
    cargarEntorno();
    const { listo, lineas } = diagnosticar(casos(), destino);
    for (const l of lineas) console.log(l);
    return listo ? 0 : 1;
  }

  let conexion: Conexion | null = null;
  if (modo === "real") {
    if (fetch && resolve(destino) === resolve(DESTINO)) throw new Error("Una corrida simulada no se puede publicar");
    // Antes de cargar claves y de gastar cuota.
    if (existsSync(destino) && !reemplazar) throw new Error("Ya hay resultados guardados; usa --reemplazar para medir de nuevo");
    cargarEntorno();
    const validacion = validarConfiguracion();
    if (!validacion.conexion) {
      for (const p of validacion.problemas) console.log(explicar(p));
      console.log("No se midió nada ni se escribió ningún archivo. Revisa la configuración con --diagnostico.");
      return 1;
    }
    conexion = validacion.conexion;
    if (fetch) conexion.transporte.fetch = fetch;
  }
  const plan = casos();
  const datos = await medirComparativa({
    casos: plan,
    conexion: conexion ?? { omitir: "sin-autorizacion" },
    origen: !conexion ? "local" : fetch ? "simulada" : "real",
    destino: conexion && nombreDestino(conexion.transporte.baseURL),
    alRegistrar: imprimir,
  });
  console.log("");
  resumir(datos);
  const errores = verificarComparativa(datos, plan);
  for (const e of errores) console.error(e);
  if (!conexion) {
    console.log("Modos con IA omitidos: no se pidió una corrida real; usa --real. No se escribió ningún archivo.");
    return errores.length ? 1 : 0;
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
