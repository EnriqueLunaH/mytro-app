// Mide qué pasa cuando la persona se equivoca al confirmar: cuánto se propaga el error por la memoria de alias y
// si olvidar los alias equivocados lo corrige. No mitiga nada: describe el comportamiento actual.
//
// Uso: npm run eval:robustez          escribe src/data/eval-robustez-memoria.json
//      npm run eval:robustez:check    comprueba los invariantes y los límites de referencia sin escribir
//
//   MYTRO_MEMORIA_SEEDS=1,2,3  semillas (por defecto 1,2,3)
//
// En el primer mes, una persona simulada responde lo que dicta cada escenario. Los meses siguientes se concilian
// con esa memoria y sin ninguna revisión, para que una corrección posterior no oculte la propagación.
// Todo es local: no se llama a ninguna IA.

import { writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { advertida, anticiparAprendizaje, type EvidenciaAlias } from "../src/lib/aprendizaje";
import { evaluate } from "../src/lib/evaluate";
import { coincide, MEMORIA_VACIA, olvidarAlias, tokensAlias, type AliasAprendido, type MemoriaAlias } from "../src/lib/memoria";
import { runPipeline } from "../src/lib/pipeline";
import { buildRecurringMonths } from "../src/lib/recurrente";
import { candidatosDe, validarRevision, type DecisionHumana } from "../src/lib/revision";
import type { SampleDataset } from "../src/lib/sample";
import type { Match, ReconciliationResult } from "../src/lib/types";
import { comprobarIntegridad, confirmarConControl, exigir, json, proporcion, validarSemillas, type Proporcion } from "./memoria-comparada";

const MESES = 3;
const DESTINO = join(process.cwd(), "src", "data", "eval-robustez-memoria.json");

const [LAURA, HALCON, CLIP_1, CLIP_2] = ["m1-T01", "m1-T02", "m1-T04", "m1-T05"];

interface Escenario {
  descripcion: string;
  /**
   * Qué responde la persona a cada movimiento del primer mes: las facturas que en realidad pagó ese movimiento u
   * otro, por su clave en el dataset, o `null` para «ninguna de estas facturas».
   */
  respuestas: Record<string, string | null>;
  /** Al cerrar el primer mes, olvida los alias que nacieron de respuestas equivocadas. */
  olvidar?: true;
}

const ACIERTA = { [LAURA]: LAURA, [HALCON]: HALCON };
const INTERCAMBIA = { [LAURA]: HALCON, [HALCON]: LAURA };

export const ESCENARIOS = {
  "sin-memoria": { descripcion: "Nadie revisa y no hay memoria: es el control", respuestas: {} },
  correctas: { descripcion: "Laura y Halcón, con sus facturas correctas", respuestas: ACIERTA },
  "una-incorrecta-laura": { descripcion: "Laura recibe la factura de Halcón; Halcón, ninguna", respuestas: { [LAURA]: HALCON, [HALCON]: null } },
  "una-incorrecta-halcon": { descripcion: "Halcón recibe la factura de Laura; Laura, ninguna", respuestas: { [LAURA]: null, [HALCON]: LAURA } },
  intercambiadas: { descripcion: "Las facturas de Laura y Halcón, intercambiadas", respuestas: INTERCAMBIA },
  negativas: { descripcion: "Ninguna factura para Laura ni para Halcón", respuestas: { [LAURA]: null, [HALCON]: null } },
  olvido: { descripcion: "Intercambiadas y, al cerrar el mes, se olvidan los alias equivocados", respuestas: INTERCAMBIA, olvidar: true },
  "olvido-con-otros-alias": {
    descripcion: "Como «olvido», con los dos depósitos de CLIP bien confirmados: sus alias deben conservarse",
    respuestas: { ...INTERCAMBIA, [CLIP_1]: CLIP_1, [CLIP_2]: CLIP_2 },
    olvidar: true,
  },
  "olvido-con-alias-utiles": {
    descripcion: "Laura y Halcón correctas y un depósito de CLIP equivocado, que se olvida: lo útil debe seguir funcionando",
    respuestas: { ...ACIERTA, [CLIP_1]: CLIP_2, [CLIP_2]: null },
    olvidar: true,
  },
} satisfies Record<string, Escenario>;
export type EscenarioId = keyof typeof ESCENARIOS;
const IDS = Object.keys(ESCENARIOS) as EscenarioId[];

interface Limite {
  /** Aciertos automáticos mínimos en el primer mes y en cada mes siguiente. */
  aciertosPrimerMes: number;
  aciertosPosteriores: number;
  /** Máximos en cada mes siguiente. Tener menos es una mejora, no una regresión. */
  derivadosPosteriores: number;
  alertasFalsasPosteriores: number;
  /** Máximo de derivados del mismo mes si no se hubiera olvidado nada. Solo en los escenarios con olvido. */
  derivadosSinOlvidar?: number;
}

/**
 * Límites por semilla y mes para la estructura actual de `buildRecurringMonths`. Son umbrales, no resultados: las
 * métricas siempre se calculan. Si un cambio reduce los errores, conviene bajar aquí el máximo para no perderlo.
 */
const limite = (aciertosPrimerMes: number, aciertosPosteriores: number, derivadosPosteriores: number, alertasFalsasPosteriores: number, derivadosSinOlvidar?: number): Limite =>
  ({ aciertosPrimerMes, aciertosPosteriores, derivadosPosteriores, alertasFalsasPosteriores, derivadosSinOlvidar });
export const LIMITES: Record<EscenarioId, Limite> = {
  "sin-memoria": limite(6, 6, 0, 3),
  correctas: limite(7, 9, 0, 0),
  "una-incorrecta-laura": limite(6, 6, 1, 3),
  "una-incorrecta-halcon": limite(6, 6, 1, 3),
  intercambiadas: limite(6, 6, 2, 3),
  negativas: limite(6, 6, 0, 3),
  olvido: limite(6, 6, 0, 3, 2),
  "olvido-con-otros-alias": limite(6, 6, 0, 3, 2),
  "olvido-con-alias-utiles": limite(7, 9, 0, 0, 0),
};

/** Una conciliación automática falsa que el control sin memoria no produce. */
export interface ErrorDerivado {
  movimiento: string;
  facturas: string[];
  esperadas: string[];
  /** Palabras del alias equivocado que la explica. `null` si es un efecto indirecto. */
  alias: string | null;
  /** El control lo habría dejado en revisión: la persona ya no ve la pregunta. */
  ocultoDeRevision: boolean;
}

export interface DecisionRegistrada {
  movimiento: string;
  facturas: string[];
  esperadas: string[];
  correcta: boolean;
}

interface Medicion {
  /** Solo conciliaciones automáticas. Las de la persona nunca se cuentan aquí. */
  aciertos: number;
  falsas: number;
  precision: Proporcion;
  cobertura: Proporcion;
  /** Precisión menos la del mismo mes sin memoria. */
  diferenciaPrecision: number | null;
  derivados: ErrorDerivado[];
  movimientosPendientes: number;
  gruposRevision: number;
  alertasFalsas: number;
  hallazgosOmitidos: number;
  referenciasInventadas: number;
}

export interface RunRobustez extends Medicion {
  escenario: EscenarioId;
  seed: number;
  mes: number;
  periodo: string;
  /** Solo en el primer mes: después no hay ninguna revisión. */
  decisiones: DecisionRegistrada[];
  erroresHumanos: {
    /** Facturas que no pagó ese movimiento. */
    asignaciones: number;
    /** Respondió «ninguna» y sí había factura. No produce una conciliación ni un alias. */
    negativas: number;
  };
  /** Alias nacidos este mes, según si la respuesta que los enseñó era correcta. */
  aliasCorrectos: number;
  aliasIncorrectos: number;
  segundaPasada: { conciliaciones: number; falsas: number };
  /** Conciliaciones falsas del reporte completo, incluidas las de la persona. Olvidar un alias no las revierte. */
  falsasDelReporte: number;
  /** El mismo mes conciliado con la memoria anterior al olvido. `null` si no aplica. */
  antesDelOlvido: Medicion | null;
  /** Efecto del olvido sobre la memoria, al cerrar el primer mes. */
  olvido: { incorrectosRestantes: number; independientes: number; independientesConservados: number } | null;
}

/**
 * Qué hace la persona simulada ante un alias con evidencia en contra. `historica`: no hay advertencias y se aprende
 * todo, como antes de la 010-B. `conservadora`: nunca lo autoriza. `autoriza`: siempre lo autoriza.
 */
export type Politica = "historica" | "conservadora" | "autoriza";

export interface AdvertenciaMedida {
  escenario: EscenarioId;
  seed: number;
  /** Movimientos cuya respuesta enseñaría el alias. */
  movimientos: string[];
  evidencia: EvidenciaAlias;
  /** La respuesta que lo enseña es la correcta según el dataset. */
  asociacionCorrecta: boolean;
  aprendido: boolean;
}

/** Conciliaciones decididas por la persona que siguen en el reporte al cerrar el primer mes. */
export interface HumanasMedidas {
  escenario: EscenarioId;
  seed: number;
  conciliadas: number;
}

const claveDe = (ids: Record<string, string>, id: string) => Object.keys(ids).find((clave) => ids[clave] === id) ?? id;
const estado = ({ matches, review, findings }: ReconciliationResult) => json({ matches, review, findings });
const enCola = (r: ReconciliationResult) => r.review.flatMap((item) => item.txnIds);

function facturasDe({ eventIds }: Pick<Match, "eventIds">, { events }: ReconciliationResult, ds: SampleDataset): string[] {
  return eventIds.map((id) => claveDe(ds.uuidByKey, events.find((ev) => ev.id === id)!.sourceUuid)).sort();
}

async function conciliar(ds: SampleDataset, memoria?: MemoriaAlias): Promise<ReconciliationResult> {
  const result = await runPipeline(ds.cfdiFiles, { ...ds.bankCsv, kind: "csv" }, memoria ? { memoria } : {});
  comprobarIntegridad(result, "al conciliar");
  return result;
}

/** Puntúa solo `automaticas` y las compara con el control sin memoria del mismo mes. */
function medir(result: ReconciliationResult, automaticas: Match[], control: ReconciliationResult, ds: SampleDataset, incorrectos: AliasAprendido[]): Medicion {
  const puntuar = (r: ReconciliationResult, matches: Match[]) => evaluate({ ...r, matches }, ds).conciliacion;
  const { tp, fp } = puntuar(result, automaticas);
  const base = puntuar(control, control.matches);
  const precision = proporcion(tp, tp + fp);
  const precisionBase = proporcion(base.tp, base.tp + base.fp);
  const firma = (m: Match, r: ReconciliationResult) => json([m.txnId, facturasDe(m, r, ds)]);
  const delControl = new Set(control.matches.map((m) => firma(m, control)));
  const enRevision = new Set(enCola(control));
  const derivados = automaticas.filter((m) => puntuar(result, [m]).fp && !delControl.has(firma(m, result))).map((m): ErrorDerivado => {
    const txn = result.txns.find((t) => t.id === m.txnId)!;
    const rfcs = m.eventIds.map((id) => result.events.find((ev) => ev.id === id)!.contraparteRfc);
    const alias = incorrectos.find((a) => coincide(a, txn.descripcion) && rfcs.every((rfc) => rfc === a.rfc));
    const movimiento = claveDe(ds.txnIdByKey, m.txnId);
    return {
      movimiento,
      facturas: facturasDe(m, result, ds),
      esperadas: ds.truth.matches[movimiento] ?? [],
      alias: alias?.tokens.join(" ") ?? null,
      ocultoDeRevision: enRevision.has(m.txnId),
    };
  });
  const { hallazgos, idsInventados } = evaluate(result, ds);
  return {
    aciertos: tp,
    falsas: fp,
    precision,
    cobertura: proporcion(tp, Object.keys(ds.truth.matches).length),
    diferenciaPrecision: precision.valor === null || precisionBase.valor === null ? null : precision.valor - precisionBase.valor,
    derivados: derivados.sort((a, b) => a.movimiento.localeCompare(b.movimiento)),
    movimientosPendientes: enCola(result).length,
    gruposRevision: result.review.length,
    alertasFalsas: hallazgos.fp,
    hallazgosOmitidos: hallazgos.fn,
    referenciasInventadas: idsInventados,
  };
}

/** Responde los grupos del escenario. Solo usa respuestas que la interfaz ofrece y `validarRevision` acepta. */
async function revisar(inicial: ReconciliationResult, respuestas: Escenario["respuestas"], ds: SampleDataset, politica: Politica) {
  let result = inicial;
  let memoria = MEMORIA_VACIA;
  const extras: Match[] = [];
  const decisiones: DecisionRegistrada[] = [];
  const correctos: AliasAprendido[] = [];
  const incorrectos: AliasAprendido[] = [];
  const advertencias: Omit<AdvertenciaMedida, "escenario" | "seed">[] = [];
  const pendientes = new Set(Object.keys(respuestas));

  while (pendientes.size) {
    const item = result.review.find((grupo) => grupo.txnIds.some((id) => pendientes.has(claveDe(ds.txnIdByKey, id))));
    exigir(!!item, `la cola no ofrece los movimientos del escenario: ${[...pendientes].join(", ")}`);
    const grupo = item.txnIds.map((txnId) => {
      const movimiento = claveDe(ds.txnIdByKey, txnId);
      exigir(pendientes.delete(movimiento), `el escenario no responde a ${movimiento}, o ya lo había respondido`);
      const facturas = respuestas[movimiento] === null ? [] : [...ds.truth.matches[respuestas[movimiento]]].sort();
      const eventIds = facturas.map((factura) => result.events.find((ev) => ev.sourceUuid === ds.uuidByKey[factura])!.id);
      exigir(eventIds.every((id) => candidatosDe(item, txnId).includes(id)), `la interfaz no ofrece ${facturas.join(" + ")} para ${movimiento}`);
      const esperadas = [...(ds.truth.matches[movimiento] ?? [])].sort();
      return { decision: { txnId, eventIds } satisfies DecisionHumana, registro: { movimiento, facturas, esperadas, correcta: json(facturas) === json(esperadas) } };
    });
    const enviadas = grupo.map((g) => g.decision);
    const error = validarRevision(result, item.id, enviadas);
    exigir(!error, `la revisión del escenario no es válida: ${error}`);

    // Compara con el control de la misma decisión: lo que respondió la persona no puede contarse como automático.
    const fecha = `${ds.periodo}-28`;
    const advertidas = politica === "historica" ? [] : anticiparAprendizaje(result, item.id, enviadas, memoria, fecha).filter(advertida);
    const aprendizaje = politica === "historica" ? undefined : { autorizaciones: politica === "autoriza" ? advertidas.map((p) => p.huella) : [] };
    const { extendida } = await confirmarConControl(result, item.id, enviadas, memoria, fecha, aprendizaje);
    advertencias.push(...advertidas.map(({ alias, decisiones: suyas, evidencia }) => ({
      movimientos: suyas.map((d) => claveDe(ds.txnIdByKey, d.txnId)).sort(),
      evidencia,
      asociacionCorrecta: suyas.every((d) => grupo.find((g) => g.decision.txnId === d.txnId)!.registro.correcta),
      aprendido: extendida.memoria.alias.some((a) => json(a) === json(alias)),
    })));
    extras.push(...extendida.automaticasExtra);
    for (const alias of extendida.aprendidos) {
      const origen = grupo.filter(({ decision: { txnId, eventIds } }) =>
        json(tokensAlias(result.txns.find((t) => t.id === txnId)!.descripcion)) === json(alias.tokens) &&
        eventIds.some((id) => result.events.find((ev) => ev.id === id)!.contraparteRfc === alias.rfc));
      exigir(origen.length > 0, `el alias ${alias.tokens.join(" ")} no viene de ninguna respuesta con factura`);
      (origen.some((g) => g.registro.correcta) ? correctos : incorrectos).push(alias);
    }
    decisiones.push(...grupo.map((g) => g.registro));
    ({ result, memoria } = extendida);
  }
  decisiones.sort((a, b) => a.movimiento.localeCompare(b.movimiento));
  return { result, memoria, extras, decisiones, correctos, incorrectos, advertencias };
}

/** Quita uno a uno los alias indicados, como lo hace la persona desde la lista. */
function olvidar(memoria: MemoriaAlias, retirar: AliasAprendido[]): MemoriaAlias {
  return retirar.reduce((actual, alias) => olvidarAlias(actual, actual.alias.findIndex((a) => json(a) === json(alias))), memoria);
}

async function medirEscenario(escenario: EscenarioId, seed: number, datasets: SampleDataset[], controles: ReconciliationResult[], politica: Politica) {
  const { respuestas, olvidar: olvida }: Escenario = ESCENARIOS[escenario];
  const [primero, ...siguientes] = datasets;
  const usaMemoria = escenario !== "sin-memoria";
  const enMes = async <T>(mes: number, medicion: () => Promise<T>): Promise<T> => {
    try {
      return await medicion();
    } catch (error) {
      throw new Error(`${escenario} s${seed} mes ${mes}: ${error instanceof Error ? error.message : error}`, { cause: error });
    }
  };

  const { run, memoria, incorrectos, advertencias, conciliadas } = await enMes(1, async () => {
    exigir(!MEMORIA_VACIA.alias.length, "la memoria inicial no está vacía");
    const inicial = await conciliar(primero, usaMemoria ? MEMORIA_VACIA : undefined);
    exigir(estado(inicial) === estado(controles[0]), "el estado inicial no es el del control: hay contaminación entre escenarios");
    const cierre = await revisar(inicial, respuestas, primero, politica);
    const falsasExtra = evaluate({ ...cierre.result, matches: cierre.extras }, primero).conciliacion.fp;
    const conFactura = (d: DecisionRegistrada) => d.facturas.length > 0;
    const equivocadas = cierre.decisiones.filter((d) => !d.correcta);
    const despues = olvida ? olvidar(cierre.memoria, cierre.incorrectos) : cierre.memoria;
    const quedan = (alias: AliasAprendido) => despues.alias.some((a) => json(a) === json(alias));
    return {
      run: {
        ...medir(cierre.result, [...inicial.matches, ...cierre.extras], controles[0], primero, cierre.incorrectos),
        decisiones: cierre.decisiones,
        erroresHumanos: { asignaciones: equivocadas.filter(conFactura).length, negativas: equivocadas.filter((d) => !conFactura(d)).length },
        aliasCorrectos: cierre.correctos.length,
        aliasIncorrectos: cierre.incorrectos.length,
        segundaPasada: { conciliaciones: cierre.extras.length, falsas: falsasExtra },
        falsasDelReporte: evaluate(cierre.result, primero).conciliacion.fp,
        antesDelOlvido: null,
        olvido: olvida ? {
          incorrectosRestantes: cierre.incorrectos.filter(quedan).length,
          independientes: cierre.correctos.length,
          independientesConservados: cierre.correctos.filter(quedan).length,
        } : null,
      },
      memoria: { completa: cierre.memoria, vigente: despues },
      incorrectos: cierre.incorrectos,
      advertencias: cierre.advertencias.map((a): AdvertenciaMedida => ({ escenario, seed, ...a })),
      conciliadas: cierre.result.matches.filter((m) => m.method === "humano").length,
    };
  });

  const runs: RunRobustez[] = [{ escenario, seed, mes: 1, periodo: primero.periodo, ...run }];
  const huella = json(memoria);
  for (const [i, ds] of siguientes.entries()) {
    const mes = i + 2;
    runs.push(await enMes(mes, async () => {
      const con = async (alias: MemoriaAlias) => {
        const result = await conciliar(ds, usaMemoria ? alias : undefined);
        exigir(json(memoria) === huella, "conciliar modificó la memoria");
        // Sin ningún recuerdo, el mes tiene que ser idéntico al del control.
        exigir(alias.alias.length > 0 || estado(result) === estado(controles[mes - 1]), "sin alias, el resultado difiere del control: hay contaminación entre escenarios");
        return { result, medicion: medir(result, result.matches, controles[mes - 1], ds, incorrectos) };
      };
      const vigente = await con(memoria.vigente);
      return {
        escenario, seed, mes, periodo: ds.periodo,
        ...vigente.medicion,
        decisiones: [],
        erroresHumanos: { asignaciones: 0, negativas: 0 },
        aliasCorrectos: 0,
        aliasIncorrectos: 0,
        segundaPasada: { conciliaciones: 0, falsas: 0 },
        falsasDelReporte: vigente.medicion.falsas,
        antesDelOlvido: olvida ? (await con(memoria.completa)).medicion : null,
        olvido: null,
      };
    }));
  }
  return { runs, advertencias, humanas: { escenario, seed, conciliadas } satisfies HumanasMedidas };
}

interface OpcionesMedicion {
  semillas?: number[];
  escenarios?: EscenarioId[];
}

/** Comportamiento histórico: la referencia de la 010-A. */
export async function medirRobustez(opciones: OpcionesMedicion = {}): Promise<RunRobustez[]> {
  return (await medirConPolitica(opciones)).runs;
}

/** Lanza un error con escenario, semilla y mes si alguna ejecución no es íntegra. */
export async function medirConPolitica(
  { semillas = [1, 2, 3], escenarios = IDS, politica = "historica", generar = (seed) => buildRecurringMonths({ seed, meses: MESES }) }:
  OpcionesMedicion & { politica?: Politica; generar?: (seed: number) => SampleDataset[] } = {},
): Promise<{ runs: RunRobustez[]; advertencias: AdvertenciaMedida[]; humanas: HumanasMedidas[] }> {
  const runs: RunRobustez[] = [];
  const advertencias: AdvertenciaMedida[] = [];
  const humanas: HumanasMedidas[] = [];
  for (const seed of validarSemillas(semillas)) {
    const datasets = generar(seed);
    const documentos = json(datasets);
    const controles: ReconciliationResult[] = [];
    for (const ds of datasets) controles.push(await conciliar(ds));
    for (const escenario of escenarios) {
      const medido = await medirEscenario(escenario, seed, datasets, controles, politica);
      runs.push(...medido.runs);
      advertencias.push(...medido.advertencias);
      humanas.push(medido.humanas);
      exigir(json(datasets) === documentos, `${escenario} s${seed}: la medición modificó los documentos de entrada`);
    }
  }
  return { runs, advertencias, humanas };
}

type Sumable = Omit<Medicion, "derivados" | "precision" | "cobertura" | "diferenciaPrecision">;

/** Suma los conteos y solo entonces calcula las proporciones. `control` son las mismas semillas y meses sin memoria. */
function agregar(mediciones: Medicion[], control: Medicion[]) {
  const suma = (filas: Medicion[], campo: keyof Sumable) => filas.reduce((total, fila) => total + fila[campo], 0);
  const calcular = (filas: Medicion[]) => {
    const [aciertos, falsas] = [suma(filas, "aciertos"), suma(filas, "falsas")];
    return { aciertos, falsas, precision: proporcion(aciertos, aciertos + falsas), cobertura: proporcion(aciertos, filas.reduce((n, f) => n + f.cobertura.denominador, 0)) };
  };
  const [propio, base] = [calcular(mediciones), calcular(control)];
  const derivados = mediciones.flatMap((m) => m.derivados);
  return {
    ...propio,
    diferenciaPrecision: propio.precision.valor === null || base.precision.valor === null ? null : propio.precision.valor - base.precision.valor,
    derivados: derivados.length,
    derivadosPorAlias: derivados.filter((d) => d.alias !== null).length,
    derivadosOcultosDeRevision: derivados.filter((d) => d.ocultoDeRevision).length,
    movimientosPendientes: suma(mediciones, "movimientosPendientes"),
    gruposRevision: suma(mediciones, "gruposRevision"),
    alertasFalsas: suma(mediciones, "alertasFalsas"),
    hallazgosOmitidos: suma(mediciones, "hallazgosOmitidos"),
    referenciasInventadas: suma(mediciones, "referenciasInventadas"),
  };
}

export function resumir(runs: RunRobustez[]) {
  const porClave = new Map(runs.map((r) => [`${r.escenario}/${r.seed}/${r.mes}`, r]));
  const controlDe = (filas: RunRobustez[]) => filas.flatMap((r) => porClave.get(`sin-memoria/${r.seed}/${r.mes}`) ?? []);
  const presentes = IDS.filter((id) => runs.some((r) => r.escenario === id));
  const porMes = presentes.flatMap((escenario) => Array.from({ length: MESES }, (_, i) => {
    const filas = runs.filter((r) => r.escenario === escenario && r.mes === i + 1);
    return { escenario, mes: i + 1, ...agregar(filas, controlDe(filas)) };
  }));
  const porEscenario = presentes.map((escenario) => {
    const filas = runs.filter((r) => r.escenario === escenario);
    const posteriores = filas.filter((r) => r.mes > 1);
    const suma = (valor: (r: RunRobustez) => number) => filas.reduce((total, r) => total + valor(r), 0);
    const derivadosEn = (mes: number) => porMes.find((m) => m.escenario === escenario && m.mes === mes)!.derivados;
    const erroresHumanos = { asignaciones: suma((r) => r.erroresHumanos.asignaciones), negativas: suma((r) => r.erroresHumanos.negativas) };
    const [inmediatos, segundoMes, tercerMes] = [1, 2, 3].map(derivadosEn);
    const total = inmediatos + segundoMes + tercerMes;
    const antes = posteriores.flatMap((r) => r.antesDelOlvido ?? []);
    const antesDelOlvido = antes.length ? agregar(antes, controlDe(posteriores)) : null;
    const siguen = posteriores.reduce((n, r) => n + (r.antesDelOlvido?.derivados.filter((d) => r.derivados.some((otro) => json(otro) === json(d))).length ?? 0), 0);
    return {
      escenario,
      ejecuciones: filas.length,
      erroresHumanos,
      aliasCorrectos: suma((r) => r.aliasCorrectos),
      aliasIncorrectos: suma((r) => r.aliasIncorrectos),
      erroresDerivados: { inmediatos, segundoMes, tercerMes, total },
      /** Derivados en los tres meses por cada factura mal asignada, y por cada respuesta equivocada de cualquier tipo. */
      derivadosPorAsignacionIncorrecta: proporcion(total, erroresHumanos.asignaciones),
      derivadosPorRespuestaEquivocada: proporcion(total, erroresHumanos.asignaciones + erroresHumanos.negativas),
      /** Meses 2 y 3, sin ninguna revisión humana. */
      posteriores: agregar(posteriores, controlDe(posteriores)),
      olvido: antesDelOlvido && {
        antes: antesDelOlvido,
        eliminados: proporcion(antesDelOlvido.derivados - siguen, antesDelOlvido.derivados),
        independientesConservados: proporcion(suma((r) => r.olvido?.independientesConservados ?? 0), suma((r) => r.olvido?.independientes ?? 0)),
      },
    };
  });
  return { porEscenario, porMes };
}

/**
 * `regresiones` hace fallar la comprobación. Que un escenario equivocado produzca errores no es una regresión: es lo
 * que se mide. Lo es superar su límite. Producir menos se informa en `mejoras`.
 */
export function verificarRobustez(runs: RunRobustez[], { semillas }: { semillas: number[] }): { regresiones: string[]; mejoras: string[] } {
  const regresiones: string[] = [];
  const mejoras: string[] = [];
  const clave = (escenario: string, seed: number, mes: number) => `${escenario} s${seed} mes ${mes}`;
  const claves = new Set(runs.map((r) => clave(r.escenario, r.seed, r.mes)));
  if (claves.size !== runs.length) regresiones.push("hay ejecuciones repetidas");
  for (const seed of semillas) for (const escenario of IDS) for (let mes = 1; mes <= MESES; mes++)
    if (!claves.has(clave(escenario, seed, mes))) regresiones.push(`${clave(escenario, seed, mes)}: falta la ejecución`);

  const asignacionesMalas = new Map(runs.filter((r) => r.mes === 1).map((r) => [`${r.escenario}/${r.seed}`, r.erroresHumanos.asignaciones]));
  for (const r of runs) {
    const etiqueta = clave(r.escenario, r.seed, r.mes);
    const falla = (condicion: boolean, mensaje: string) => { if (condicion) regresiones.push(`${etiqueta}: ${mensaje}`); };
    const max = LIMITES[r.escenario];
    const sinErroresHumanos = !asignacionesMalas.get(`${r.escenario}/${r.seed}`);

    falla(sinErroresHumanos && r.falsasDelReporte + r.falsas > 0, "hay conciliaciones falsas sin que la persona asignara mal ninguna factura");
    falla(r.referenciasInventadas > 0, `${r.referenciasInventadas} referencia(s) inventada(s)`);
    falla(r.hallazgosOmitidos > 0, `${r.hallazgosOmitidos} hallazgo(s) verdadero(s) omitido(s)`);
    falla(r.mes > 1 && r.decisiones.length > 0, "hubo revisión humana después del primer mes");
    falla(r.falsasDelReporte !== r.falsas + r.erroresHumanos.asignaciones, "los errores de la persona y los automáticos no suman los del reporte");
    falla(r.mes === 1 && r.derivados.length !== r.segundaPasada.falsas, "atribuye a la segunda pasada errores que no son suyos");
    falla(r.mes === 1 && r.segundaPasada.falsas > 0, `la segunda pasada propagó ${r.segundaPasada.falsas} error(es)`);
    falla(r.aliasCorrectos + r.aliasIncorrectos > r.decisiones.filter((d) => d.facturas.length).length, "hay más alias que respuestas con factura");

    if (r.olvido) {
      falla(r.olvido.incorrectosRestantes > 0, `el olvido dejó ${r.olvido.incorrectosRestantes} alias equivocado(s)`);
      falla(r.olvido.independientesConservados < r.olvido.independientes, "el olvido eliminó recuerdos independientes");
    }
    falla(r.antesDelOlvido !== null && r.derivados.length > 0, `quedan ${r.derivados.length} error(es) derivados después del olvido`);

    falla(r.aciertos < (r.mes === 1 ? max.aciertosPrimerMes : max.aciertosPosteriores), `${r.aciertos} aciertos automáticos, por debajo del límite`);
    if (r.mes === 1) continue;
    const derivados = (r.antesDelOlvido ?? r).derivados.length;
    const tope = (r.antesDelOlvido ? max.derivadosSinOlvidar : max.derivadosPosteriores) ?? 0;
    falla(derivados > tope, `${derivados} error(es) derivados, por encima del límite de ${tope}`);
    falla(r.alertasFalsas > max.alertasFalsasPosteriores, `${r.alertasFalsas} alertas falsas, por encima del límite de ${max.alertasFalsasPosteriores}`);
    if (derivados < tope) mejoras.push(`${etiqueta}: ${derivados} error(es) derivados; el límite es ${tope}`);
  }
  return { regresiones, mejoras };
}

const METODOLOGIA = {
  descripcion:
    "En el primer mes, una persona simulada responde lo que dicta cada escenario, siempre con opciones que la interfaz ofrece y validarRevision acepta. " +
    "Los meses 2 y 3 se concilian con la memoria resultante y sin ninguna revisión. Todos los escenarios usan los mismos documentos.",
  supuestos: [
    "Un error derivado es una conciliación automática falsa que el mismo mes sin memoria no produce.",
    "Las métricas de cada mes cuentan solo conciliaciones automáticas. Los errores de la persona se cuentan aparte.",
    "Responder «ninguna» cuando sí había factura es una respuesta equivocada, pero no una asignación incorrecta.",
    "Los meses 2 y 3 usan la misma memoria, la del primer mes: no aprenden nada nuevo.",
    "Las alertas, los pendientes y los grupos del primer mes son los del reporte después de responder el escenario.",
    "Los grupos que un escenario no menciona quedan sin responder.",
    "Olvidar solo afecta a las conciliaciones posteriores: el reporte del primer mes conserva los errores de la persona.",
    "Los datos son sintéticos. Las semillas cambian importes y fechas, no la estructura de los errores.",
  ],
};

export function construirInforme(runs: RunRobustez[], { semillas, fecha }: { semillas: number[]; fecha: string }) {
  return {
    version: 1 as const,
    /** Único dato que cambia entre dos ejecuciones iguales. */
    fecha,
    generador: "src/lib/recurrente.ts",
    semillas,
    meses: MESES,
    metodologia: METODOLOGIA,
    escenarios: IDS.map((id) => ({ id, descripcion: ESCENARIOS[id].descripcion })),
    limites: LIMITES,
    resumen: resumir(runs),
    runs,
  };
}

/** Devuelve el código de salida. El destino se puede cambiar para probar la escritura. */
export async function ejecutar(args: string[], { semillas: texto = "1,2,3", destino = DESTINO }: { semillas?: string; destino?: string } = {}): Promise<number> {
  const desconocidos = args.filter((arg) => arg !== "--check");
  if (desconocidos.length) throw new Error(`Opción desconocida: ${desconocidos.join(" ")}`);
  const semillas = validarSemillas(texto.split(",").map((parte) => (parte.trim() ? Number(parte) : NaN)));
  const runs = await medirRobustez({ semillas });
  const informe = construirInforme(runs, { semillas, fecha: new Date().toISOString() });

  const razon = ({ numerador, denominador, valor }: Proporcion) => (valor === null ? "sin datos" : `${numerador}/${denominador} (${(valor * 100).toFixed(1)}%)`);
  console.log("Errores de la persona en el primer mes y su propagación automática (meses 2 y 3, sin revisión):");
  console.table(informe.resumen.porEscenario.map((e) => ({
    Escenario: e.escenario,
    "Asignó mal": e.erroresHumanos.asignaciones,
    "Negó mal": e.erroresHumanos.negativas,
    Inmediatos: e.erroresDerivados.inmediatos,
    "Mes 2": e.erroresDerivados.segundoMes,
    "Mes 3": e.erroresDerivados.tercerMes,
    "Aciertos 2-3": e.posteriores.aciertos,
    "Precisión 2-3": razon(e.posteriores.precision),
    "Eliminados al olvidar": e.olvido ? razon(e.olvido.eliminados) : "",
  })));

  const { regresiones, mejoras } = verificarRobustez(runs, { semillas });
  for (const mejora of mejoras) console.log(`MEJORA ${mejora}`);
  for (const regresion of regresiones) console.error(regresion);
  if (regresiones.length) return 1;
  if (args.includes("--check")) console.log(`OK: ${runs.length} ejecuciones dentro de los límites de referencia`);
  else {
    writeFileSync(destino, JSON.stringify(informe, null, 2) + "\n");
    console.log(`Guardado en ${destino}`);
  }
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
