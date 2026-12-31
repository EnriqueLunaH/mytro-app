// Genera docs/informe-comparativo.md a partir de las mediciones guardadas.
//
//   npm run eval:informe         valida las entradas y escribe el informe
//   npm run eval:informe:check   falla si el informe guardado no es el que dan sus entradas; no escribe (CI)
//
// Entradas: src/data/eval-comparativa-v1.json (opcional: solo existe si alguien hizo una corrida real) y
// src/data/eval-memoria-v2.json. No usa la red, no carga claves y no lanza corridas reales. Con una entrada inválida
// termina con error y deja intacto el informe anterior.

import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { planificarCasos, type Caso } from "./casos-comparativa";
import { medirComparativa } from "./comparativa";
import { medirControlDeterminista } from "./control-determinista";
import { redactar, type Entradas } from "./informe-markdown";
import { construirComparativa, medirMemoria } from "./memoria-comparada";
import { leerComparativa, leerJson, primeraDiferencia, type Lectura } from "./validar-comparativa";

const ruta = (relativa: string) => fileURLToPath(new URL(`../${relativa}`, import.meta.url));
export const RUTAS = { comparativa: ruta("src/data/eval-comparativa-v1.json"), memoria: ruta("src/data/eval-memoria-v2.json"), informe: ruta("docs/informe-comparativo.md") };
export type Rutas = typeof RUTAS;

export const SEMILLAS_MEMORIA = [1, 2, 3];
export const MESES_MEMORIA = 3;

/** Campos que el evaluador 2 añadió a cada informe. Los estudios anteriores no los traen y sus conteos no cambiaron. */
const DEL_EVALUADOR_2 = ["versionEvaluador", "movimientosEnRevision", "contable", "decisiones"];

/** El estudio guardado debe ser, salvo por su fecha y esos campos, el que mide el código vigente. */
export async function leerMemoria(dato: unknown): Promise<Lectura<Entradas["memoria"]>> {
  const { fecha } = (typeof dato === "object" && dato ? dato : {}) as { fecha?: unknown };
  if (typeof fecha !== "string" || !/^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(fecha) || Number.isNaN(Date.parse(fecha))) return { ok: false, errores: ["falta la fecha de la medición o no es válida"] };
  const opciones = { semillas: SEMILLAS_MEMORIA, meses: MESES_MEMORIA, fecha };
  const runs = await medirMemoria(opciones);
  const guardados = (dato as { runs?: unknown }).runs;
  // Se omiten solo si no los trae ningún informe: una versión a medias es una alteración.
  const historico = !DEL_EVALUADOR_2.some((campo) => JSON.stringify(guardados ?? null).includes(`"${campo}":`));
  const vigente = JSON.parse(JSON.stringify(construirComparativa(runs, opciones), (k, v) => (historico && DEL_EVALUADOR_2.includes(k) ? undefined : v)));
  const diferencia = primeraDiferencia(dato, vigente);
  if (diferencia) return { ok: false, errores: [`${diferencia} no coincide con lo que mide el código vigente; revisa el cambio o vuelve a medir con npm run eval:memoria -- --comparar`] };
  return { ok: true, datos: { ...opciones, runs } };
}

/** Lee y valida todo. `comparativa` ausente es normal: nadie ha hecho una corrida real. */
export async function reunirEntradas(rutas: Pick<Rutas, "comparativa" | "memoria">, casos: Caso[] = planificarCasos()): Promise<Lectura<Entradas>> {
  const conRuta = (nombre: string, errores: string[]): Lectura<never> => ({ ok: false, errores: errores.map((e) => `${nombre}: ${e}`) });
  if (!existsSync(rutas.memoria)) return conRuta("eval-memoria-v2.json", ["no existe; créalo con npm run eval:memoria -- --comparar"]);
  const guardada = leerJson(readFileSync(rutas.memoria, "utf8"));
  const memoria = guardada.ok ? await leerMemoria(guardada.datos) : guardada;
  if (!memoria.ok) return conRuta("eval-memoria-v2.json", memoria.errores);

  const local = await medirComparativa({ casos, origen: "local", conexion: { omitir: "sin-autorizacion" } });
  const control = await medirControlDeterminista(casos);
  if (control.length !== casos.length || control.some((r, i) => r.huella !== casos[i].huella || r.caso !== casos[i].id)) return { ok: false, errores: ["el control determinista no corresponde a los casos planeados"] };
  const comunes = { casos, control, memoria: memoria.datos };
  if (!existsSync(rutas.comparativa)) return { ok: true, datos: { ...comunes, registros: local.runs, medicion: null } };

  const texto = leerJson(readFileSync(rutas.comparativa, "utf8"));
  const real = texto.ok ? leerComparativa(texto.datos, casos, local.runs.filter((r) => r.modo === "reglas")) : texto;
  if (!real.ok) return conRuta("eval-comparativa-v1.json", real.errores);
  const { runs, fecha, configuracion } = real.datos;
  return { ok: true, datos: { ...comunes, registros: runs, medicion: { fecha, configuracion } } };
}

/** Escribe completo o nada. */
function escribir(destino: string, texto: string) {
  mkdirSync(dirname(destino), { recursive: true });
  const temporal = `${destino}.${process.pid}.tmp`;
  try {
    writeFileSync(temporal, texto, { flag: "wx" });
    renameSync(temporal, destino);
  } finally {
    rmSync(temporal, { force: true });
  }
}

/** Git puede cambiar los saltos de línea al descargar en Windows; eso no es una edición. */
const saltos = (texto: string) => texto.replace(/\r\n/g, "\n");

/** Devuelve el código de salida. */
export async function ejecutar(args: string[], rutas: Rutas = RUTAS): Promise<number> {
  if (args.some((a) => a !== "--check") || args.length > 1) throw new Error("Opción desconocida; el informe solo admite --check");
  const entradas = await reunirEntradas(rutas);
  if (!entradas.ok) {
    for (const e of entradas.errores) console.error(e);
    console.error("FALLA: entradas no válidas; el informe no se modificó");
    return 1;
  }
  const texto = redactar(entradas.datos);
  if (!args.length) {
    escribir(rutas.informe, texto);
    console.log(`Informe guardado en ${rutas.informe}`);
    return 0;
  }
  if (!existsSync(rutas.informe)) {
    console.error("FALLA: no existe el informe; genéralo con npm run eval:informe");
    return 1;
  }
  const [guardado, esperado] = [saltos(readFileSync(rutas.informe, "utf8")).split("\n"), texto.split("\n")];
  const linea = Array.from({ length: Math.max(guardado.length, esperado.length) }, (_, i) => i).find((i) => guardado[i] !== esperado[i]);
  if (linea !== undefined) {
    console.error(`FALLA: el informe guardado no corresponde a sus entradas desde la línea ${linea + 1}; regenéralo con npm run eval:informe`);
    return 1;
  }
  console.log("OK: el informe corresponde a sus entradas, sin red ni escritura");
  return 0;
}

// Solo al ejecutarlo directamente: importarlo no mide ni escribe nada.
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  ejecutar(process.argv.slice(2))
    .then((codigo) => { process.exitCode = codigo; })
    .catch((e) => {
      console.error((e as Error).message);
      process.exitCode = 1;
    });
}
