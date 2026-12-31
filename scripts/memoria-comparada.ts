// Mide por separado la memoria entre meses y el aprendizaje inmediato, sobre los mismos meses recurrentes.
//
//   sin-memoria  la persona revisa y lo aprendido se descarta al terminar el mes
//   entre-meses  la persona revisa y lo aprendido se usa desde el mes siguiente
//   inmediata    además, cada confirmación dispara la segunda pasada dentro del mismo mes
//
// La persona es simulada: responde con la respuesta correcta del dataset (decisionesDelOraculo). Esa respuesta solo
// se usa ahí y para puntuar. Cada conciliación se clasifica por su origen comparando estados, no por textos.
//
// Este módulo no escribe archivos ni llama a ninguna IA. La línea de comandos está en eval-memoria.ts.

import { decisionesDelOraculo, evaluate, type EvalReport } from "../src/lib/evaluate";
import { coincide, MEMORIA_VACIA, type AliasAprendido, type MemoriaAlias } from "../src/lib/memoria";
import { runPipeline } from "../src/lib/pipeline";
import { buildRecurringMonths } from "../src/lib/recurrente";
import { aplicarRevision, aplicarRevisionConMemoria, type DecisionHumana, type RevisionConMemoria } from "../src/lib/revision";
import type { PoliticaAprendizaje } from "../src/lib/aprendizaje";
import type { SampleDataset } from "../src/lib/sample";
import type { Finding, Match, ReconciliationResult } from "../src/lib/types";

export const MODALIDADES = ["sin-memoria", "entre-meses", "inmediata"] as const;
export type Modalidad = (typeof MODALIDADES)[number];

/** Conciliaciones según quién las produjo. Los tres orígenes no se solapan y suman el total final. */
interface PorOrigen {
  /** Automáticas, antes de que intervenga nadie. Incluye las que se deben a la memoria previa. */
  iniciales: number;
  /** Respuestas de la persona simulada. No son un resultado autónomo. */
  humanas: number;
  /** Automáticas de la segunda pasada, tras una confirmación. */
  segundaPasada: number;
}

export interface RunComparado {
  seed: number;
  brazo: Modalidad;
  mes: number;
  periodo: string;
  /** Cola antes de revisar. */
  grupos: number;
  movimientos: number;
  /** Conciliaciones iniciales cuya razón cita un alias. */
  porAlias: number;
  aliasAlIniciar: number;
  /** Alias que pasan al mes siguiente. */
  aliasEnMemoria: number;
  antes: EvalReport;
  despues: EvalReport;
  /** Conciliaciones de la respuesta correcta: denominador de la cobertura. */
  esperadas: number;
  aciertos: PorOrigen & {
    /** Parte de `iniciales` que el mismo mes sin memoria no acierta. No se suma aparte. */
    porMemoriaPrevia: number;
    finales: number;
  };
  falsas: PorOrigen;
  /** Movimientos decididos por la persona, incluidas las respuestas negativas. */
  confirmacionesHumanas: number;
  confirmacionesNegativas: number;
  gruposAtendidos: number;
  automaticasExtra: number;
  pasadas: Record<RevisionConMemoria["pasada"], number>;
  /** Hallazgos distintos que quitó la segunda pasada respecto al control con la misma decisión. */
  alertasRetiradas: number;
  falsosPositivosRetirados: number;
  verdaderasRetiradas: number;
  /** Hallazgos distintos que agregó la segunda pasada, y cuántos de ellos son falsos. */
  alertasNuevas: number;
  falsosPositivosNuevos: number;
}

export const json = (valor: unknown) => JSON.stringify(valor);
const mismas = (a: unknown[], b: unknown[]) => json(a.map(json).sort()) === json(b.map(json).sort());
const repetidos = (ids: string[]) => [...new Set(ids.filter((id, i) => ids.indexOf(id) !== i))];

export function exigir(condicion: boolean, mensaje: string): asserts condicion {
  if (!condicion) throw new Error(mensaje);
}

/** Va antes de puntuar: `evaluate` usa un Map por movimiento, que ocultaría los repetidos. */
export function comprobarIntegridad({ matches, txns, events }: ReconciliationResult, etapa: string) {
  const movimientos = matches.map((m) => m.txnId);
  const eventos = matches.flatMap((m) => m.eventIds);
  const inventados = [
    ...movimientos.filter((id) => !txns.some((t) => t.id === id)),
    ...eventos.filter((id) => !events.some((ev) => ev.id === id)),
  ];
  exigir(!inventados.length, `referencia(s) inventada(s) ${etapa}: ${inventados.join(", ")}`);
  exigir(!repetidos(movimientos).length, `movimiento(s) conciliado(s) dos veces ${etapa}: ${repetidos(movimientos).join(", ")}`);
  exigir(!repetidos(eventos).length, `evento(s) consumido(s) dos veces ${etapa}: ${repetidos(eventos).join(", ")}`);
}

/** Misma clave que `evaluate` (código y referencia), pero sin juntar en una sola las referencias desconocidas. */
export function clavesDeHallazgos(findings: Finding[], ds: SampleDataset): Set<string> {
  const claveDe = (ids: Record<string, string>, id?: string | null) => Object.keys(ids).find((clave) => ids[clave] === id);
  return new Set(findings.map((f) =>
    `${f.code}:${claveDe(ds.uuidByKey, f.cfdiUuid) ?? claveDe(ds.txnIdByKey, f.txnId) ?? f.cfdiUuid ?? f.txnId ?? "?"}`));
}

const menos = (a: Set<string>, b: Set<string>) => [...a].filter((x) => !b.has(x));

/** Aplica la misma decisión sin y con segunda pasada, desde el mismo estado, y comprueba qué se debe a la pasada. */
export async function confirmarConControl(
  result: ReconciliationResult,
  itemId: string,
  decisiones: DecisionHumana[],
  memoria: MemoriaAlias,
  fecha: string,
  aprendizaje?: PoliticaAprendizaje,
): Promise<{ control: ReconciliationResult; extendida: RevisionConMemoria }> {
  const entrada = json({ result, memoria, decisiones });
  const control = aplicarRevision(result, itemId, decisiones, memoria, fecha, aprendizaje);
  exigir(json({ result, memoria, decisiones }) === entrada, "la revisión de control modificó su entrada");
  const extendida = await aplicarRevisionConMemoria(result, itemId, decisiones, memoria, fecha, aprendizaje);
  exigir(json({ result, memoria, decisiones }) === entrada, "la revisión con segunda pasada modificó su entrada");

  const { automaticasExtra, atribuciones, aprendidos, pasada } = extendida;
  exigir(pasada !== "fallida", "la segunda pasada falló; la medición no es válida");
  exigir(pasada === "completa" || !automaticasExtra.length, "una pasada omitida aportó conciliaciones");
  comprobarIntegridad(control.result, "en el control");
  comprobarIntegridad(extendida.result, "tras la segunda pasada");
  exigir(json(extendida.memoria) === json(control.memoria) && json(aprendidos) === json(control.aprendidos), "la segunda pasada cambió lo aprendido");
  exigir(mismas(extendida.result.txnIdsRevisados ?? [], control.result.txnIdsRevisados ?? []), "los movimientos decididos no coinciden con los del control");
  exigir(
    mismas(extendida.result.matches, [...control.result.matches, ...automaticasExtra]),
    "las conciliaciones nuevas no corresponden a automaticasExtra",
  );

  exigir(mismas(Object.keys(atribuciones), automaticasExtra.map((m) => m.txnId)), "atribución ausente o sobrante");
  for (const m of automaticasExtra) {
    const alias: AliasAprendido = atribuciones[m.txnId];
    const txn = result.txns.find((t) => t.id === m.txnId)!;
    const valida =
      aprendidos.some((a) => json(a) === json(alias)) &&
      coincide(alias, txn.descripcion) &&
      m.eventIds.every((id) => result.events.find((ev) => ev.id === id)!.contraparteRfc === alias.rfc);
    exigir(valida, `atribución incorrecta para ${m.txnId}`);
  }
  return { control: control.result, extendida };
}

async function medirMes(brazo: Modalidad, ds: SampleDataset, previa: MemoriaAlias, sinMemoria: ReconciliationResult | undefined, aprendizaje?: PoliticaAprendizaje) {
  const inicial = await runPipeline(ds.cfdiFiles, { ...ds.bankCsv, kind: "csv" }, brazo === "sin-memoria" ? {} : { memoria: previa });
  comprobarIntegridad(inicial, "al iniciar");

  const verdaderos = new Set(ds.truth.findings.map((f) => `${f.code}:${f.ref}`));
  const retiradas = new Set<string>();
  const nuevas = new Set<string>();
  const extras: Match[] = [];
  const humanas: Match[] = [];
  const decididos: DecisionHumana[] = [];
  const pasadas = { omitida: 0, completa: 0, fallida: 0 };
  let gruposAtendidos = 0;
  let result = inicial;
  let memoria = previa;

  // Siempre el primer grupo de la cola vigente: una confirmación puede retirar o reducir los demás.
  while (result.review.length) {
    const [item] = result.review;
    const decisiones = decisionesDelOraculo(item, result, ds);
    const fecha = `${ds.periodo}-28`;
    let control: ReconciliationResult;
    let siguiente: ReconciliationResult;
    if (brazo === "inmediata") {
      const paso = await confirmarConControl(result, item.id, decisiones, memoria, fecha, aprendizaje);
      ({ control } = paso);
      ({ result: siguiente, memoria } = paso.extendida);
      extras.push(...paso.extendida.automaticasExtra);
      pasadas[paso.extendida.pasada]++;
      const [sin, con] = [clavesDeHallazgos(control.findings, ds), clavesDeHallazgos(siguiente.findings, ds)];
      menos(sin, con).forEach((clave) => retiradas.add(clave));
      menos(con, sin).forEach((clave) => nuevas.add(clave));
      const aciertosDe = (r: ReconciliationResult) => evaluate(r, ds).conciliacion.tp;
      const aportados = evaluate({ ...siguiente, matches: paso.extendida.automaticasExtra }, ds).conciliacion.tp;
      exigir(aciertosDe(siguiente) - aciertosDe(control) === aportados, "los aciertos adicionales no explican la diferencia con el control");
    } else {
      ({ result: control, memoria } = aplicarRevision(result, item.id, decisiones, memoria, fecha, aprendizaje));
      comprobarIntegridad(control, "tras la revisión");
      siguiente = control;
    }

    // Lo que cambia en el control es exactamente lo que respondió la persona.
    const previas = new Set(result.matches.map(json));
    const confirmadas = control.matches.filter((m) => !previas.has(json(m)));
    const respuesta = ({ txnId, eventIds }: DecisionHumana) => ({ txnId, eventIds });
    exigir(
      confirmadas.length + result.matches.length === control.matches.length &&
      mismas(confirmadas.map(respuesta), decisiones.filter((d) => d.eventIds.length).map(respuesta)),
      `las conciliaciones de ${item.id} no corresponden a la decisión de la persona`,
    );
    humanas.push(...confirmadas);

    // Cada paso cierra al menos un movimiento y ninguno vuelve a la cola: así el ciclo siempre termina.
    const cerrados = new Set([...decididos, ...decisiones].map((d) => d.txnId));
    exigir(cerrados.size === decididos.length + decisiones.length && decisiones.length > 0, `el grupo ${item.id} no aporta decisiones nuevas`);
    const atascado = siguiente.review.find((grupo) => grupo.txnIds.some((id) => cerrados.has(id)));
    exigir(!atascado, `sin progreso: el grupo ${atascado?.id} sigue en revisión después de decidirlo`);
    decididos.push(...decisiones);
    gruposAtendidos++;
    result = siguiente;
  }

  const origenes = { iniciales: inicial.matches, humanas, segundaPasada: extras };
  exigir(mismas(result.matches, Object.values(origenes).flat()), "los orígenes se solapan o no suman el resultado final");
  const puntuar = (matches: Match[]) => evaluate({ ...result, matches }, ds).conciliacion;
  const contar = (campo: "tp" | "fp"): PorOrigen => ({
    iniciales: puntuar(inicial.matches)[campo],
    humanas: puntuar(humanas)[campo],
    segundaPasada: puntuar(extras)[campo],
  });

  const antes = evaluate(inicial, ds);
  const despues = evaluate(result, ds);
  const deReferencia = new Set((sinMemoria ?? inicial).matches.filter((m) => puntuar([m]).tp).map((m) => m.txnId));
  const run = {
    grupos: inicial.review.length,
    movimientos: inicial.review.reduce((total, item) => total + item.txnIds.length, 0),
    porAlias: inicial.matches.filter((m) => m.razones.some((razon) => razon.startsWith("contraparte reconocida por un alias aprendido"))).length,
    aliasAlIniciar: previa.alias.length,
    aliasEnMemoria: brazo === "sin-memoria" ? 0 : memoria.alias.length,
    antes,
    despues,
    esperadas: Object.keys(ds.truth.matches).length,
    aciertos: {
      ...contar("tp"),
      porMemoriaPrevia: inicial.matches.filter((m) => !deReferencia.has(m.txnId) && puntuar([m]).tp).length,
      finales: despues.conciliacion.tp,
    },
    falsas: contar("fp"),
    confirmacionesHumanas: decididos.length,
    confirmacionesNegativas: decididos.filter((d) => !d.eventIds.length).length,
    gruposAtendidos,
    automaticasExtra: extras.length,
    pasadas,
    alertasRetiradas: retiradas.size,
    falsosPositivosRetirados: [...retiradas].filter((clave) => !verdaderos.has(clave)).length,
    verdaderasRetiradas: [...retiradas].filter((clave) => verdaderos.has(clave)).length,
    alertasNuevas: nuevas.size,
    falsosPositivosNuevos: [...nuevas].filter((clave) => !verdaderos.has(clave)).length,
  };
  return { run, inicial, memoria };
}

export function validarSemillas(semillas: number[]): number[] {
  if (!semillas.length || !semillas.every(Number.isSafeInteger) || new Set(semillas).size !== semillas.length)
    throw new Error("Las semillas deben ser enteros distintos, separados por comas");
  return semillas;
}

/**
 * Lanza un error con modalidad, semilla y mes si alguna ejecución no es íntegra: sus métricas no serían válidas.
 * Sin `aprendizaje` mide el comportamiento histórico, que aprende todo lo que se confirma.
 */
export async function medirMemoria(
  { semillas = [1, 2, 3], meses = 3, aprendizaje }: { semillas?: number[]; meses?: number; aprendizaje?: PoliticaAprendizaje } = {},
): Promise<RunComparado[]> {
  const runs: RunComparado[] = [];
  for (const seed of validarSemillas(semillas)) {
    const datasets = buildRecurringMonths({ seed, meses });
    const documentos = json(datasets);
    const sinMemoria: ReconciliationResult[] = [];
    for (const brazo of MODALIDADES) {
      let memoria = MEMORIA_VACIA;
      let guardada = json({ ...MEMORIA_VACIA, alias: [] });
      for (const [i, ds] of datasets.entries()) {
        const mes = i + 1;
        try {
          exigir(json(memoria) === guardada, "la memoria inicial no es la que dejó esta modalidad en el mes anterior");
          const medido = await medirMes(brazo, ds, memoria, sinMemoria[i], aprendizaje);
          if (brazo === "sin-memoria") sinMemoria.push(medido.inicial);
          const estado = ({ matches, review, findings }: ReconciliationResult) => json({ matches, review, findings });
          exigir(mes > 1 || estado(medido.inicial) === estado(sinMemoria[0]), "el estado inicial del primer mes difiere del de sin-memoria");
          exigir(json(datasets) === documentos, "la medición modificó los documentos de entrada");
          if (brazo !== "sin-memoria") {
            memoria = medido.memoria;
            guardada = json(memoria);
          }
          runs.push({ seed, brazo, mes, periodo: ds.periodo, ...medido.run });
        } catch (error) {
          throw new Error(`${brazo} s${seed} mes ${mes}: ${error instanceof Error ? error.message : error}`, { cause: error });
        }
      }
    }
  }
  return runs;
}

/** Proporción con sus conteos. `valor` es null si el denominador es cero: no hay nada que medir. */
export interface Proporcion {
  numerador: number;
  denominador: number;
  valor: number | null;
}

export const proporcion = (numerador: number, denominador: number): Proporcion =>
  ({ numerador, denominador, valor: denominador ? numerador / denominador : null });

/** Suma los conteos de varias ejecuciones y solo entonces calcula las proporciones. */
export function agregar(runs: RunComparado[]) {
  const suma = (valor: (r: RunComparado) => number) => runs.reduce((total, r) => total + valor(r), 0);
  const porOrigen = (campo: "aciertos" | "falsas"): PorOrigen => ({
    iniciales: suma((r) => r[campo].iniciales),
    humanas: suma((r) => r[campo].humanas),
    segundaPasada: suma((r) => r[campo].segundaPasada),
  });
  const esperadas = suma((r) => r.esperadas);
  const aciertos = { ...porOrigen("aciertos"), porMemoriaPrevia: suma((r) => r.aciertos.porMemoriaPrevia), finales: suma((r) => r.aciertos.finales) };
  const falsas = { ...porOrigen("falsas"), finales: suma((r) => r.despues.conciliacion.fp) };
  const calidad = (tp: number, fp: number) => ({ precision: proporcion(tp, tp + fp), cobertura: proporcion(tp, esperadas) });
  const hallazgos = (etapa: "antes" | "despues") => {
    const [tp, fp, fn] = (["tp", "fp", "fn"] as const).map((campo) => suma((r) => r[etapa].hallazgos[campo]));
    return { precision: proporcion(tp, tp + fp), cobertura: proporcion(tp, tp + fn), falsos: fp, faltantes: fn };
  };
  return {
    ejecuciones: runs.length,
    esperadas,
    aciertos,
    falsas,
    /** Solo reglas y memoria previa, antes de cualquier decisión humana. */
    autonomaInicial: calidad(aciertos.iniciales, falsas.iniciales),
    /** Sin contar las respuestas de la persona, aunque la pasada depende de que haya confirmado algo. */
    autonomaConSegundaPasada: calidad(aciertos.iniciales + aciertos.segundaPasada, falsas.iniciales + falsas.segundaPasada),
    /** Incluye las respuestas de la persona simulada. */
    finalCombinada: calidad(aciertos.finales, falsas.finales),
    hallazgosAntes: hallazgos("antes"),
    hallazgosDespues: hallazgos("despues"),
    gruposIniciales: suma((r) => r.grupos),
    confirmacionesHumanas: suma((r) => r.confirmacionesHumanas),
    confirmacionesNegativas: suma((r) => r.confirmacionesNegativas),
    gruposAtendidos: suma((r) => r.gruposAtendidos),
    automaticasExtra: suma((r) => r.automaticasExtra),
    alertasRetiradas: suma((r) => r.alertasRetiradas),
    falsosPositivosRetirados: suma((r) => r.falsosPositivosRetirados),
    verdaderasRetiradas: suma((r) => r.verdaderasRetiradas),
    alertasNuevas: suma((r) => r.alertasNuevas),
    idsInventados: suma((r) => r.despues.idsInventados),
  };
}

function comparar(runs: RunComparado[], base: Modalidad, variante: Modalidad) {
  const [a, b] = [base, variante].map((brazo) => agregar(runs.filter((r) => r.brazo === brazo)));
  /** `reduccion.numerador` es la reducción absoluta; `denominador`, el valor de la base. */
  const reduccion = (antes: number, despues: number) => ({ base: antes, variante: despues, reduccion: proporcion(antes - despues, antes) });
  return {
    base,
    variante,
    decisionesHumanas: reduccion(a.confirmacionesHumanas, b.confirmacionesHumanas),
    gruposAtendidos: reduccion(a.gruposAtendidos, b.gruposAtendidos),
    alertasFalsasFinales: reduccion(a.hallazgosDespues.falsos, b.hallazgosDespues.falsos),
    aciertosInicialesAdicionales: b.aciertos.iniciales - a.aciertos.iniciales,
    aciertosFinalesAdicionales: b.aciertos.finales - a.aciertos.finales,
  };
}

export function construirComparativa(runs: RunComparado[], { semillas, meses, fecha }: { semillas: number[]; meses: number; fecha: string }) {
  return {
    version: 2 as const,
    /** Único dato que cambia entre dos ejecuciones iguales. */
    fecha,
    generador: "src/lib/recurrente.ts",
    semillas,
    meses,
    resumen: {
      porBrazo: MODALIDADES.map((brazo) => ({ brazo, ...agregar(runs.filter((r) => r.brazo === brazo)) })),
      porMes: MODALIDADES.flatMap((brazo) => Array.from({ length: meses }, (_, i) => ({
        brazo,
        mes: i + 1,
        ...agregar(runs.filter((r) => r.brazo === brazo && r.mes === i + 1)),
      }))),
      contribuciones: {
        memoriaEntreMeses: comparar(runs, "sin-memoria", "entre-meses"),
        segundaPasada: comparar(runs, "entre-meses", "inmediata"),
        conjunta: comparar(runs, "sin-memoria", "inmediata"),
      },
    },
    runs,
  };
}

/** Violaciones de los invariantes, cada una con su modalidad, semilla y mes. Vacío si todo se cumple. */
export function verificarComparativa(runs: RunComparado[], { semillas, meses }: { semillas: number[]; meses: number }): string[] {
  const errores: string[] = [];
  const clave = (brazo: string, seed: number, mes: number) => `${brazo} s${seed} mes ${mes}`;
  const porClave = new Map(runs.map((r) => [clave(r.brazo, r.seed, r.mes), r]));
  if (porClave.size !== runs.length) errores.push("hay ejecuciones repetidas");
  for (const seed of semillas) for (const brazo of MODALIDADES) for (let mes = 1; mes <= meses; mes++)
    if (!porClave.has(clave(brazo, seed, mes))) errores.push(`${clave(brazo, seed, mes)}: falta la ejecución`);

  for (const r of runs) {
    const etiqueta = clave(r.brazo, r.seed, r.mes);
    const falla = (condicion: boolean, mensaje: string) => { if (condicion) errores.push(`${etiqueta}: ${mensaje}`); };
    for (const etapa of ["antes", "despues"] as const) {
      const { conciliacion, idsInventados } = r[etapa];
      falla(conciliacion.fp > 0, `${conciliacion.fp} conciliación(es) falsa(s) en ${etapa}`);
      falla(idsInventados > 0, `${idsInventados} referencia(s) inventada(s) en ${etapa}`);
    }
    const { iniciales, humanas, segundaPasada, finales } = r.aciertos;
    falla(iniciales + humanas + segundaPasada !== finales, "los aciertos por origen no suman los finales");
    falla(r.despues.hallazgos.fn > r.antes.hallazgos.fn, "la revisión perdió hallazgos verdaderos");
    falla(r.verdaderasRetiradas > 0, `la segunda pasada retiró ${r.verdaderasRetiradas} hallazgo(s) verdadero(s)`);
    falla(r.falsosPositivosNuevos > 0, `la segunda pasada agregó ${r.falsosPositivosNuevos} alerta(s) falsa(s)`);
    falla(r.pasadas.fallida > 0, "la segunda pasada falló");
    falla(r.brazo !== "inmediata" && r.automaticasExtra + r.alertasRetiradas > 0, "atribuye efectos a una segunda pasada que no usa");
    falla(r.mes === 1 && r.aliasAlIniciar > 0, "el primer mes empezó con alias en memoria");
    falla(r.brazo === "sin-memoria" && r.aliasAlIniciar + r.aliasEnMemoria + r.porAlias > 0, "usó o conservó alias");

    const base = porClave.get(clave("sin-memoria", r.seed, r.mes));
    if (base && r !== base) {
      falla(r.aciertos.iniciales < base.aciertos.iniciales, "la memoria redujo los aciertos iniciales");
      falla(r.grupos > base.grupos, "la memoria aumentó los grupos en revisión");
      falla(r.antes.hallazgos.fp > base.antes.hallazgos.fp, "la memoria aumentó las alertas falsas");
      falla(r.antes.hallazgos.fn > base.antes.hallazgos.fn, "la memoria ocultó hallazgos verdaderos");
      falla(r.aciertos.iniciales - base.aciertos.iniciales !== r.aciertos.porMemoriaPrevia, "los aciertos por memoria previa no explican la diferencia con sin-memoria");
    }
    const mensual = porClave.get(clave("entre-meses", r.seed, r.mes));
    if (mensual && r.brazo === "inmediata") {
      falla(r.aciertos.finales < mensual.aciertos.finales, "la segunda pasada redujo los aciertos finales");
      // En el primer mes ambas parten de cero: entre-meses es el control del mes completo.
      if (r.mes === 1) {
        falla(r.aciertos.finales - mensual.aciertos.finales !== segundaPasada, "los aciertos de la segunda pasada no explican la diferencia con entre-meses");
        falla(
          mensual.despues.hallazgos.fp - r.despues.hallazgos.fp !== r.falsosPositivosRetirados - r.falsosPositivosNuevos,
          "las alertas falsas retiradas no explican la diferencia con entre-meses",
        );
      }
    }
  }
  return errores;
}
