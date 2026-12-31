// Carga .env.local y .env para los scripts con el mismo mecanismo que Next.js (@next/env), así que ${VARIABLE} vale lo
// mismo aquí que en la aplicación. Las variables que ya trae el proceso no cambian.
//
// Next.js deja en blanco una referencia que no existe y descarta el archivo entero si hay un ciclo. Aquí ambas cosas son
// un error, que se detecta antes de cargar nada. Los mensajes nombran variables y archivos, nunca valores.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseEnv } from "node:util";
import { processEnv } from "@next/env";

const ARCHIVOS = [".env.local", ".env"];

export class ErrorEntorno extends Error {}

interface Referencia {
  nombre: string;
  /** Escrita como ${NOMBRE}. Lo demás puede ser parte de una clave que contiene un "$". */
  explicita: boolean;
  conDefecto: boolean;
}

/** Las referencias que expande @next/env: busca desde el último "$" sin escapar y se detiene en uno que no lo sea. */
function referencias(valor: string): Referencia[] {
  const halladas: Referencia[] = [];
  for (let resto = valor; ; ) {
    const inicio = [...resto.matchAll(/(?<!\\)\$/g)].at(-1)?.index;
    if (inicio === undefined) return halladas;
    const m = /(?<!\\)\$(\{?)(\w+)(?::-([^}\\]*))?(\}?)/.exec(resto.slice(inicio));
    if (!m) return halladas;
    halladas.push({ nombre: m[2], explicita: !!m[1] && !!m[4] && /^[A-Z][A-Z0-9]*_[A-Z0-9_]*$/.test(m[2]), conDefecto: !!m[3] });
    resto = resto.slice(0, inicio);
  }
}

/** Problemas de las variables de un archivo que se van a usar: las que ya define el proceso se ignoran. */
function revisar(archivo: string, propias: Record<string, string | undefined>, previas: Record<string, string | undefined>): string[] {
  const valorDe = (nombre: string) => previas[nombre] ?? propias[nombre];
  const problemas: string[] = [];
  for (const variable of Object.keys(propias)) {
    if (previas[variable] !== undefined) continue;
    const ausentes = new Set<string>();
    let ciclo = false;
    const visitar = (nombre: string, camino: string[]) => {
      if (camino.includes(nombre)) {
        ciclo = true;
        return;
      }
      for (const r of referencias(valorDe(nombre) ?? "")) {
        if (valorDe(r.nombre) !== undefined) visitar(r.nombre, [...camino, nombre]);
        else if (!r.conDefecto) ausentes.add(r.explicita ? `\${${r.nombre}}` : "");
      }
    };
    visitar(variable, []);
    if (ciclo) problemas.push(`${archivo}: ${variable} tiene una referencia circular`);
    for (const nombre of ausentes)
      problemas.push(`${archivo}: ${variable} ${nombre ? `usa ${nombre}, que no está definida` : "usa una referencia que no está definida"}; si el "$" es parte del valor, escríbelo como \\$`);
  }
  return problemas;
}

/** Lanza `ErrorEntorno`, sin haber cargado nada, si alguna referencia no se puede resolver. */
export function loadEnv(dir: string = process.cwd()) {
  const archivos = ARCHIVOS.filter((f) => existsSync(join(dir, f))).map((path) => ({ path, contents: readFileSync(join(dir, path), "utf8").replace(/^\uFEFF/, ""), env: {} }));
  if (!archivos.length) return;

  const inicial = { ...process.env };
  const problemas: string[] = [];
  let previas: Record<string, string | undefined> = inicial;
  for (const { path, contents } of archivos) {
    const propias = parseEnv(contents);
    problemas.push(...revisar(path, propias, previas));
    // Next.js lee los archivos en orden: el primero no puede usar lo que define el segundo.
    previas = { ...propias, ...previas };
  }
  if (problemas.length) throw new ErrorEntorno(`Configuración no válida:\n${problemas.map((p) => `  ${p}`).join("\n")}`);

  let fallo = false;
  processEnv(archivos, dir, { info: () => {}, error: () => { fallo = true; } }, true);
  // @next/env también expande los "$" de las variables del proceso y deja una marca para sus propias cargas.
  for (const [k, v] of Object.entries(inicial)) if (process.env[k] !== v) process.env[k] = v;
  if (!("__NEXT_PROCESSED_ENV" in inicial)) delete process.env.__NEXT_PROCESSED_ENV;
  if (fallo) throw new ErrorEntorno(`Configuración no válida: no se pudo interpretar ${archivos.map((a) => a.path).join(" o ")}`);
}
