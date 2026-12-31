// Compara tres comportamientos ante los alias que tienen evidencia en contra (src/lib/aprendizaje.ts):
//
//   npm run eval:mitigacion          mide y guarda src/data/eval-mitigacion-memoria.json
//   npm run eval:mitigacion:check    mide y compara con los límites; no escribe nada
//
// Las políticas simulan a una persona que siempre responde igual. No estiman qué haría una persona real ni qué
// proporción de errores se evitaría: miden qué ocurre en cada extremo. La referencia histórica completa sigue en
// eval-robustez-memoria.ts.

import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { anticiparAprendizaje } from "../src/lib/aprendizaje";
import { MEMORIA_VACIA } from "../src/lib/memoria";
import { runPipeline } from "../src/lib/pipeline";
import { buildRecurringMonths } from "../src/lib/recurrente";
import { validarRevision, type DecisionHumana } from "../src/lib/revision";
import type { SampleDataset } from "../src/lib/sample";
import { buildStressDataset } from "../src/lib/stress";
import type { BankTxn, PaymentEvent, ReconciliationResult } from "../src/lib/types";
import { medirConPolitica, type AdvertenciaMedida, type EscenarioId, type Politica, type RunRobustez } from "./eval-robustez-memoria";
import { exigir, json, validarSemillas } from "./memoria-comparada";

const DESTINO = fileURLToPath(new URL("../src/data/eval-mitigacion-memoria.json", import.meta.url));
const MESES = 3;

export const POLITICAS = {
  historica: "Referencia: no hay advertencias y se aprende todo lo que se confirma, como antes de la 010-B.",
  conservadora: "Simulación: la persona confirma siempre, pero nunca autoriza a recordar un alias advertido.",
  autoriza: "Simulación: la persona confirma siempre y autoriza todos los alias advertidos.",
} satisfies Record<Politica, string>;
const IDS_POLITICA = Object.keys(POLITICAS) as Politica[];

const ESCENARIOS = ["sin-memoria", "correctas", "una-incorrecta-laura", "una-incorrecta-halcon", "intercambiadas"] satisfies EscenarioId[];
type Escenario = (typeof ESCENARIOS)[number];

/** Los datasets originales no cambian: cada variante sustituye, en una copia, la descripción del pago doble del primer mes. */
export const VARIANTES = {
  original: { descripcion: "Meses recurrentes sin cambios: el pago doble lo hace el mismo pagador que la iguala de Laura.", pagador: null },
  "tesoreria-compartida": {
    descripcion: "El pago doble de Consultoría Maya lo hace la tesorería de Halcón, que además paga por Grupo Altiplano.",
    pagador: "ABONO TRANSF TESORERIA CORPORATIVA HALCON",
  },
  "sin-evidencia": { descripcion: "El pago doble lo hace una persona que no aparece en ningún otro movimiento.", pagador: "SPEI RECIBIDO MARCELA ORTIZ VEGA PAGO FACTURAS" },
} satisfies Record<string, { descripcion: string; pagador: string | null }>;
export type Variante = keyof typeof VARIANTES;
const IDS_VARIANTE = Object.keys(VARIANTES) as Variante[];

const PAGO_DOBLE = "SPEI RECIBIDO LAURA GOMEZ DIAZ PAGO FACTURAS";

export function generarVariante(variante: Variante, seed: number): SampleDataset[] {
  const { pagador } = VARIANTES[variante];
  const [primero, ...resto] = buildRecurringMonths({ seed, meses: MESES });
  if (pagador === null) return [primero, ...resto];
  const partes = primero.bankCsv.content.split(PAGO_DOBLE);
  exigir(partes.length === 2, `la variante ${variante} esperaba un solo pago doble en la semilla ${seed}`);
  return [{ ...primero, bankCsv: { ...primero.bankCsv, content: partes.join(pagador) } }, ...resto];
}

export interface MedicionMitigacion {
  variante: Variante;
  politica: Politica;
  escenario: Escenario;
  seed: number;
  advertencias: { total: number; directas: number; competidoras: number; sobreCorrectas: number; sobreIncorrectas: number };
  /** Cada advertencia pide una respuesta más. */
  decisionesAdicionales: number;
  /** Advertencias cuyo alias no quedó en la memoria. */
  aprendizajesEvitados: number;
  /** Conciliaciones automáticas falsas que el mes sin memoria no tiene, en los tres meses. */
  erroresPropagados: number;
  /** Conciliaciones automáticas correctas: las de la segunda pasada y las de los meses 2 y 3. */
  aciertos: { segundaPasada: number; posteriores: number };
  conciliacionesHumanas: number;
  /** Conciliaciones falsas que decidió la persona: ninguna política las cambia. */
  erroresHumanos: number;
}

interface Medido {
  mediciones: MedicionMitigacion[];
  /** Ejecuciones completas por variante y política, para comprobar que autorizar equivale a la referencia. */
  runs: Map<string, RunRobustez[]>;
}

export async function medirMitigacion({ semillas = [1, 2, 3] }: { semillas?: number[] } = {}): Promise<Medido> {
  const mediciones: MedicionMitigacion[] = [];
  const todas = new Map<string, RunRobustez[]>();
  for (const variante of IDS_VARIANTE)
    for (const politica of IDS_POLITICA) {
      const { runs, advertencias, humanas } = await medirConPolitica({ semillas, escenarios: ESCENARIOS, politica, generar: (seed) => generarVariante(variante, seed) });
      todas.set(`${variante}/${politica}`, runs);
      for (const seed of semillas) for (const escenario of ESCENARIOS) {
        const propias = runs.filter((r) => r.seed === seed && r.escenario === escenario);
        const avisos = advertencias.filter((a) => a.seed === seed && a.escenario === escenario);
        const cuantos = (condicion: (a: AdvertenciaMedida) => boolean) => avisos.filter(condicion).length;
        const [primero, ...posteriores] = propias;
        mediciones.push({
          variante, politica, escenario, seed,
          advertencias: {
            total: avisos.length,
            directas: cuantos((a) => a.evidencia === "contradiccion-directa"),
            competidoras: cuantos((a) => a.evidencia === "asignacion-competidora"),
            sobreCorrectas: cuantos((a) => a.asociacionCorrecta),
            sobreIncorrectas: cuantos((a) => !a.asociacionCorrecta),
          },
          decisionesAdicionales: avisos.length,
          aprendizajesEvitados: cuantos((a) => !a.aprendido),
          erroresPropagados: propias.reduce((n, r) => n + r.derivados.length, 0),
          aciertos: {
            segundaPasada: primero.segundaPasada.conciliaciones - primero.segundaPasada.falsas,
            posteriores: posteriores.reduce((n, r) => n + r.aciertos, 0),
          },
          conciliacionesHumanas: humanas.find((h) => h.seed === seed && h.escenario === escenario)!.conciliadas,
          erroresHumanos: primero.erroresHumanos.asignaciones,
        });
      }
    }
  return { mediciones, runs: todas };
}

/** Por semilla. `errores` y `aciertos` posteriores: [histórica y con autorización, conservadora]. */
interface Limite {
  errores: [number, number];
  aciertos: [number, number];
  sobreCorrectas: number;
}
const limite = (errores: [number, number], aciertos: [number, number], sobreCorrectas = 0): Limite => ({ errores, aciertos, sobreCorrectas });
const SIN_MEMORIA = limite([0, 0], [12, 12]);

/**
 * Medidos con las semillas 1, 2 y 3. Los errores de la política conservadora que no son cero son residuales
 * conocidos: ahí no hay ningún movimiento independiente que contradiga la respuesta equivocada.
 */
export const LIMITES: Record<Variante, Record<Escenario, Limite>> = {
  original: {
    "sin-memoria": SIN_MEMORIA,
    correctas: limite([0, 0], [18, 18]),
    "una-incorrecta-laura": limite([2, 0], [12, 12]),
    "una-incorrecta-halcon": limite([2, 0], [12, 12]),
    intercambiadas: limite([4, 0], [12, 12]),
  },
  // Aquí la respuesta correcta es la advertida: no recordarla cuesta seis aciertos por semilla.
  "tesoreria-compartida": {
    "sin-memoria": SIN_MEMORIA,
    correctas: limite([0, 0], [18, 12], 2),
    "una-incorrecta-laura": limite([2, 2], [12, 12]),
    "una-incorrecta-halcon": limite([2, 2], [12, 12]),
    intercambiadas: limite([4, 4], [12, 12]),
  },
  "sin-evidencia": {
    "sin-memoria": SIN_MEMORIA,
    correctas: limite([0, 0], [18, 18]),
    "una-incorrecta-laura": limite([2, 2], [12, 12]),
    "una-incorrecta-halcon": limite([2, 2], [12, 12]),
    intercambiadas: limite([4, 4], [12, 12]),
  },
};

/** `regresiones` hace fallar la comprobación. Propagar menos errores que el límite se informa en `mejoras`. */
export function verificarMitigacion({ mediciones, runs }: Medido, { semillas }: { semillas: number[] }): { regresiones: string[]; mejoras: string[] } {
  const regresiones: string[] = [];
  const mejoras: string[] = [];
  const clave = (m: Pick<MedicionMitigacion, "variante" | "politica" | "escenario" | "seed">) => `${m.variante}/${m.politica}/${m.escenario} s${m.seed}`;
  const porClave = new Map(mediciones.map((m) => [clave(m), m]));
  if (porClave.size !== mediciones.length) regresiones.push("hay mediciones repetidas");

  for (const variante of IDS_VARIANTE) {
    // Autorizar todo tiene que ser exactamente lo mismo que no haber advertido.
    if (json(runs.get(`${variante}/autoriza`)) !== json(runs.get(`${variante}/historica`))) regresiones.push(`${variante}: autorizar todos los alias no da el resultado histórico`);
    for (const seed of semillas) for (const escenario of ESCENARIOS) {
      const max = LIMITES[variante][escenario];
      const referencia = porClave.get(clave({ variante, politica: "historica", escenario, seed }));
      for (const politica of IDS_POLITICA) {
        const donde = clave({ variante, politica, escenario, seed });
        const m = porClave.get(donde);
        if (!m || !referencia) {
          regresiones.push(`${donde}: falta la medición`);
          continue;
        }
        const falla = (condicion: boolean, mensaje: string) => { if (condicion) regresiones.push(`${donde}: ${mensaje}`); };
        const i = politica === "conservadora" ? 1 : 0;
        falla(m.erroresPropagados > max.errores[i], `${m.erroresPropagados} error(es) propagados, por encima del límite de ${max.errores[i]}`);
        falla(m.aciertos.posteriores < max.aciertos[i], `${m.aciertos.posteriores} aciertos posteriores, por debajo del límite de ${max.aciertos[i]}`);
        falla(m.advertencias.sobreCorrectas > max.sobreCorrectas, `${m.advertencias.sobreCorrectas} advertencia(s) sobre asociaciones correctas`);
        falla(m.conciliacionesHumanas !== referencia.conciliacionesHumanas || m.erroresHumanos !== referencia.erroresHumanos, "la política cambió lo que decidió la persona");
        falla(politica === "historica" && m.advertencias.total > 0, "la referencia no debe advertir");
        falla(m.aprendizajesEvitados !== (politica === "conservadora" ? m.advertencias.total : 0), "lo aprendido no corresponde a lo autorizado");
        if (m.erroresPropagados < max.errores[i]) mejoras.push(`${donde}: ${m.erroresPropagados} error(es) propagados, menos que el límite de ${max.errores[i]}`);
      }
    }
  }
  return { regresiones, mejoras };
}

/** Totales por variante, política y escenario. */
export function resumirMitigacion(mediciones: MedicionMitigacion[]) {
  return IDS_VARIANTE.flatMap((variante) => ESCENARIOS.flatMap((escenario) => IDS_POLITICA.map((politica) => {
    const filas = mediciones.filter((m) => m.variante === variante && m.politica === politica && m.escenario === escenario);
    const suma = (valor: (m: MedicionMitigacion) => number) => filas.reduce((n, m) => n + valor(m), 0);
    return {
      variante, escenario, politica,
      advertencias: suma((m) => m.advertencias.total),
      sobreCorrectas: suma((m) => m.advertencias.sobreCorrectas),
      sobreIncorrectas: suma((m) => m.advertencias.sobreIncorrectas),
      decisionesAdicionales: suma((m) => m.decisionesAdicionales),
      aprendizajesEvitados: suma((m) => m.aprendizajesEvitados),
      erroresPropagados: suma((m) => m.erroresPropagados),
      aciertosSegundaPasada: suma((m) => m.aciertos.segundaPasada),
      aciertosPosteriores: suma((m) => m.aciertos.posteriores),
      conciliacionesHumanas: suma((m) => m.conciliacionesHumanas),
      erroresHumanos: suma((m) => m.erroresHumanos),
    };
  })));
}

// ---------------------------------------------------------------------------
// Coste del análisis
// ---------------------------------------------------------------------------

/** Una respuesta válida cualquiera para cada grupo: la primera opción que no repite facturas. */
function respuestaDe(result: ReconciliationResult, item: ReconciliationResult["review"][number]): DecisionHumana[] | null {
  const usadas = new Set<string>();
  const decisiones = item.txnIds.map((txnId) => {
    const eventIds = (item.opcionesPorTxn?.[txnId] ?? []).find((opcion) => opcion.length && opcion.every((id) => !usadas.has(id))) ?? [];
    eventIds.forEach((id) => usadas.add(id));
    return { txnId, eventIds };
  });
  return validarRevision(result, item.id, decisiones) ? null : decisiones;
}

/**
 * Caso adverso: todos los movimientos son del mismo pagador y muchas facturas se quedan justo en el tope de
 * candidatas que sí se enumeran, repartidas entre muchas contrapartes.
 */
function reporteDenso(): ReconciliationResult {
  const factura = (id: string, cliente: number, monto: number): PaymentEvent => ({
    id, kind: "PUE", direccion: "ingreso", monto, fecha: "2026-03-01", contraparteRfc: `CLI${String(cliente).padStart(6, "0")}AA1`, contraparteNombre: `Cliente ${cliente}`,
    cfdiUuids: [id], sourceUuid: id, folio: id, concepto: "Servicio",
  });
  const events = Array.from({ length: 280 }, (_, i) => factura(`F${i}`, Math.floor(i / 14), 1000 + ((i * 7919) % 5003)));
  events.push(factura("G0", 0, 700), factura("G1", 1, 700));
  const abono = (id: string, monto: number, descripcion = "SPEI RECIBIDO RAMIRO OCHOA"): BankTxn => ({ id, fecha: "2026-03-10", descripcion, tipo: "abono", monto });
  const txns = [abono("TA", 700), abono("TB", 700, "SPEI RECIBIDO LUCIA NAVA"), ...Array.from({ length: 200 }, (_, i) => abono(`T${i}`, 6000 + ((i * 104729) % 9001)))];
  return {
    rfcContribuyente: "YOO010101YY9", periodo: "2026-03", cfdis: [], txns, events, matches: [], findings: [], trace: [],
    review: [{ id: "g", motivo: "", txnIds: ["TA", "TB"], eventIds: ["G0", "G1"], opcionesPorTxn: { TA: [["G0"], ["G1"]], TB: [["G0"], ["G1"]] } }],
    resumen: { cfdis: 0, movimientos: 0, conciliados: 0, porRevisar: 1, hallazgos: 0, montoConciliado: 0, montoSinSoporte: 0, llmDisponible: false },
  };
}

/** Milisegundos de `anticiparAprendizaje` por grupo. Depende del equipo: no se usa como límite. */
export async function medirCoste({ repeticiones = 15 }: { repeticiones?: number } = {}) {
  const conciliar = (ds: SampleDataset) => runPipeline(ds.cfdiFiles, { ...ds.bankCsv, kind: "csv" });
  const casos: [string, ReconciliationResult][] = [["recurrente, semilla 1", await conciliar(buildRecurringMonths({ seed: 1, meses: 1 })[0])]];
  for (const escala of [1, 2, 5]) casos.push([`difícil, semilla 1, escala ${escala}`, await conciliar(buildStressDataset({ seed: 1, escala }))]);
  casos.push(["denso (caso adverso sintético)", reporteDenso()]);
  return casos.map(([caso, result]) => {
    const tiempos: number[] = [];
    let grupos = 0;
    for (const item of result.review) {
      const decisiones = respuestaDe(result, item);
      if (!decisiones) continue;
      grupos++;
      const medidas = Array.from({ length: repeticiones }, () => {
        const inicio = performance.now();
        anticiparAprendizaje(result, item.id, decisiones, MEMORIA_VACIA, `${result.periodo}-28`);
        return performance.now() - inicio;
      }).sort((a, b) => a - b);
      tiempos.push(medidas[Math.floor(repeticiones / 2)]);
    }
    const redondo = (n: number) => Math.round(n * 100) / 100;
    return { caso, facturas: result.events.length, movimientos: result.txns.length, grupos, msMediaPorGrupo: redondo(tiempos.reduce((a, b) => a + b, 0) / Math.max(1, grupos)), msPeorGrupo: redondo(Math.max(0, ...tiempos)) };
  });
}

/** Devuelve el código de salida. El destino se puede cambiar para probar la escritura. */
export async function ejecutar(args: string[], { semillas: texto = "1,2,3", destino = DESTINO }: { semillas?: string; destino?: string } = {}): Promise<number> {
  const desconocidos = args.filter((arg) => arg !== "--check");
  if (desconocidos.length) throw new Error(`Opción desconocida: ${desconocidos.join(" ")}`);
  const semillas = validarSemillas(texto.split(",").map((parte) => (parte.trim() ? Number(parte) : NaN)));
  const medido = await medirMitigacion({ semillas });
  const resumen = resumirMitigacion(medido.mediciones);

  console.log("Qué ocurre al advertir de un alias con evidencia en contra (políticas simuladas, no comportamiento real):");
  console.table(resumen.filter((r) => r.escenario !== "sin-memoria").map((r) => ({
    Variante: r.variante, Escenario: r.escenario, Política: r.politica,
    Advertencias: r.advertencias, "En correctas": r.sobreCorrectas, "No aprendidos": r.aprendizajesEvitados,
    "Errores propagados": r.erroresPropagados, "Aciertos 2-3": r.aciertosPosteriores, "2.ª pasada": r.aciertosSegundaPasada, Humanas: r.conciliacionesHumanas,
  })));

  const { regresiones, mejoras } = verificarMitigacion(medido, { semillas });
  for (const mejora of mejoras) console.log(`MEJORA ${mejora}`);
  for (const regresion of regresiones) console.error(regresion);
  if (regresiones.length) return 1;
  if (args.includes("--check")) {
    console.log(`OK: ${medido.mediciones.length} mediciones dentro de los límites de referencia`);
    return 0;
  }
  const coste = await medirCoste();
  console.table(coste);
  const informe = {
    version: 1 as const,
    /** `fecha` y `coste` son lo único que cambia entre dos ejecuciones iguales. */
    fecha: new Date().toISOString(),
    generador: "src/lib/recurrente.ts",
    semillas,
    meses: MESES,
    advertencia: "Las políticas simulan a una persona que siempre responde igual. No estiman el comportamiento real ni una tasa de errores evitados.",
    politicas: POLITICAS,
    variantes: Object.fromEntries(IDS_VARIANTE.map((id) => [id, VARIANTES[id].descripcion])),
    limites: LIMITES,
    resumen,
    mediciones: medido.mediciones,
    coste,
  };
  writeFileSync(destino, JSON.stringify(informe, null, 2) + "\n");
  console.log(`Guardado en ${destino}`);
  return 0;
}

// Solo al ejecutarlo directamente: importarlo no mide ni escribe nada.
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  ejecutar(process.argv.slice(2), { semillas: process.env.MYTRO_MEMORIA_SEEDS })
    .then((codigo) => { process.exitCode = codigo; })
    .catch((e) => {
      console.error(e);
      process.exitCode = 1;
    });
}
