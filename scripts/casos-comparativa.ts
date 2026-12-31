// Casos de la comparativa. Generarlos no carga claves, no inicia proveedores ni usa la red.
//
// Cada caso separa `entrada`, lo único que recibe un sistema evaluado, de `oraculo`, que solo recibe el evaluador. Los
// archivos se renombran por posición: sus nombres originales llevan claves del generador.

import { createHash } from "node:crypto";
import { construirPares, type Variante } from "../src/lib/abstenciones";
import type { EtiquetasEvidencia } from "../src/lib/evaluate";
import type { MemoriaAlias } from "../src/lib/memoria";
import { buildSampleDataset, type SampleDataset } from "../src/lib/sample";
import { buildStressDataset } from "../src/lib/stress";

export interface Entrada {
  readonly cfdiFiles: readonly { readonly name: string; readonly content: string }[];
  readonly csv: string;
  readonly rfc: string;
}

export interface DescripcionCaso {
  id: string;
  grupo: "ejemplo" | "dificil" | "abstencion";
  seed: number | null;
  escala: number | null;
  variante: Variante | null;
}

export interface Caso extends DescripcionCaso {
  /** SHA-256 de los XML, el CSV y el RFC, en el orden en que los recibe el sistema. */
  huella: string;
  entrada: Entrada;
  oraculo: { ds: SampleDataset; etiquetas?: EtiquetasEvidencia };
}

export const sha256 = (valor: unknown) => createHash("sha256").update(JSON.stringify(valor)).digest("hex");
export const huellaDe = ({ cfdiFiles, csv, rfc }: Entrada) => sha256({ rfc, csv, xml: cfdiFiles.map((f) => f.content) });

/** Sin alias y propia de cada ejecución: nada de lo aprendido pasa a otra. */
export const memoriaNueva = (): MemoriaAlias => ({ version: 1, alias: [] });

export function crearCaso(descripcion: DescripcionCaso, ds: SampleDataset, etiquetas?: EtiquetasEvidencia): Caso {
  const entrada: Entrada = Object.freeze({
    cfdiFiles: Object.freeze(ds.cfdiFiles.map(({ content }, i) => Object.freeze({ name: `cfdi-${String(i + 1).padStart(3, "0")}.xml`, content }))),
    csv: ds.bankCsv.content,
    rfc: ds.rfc,
  });
  return { ...descripcion, huella: huellaDe(entrada), entrada, oraculo: { ds, ...(etiquetas ? { etiquetas } : {}) } };
}

export const SEMILLAS = [1, 2, 3];
export const ESCALAS = [1, 2, 5];

/** El ejemplo, nueve meses difíciles y los seis escenarios de abstención, siempre en el mismo orden. */
export function planificarCasos(): Caso[] {
  return [
    crearCaso({ id: "ejemplo", grupo: "ejemplo", seed: null, escala: null, variante: null }, buildSampleDataset()),
    ...ESCALAS.flatMap((escala) =>
      SEMILLAS.map((seed) => crearCaso({ id: `dificil-s${seed}-x${escala}`, grupo: "dificil", seed, escala, variante: null }, buildStressDataset({ seed, escala }))),
    ),
    ...construirPares(SEMILLAS).map(({ id, seed, variante, ds, etiquetas }) => crearCaso({ id, grupo: "abstencion", seed, escala: null, variante }, ds, etiquetas)),
  ];
}
