// Cálculos del informe comparativo. Funciones puras: reciben registros ya validados y suman conteos antes de calcular
// cualquier proporción. Un dato que falta se cuenta como faltante; nunca se sustituye por cero.

import type { EvalReportActual, Tasa } from "../src/lib/evaluate";
import { esFallo } from "../src/lib/traza-resolutor";
import type { Caso } from "./casos-comparativa";
import { aciertosDe, type EstadoCorrida, type Registro } from "./comparativa";
import type { RegistroControl } from "./control-determinista";
import type { Modalidad, RunComparado } from "./memoria-comparada";

const sumar = (ns: number[]) => ns.reduce((a, b) => a + b, 0);
export const tasa = (numerador: number, denominador: number): Tasa => ({ numerador, denominador, valor: denominador ? numerador / denominador : null });
const acumular = (listas: Record<string, number>[]) => {
  const total: Record<string, number> = {};
  for (const l of listas) for (const [k, n] of Object.entries(l)) total[k] = (total[k] ?? 0) + n;
  return total;
};

/** Suma de los valores conocidos, con cuántos hay de los que debería haber. */
export interface Suma {
  total: number;
  conocidos: number;
  esperados: number;
}
export function sumarConocidos(valores: (number | null)[]): Suma {
  const conocidos = valores.filter((v): v is number => v !== null);
  return { total: sumar(conocidos), conocidos: conocidos.length, esperados: valores.length };
}

// ---------------------------------------------------------------------------
// Calidad
// ---------------------------------------------------------------------------

export interface Conteo {
  tp: number;
  fp: number;
  fn: number;
  precision: Tasa;
  cobertura: Tasa;
}
const conteo = (reportes: EvalReportActual[], campo: "conciliacion" | "hallazgos"): Conteo => {
  const [tp, fp, fn] = (["tp", "fp", "fn"] as const).map((k) => sumar(reportes.map((r) => r[campo][k])));
  return { tp, fp, fn, precision: tasa(tp, tp + fp), cobertura: tasa(tp, tp + fn) };
};

export function resumirCalidad(reportes: EvalReportActual[]) {
  return {
    casos: reportes.length,
    conciliacion: conteo(reportes, "conciliacion"),
    hallazgos: conteo(reportes, "hallazgos"),
    idsInventados: sumar(reportes.map((r) => r.idsInventados)),
    grupos: sumar(reportes.map((r) => r.enRevision)),
    movimientos: sumarConocidos(reportes.map((r) => r.movimientosEnRevision)),
  };
}
export type Calidad = ReturnType<typeof resumirCalidad>;

// ---------------------------------------------------------------------------
// Fiabilidad y recursos
// ---------------------------------------------------------------------------

/** Todo sobre los casos planeados: una corrida que falló o se omitió no desaparece. */
export function resumirFiabilidad(runs: Registro[], planeados: number) {
  const estados: Record<EstadoCorrida, number> = { completa: 0, "sin-consulta": 0, degradada: 0, error: 0, omitida: 0 };
  for (const r of runs) estados[r.estado]++;
  const intentados = runs.filter((r) => r.estado !== "omitida");
  const trazas = intentados.flatMap((r) => r.resolutor ?? []);
  const propuesta = (campo: "descartadas" | "entregadas" | "aceptadas" | "rechazadas") => sumar(trazas.map((t) => t.propuestas[campo]));
  return {
    planeados,
    estados,
    intentados: intentados.length,
    /** Terminó sin ningún empate perdido por un fallo. */
    finalizacion: tasa(estados.completa + estados["sin-consulta"], planeados),
    conResultado: tasa(estados.completa + estados["sin-consulta"] + estados.degradada, planeados),
    omisiones: acumular(runs.filter((r) => r.estado === "omitida").map((r) => ({ [r.motivo!]: 1 }))),
    errores: acumular(runs.filter((r) => r.estado === "error").map((r) => ({ [r.motivo!]: 1 }))),
    empates: trazas.length
      ? {
          investigables: sumar(trazas.map((t) => t.empates.investigables)),
          investigados: sumar(trazas.map((t) => t.empates.investigados)),
          abstenciones: sumar(trazas.map((t) => t.abstenciones)),
          fallos: acumular(intentados.map((r) => r.fallos as Record<string, number>)),
          propuestas: {
            emitidas: sumarConocidos(trazas.map((t) => t.propuestas.emitidas ?? (t.grupos.some((g) => g.propuestas) ? null : 0))),
            descartadas: propuesta("descartadas"),
            entregadas: propuesta("entregadas"),
            aceptadas: propuesta("aceptadas"),
            rechazadas: propuesta("rechazadas"),
          },
        }
      : null,
  };
}
export type Fiabilidad = ReturnType<typeof resumirFiabilidad>;

/** Incluye las corridas degradadas y las que terminaron en error: también consumieron. */
export function resumirRecursos(runs: Registro[]) {
  const rs = runs.filter((r) => r.estado !== "omitida");
  // Con consumo parcial, los tokens informados son un mínimo y no el dato.
  const tokensDe = (r: Registro, campo: "entrada" | "salida") => (r.tokens && r.consumo !== "parcial" ? r.tokens[campo] : null);
  return {
    corridas: rs.length,
    duracionMs: sumarConocidos(rs.map((r) => r.duracionMs)),
    maximaMs: Math.max(0, ...rs.map((r) => r.duracionMs ?? 0)),
    esperaMs: sumarConocidos(rs.map((r) => r.esperaMs)),
    peticiones: sumarConocidos(rs.map((r) => r.peticiones?.total ?? null)),
    entrada: sumarConocidos(rs.map((r) => tokensDe(r, "entrada"))),
    salida: sumarConocidos(rs.map((r) => tokensDe(r, "salida"))),
    costoUsd: sumarConocidos(rs.map((r) => r.costoUsd)),
    herramientas: { usos: acumular(rs.map((r) => r.herramientas ?? {})), corridasSinDato: rs.filter((r) => !r.herramientas).length },
  };
}
export type Recursos = ReturnType<typeof resumirRecursos>;

// ---------------------------------------------------------------------------
// Abstención
// ---------------------------------------------------------------------------

type Etiquetado = NonNullable<EvalReportActual["decisiones"]>["movimientos"][number];

/**
 * Los movimientos etiquetados de los casos intentados, repartidos sin solaparse. Un movimiento que quedó sin asignar
 * porque la investigación falló no es una abstención, y una corrida sin resultado sigue en el denominador.
 */
export function resumirAbstencion(pares: { caso: Caso; reporte: EvalReportActual | null }[]) {
  const etiquetas = pares.flatMap(({ caso }) => Object.values(caso.oraculo.etiquetas ?? {}));
  const conocidos = pares.flatMap(({ reporte }) => reporte?.decisiones?.movimientos ?? []);
  const de = (evidencia: Etiquetado["evidencia"]) => conocidos.filter((m) => m.evidencia === evidencia);
  const [ambiguos, claros] = [de("ambiguo"), de("con-evidencia")];
  const totalAmbiguos = etiquetas.filter((e) => e === "ambiguo").length;
  const totalClaros = etiquetas.length - totalAmbiguos;
  const cuenta = (ms: Etiquetado[], cumple: (m: Etiquetado) => boolean) => ms.filter(cumple).length;
  const porFallo = (m: Etiquetado) => m.destino !== "asignado" && esFallo(m.investigacion?.estado);
  const abstenidos = ambiguos.filter((m) => m.destino !== "asignado" && !porFallo(m));
  return {
    ambiguos: totalAmbiguos,
    abstencion: tasa(abstenidos.length, totalAmbiguos),
    revisionExplicita: cuenta(abstenidos, (m) => m.destino === "en-revision"),
    omisionSinRevision: cuenta(abstenidos, (m) => m.destino === "sin-revision"),
    sinAsignarPorFallo: cuenta(ambiguos, porFallo),
    asignacionSinEvidencia: tasa(cuenta(ambiguos, (m) => m.destino === "asignado"), totalAmbiguos),
    aciertosSinEvidencia: cuenta(ambiguos, (m) => m.contable === "correcta"),
    sinResultado: totalAmbiguos - ambiguos.length,
    coberturaConEvidencia: tasa(cuenta(claros, (m) => m.contable === "correcta"), totalClaros),
  };
}
export type Abstencion = ReturnType<typeof resumirAbstencion>;

// ---------------------------------------------------------------------------
// Comparaciones
// ---------------------------------------------------------------------------

/** Resultado de un sistema en un caso, venga de un modo o del control. `falta` dice por qué no hay informe. */
export interface Resultado {
  huella: string;
  reporte: EvalReportActual | null;
  falta: string | null;
  degradada: boolean;
}
export const deRegistro = (r: Registro): Resultado => ({ huella: r.huella, reporte: r.reporte, falta: r.reporte ? null : `${r.estado}:${r.motivo}`, degradada: r.estado === "degradada" });
export const deControl = ({ huella, reporte }: RegistroControl): Resultado => ({ huella, reporte, falta: null, degradada: false });

/** `variante` frente a `base`, solo en los casos en que ambos tienen informe. Se emparejan por huella. */
export function comparar(casos: Caso[], base: Resultado[], variante: Resultado[]) {
  const buscar = (rs: Resultado[], caso: Caso) => rs.find((r) => r.huella === caso.huella) ?? { huella: caso.huella, reporte: null, falta: "ausente:", degradada: false };
  const pares = casos.map((caso) => ({ caso, base: buscar(base, caso), variante: buscar(variante, caso) }));
  const comunes = pares.flatMap(({ caso, base: a, variante: b }) => (a.reporte && b.reporte ? [{ caso, a: a.reporte, b: b.reporte, degradada: a.degradada || b.degradada }] : []));
  const asociaciones = { ambas: 0, soloBase: 0, soloVariante: 0 };
  for (const { caso, a, b } of comunes) {
    const [x, y] = [aciertosDe(a, caso), aciertosDe(b, caso)];
    const ambas = [...x].filter((k) => y.has(k)).length;
    asociaciones.ambas += ambas;
    asociaciones.soloBase += x.size - ambas;
    asociaciones.soloVariante += y.size - ambas;
  }
  return {
    comunes: comunes.map((c) => c.caso.id),
    degradados: comunes.filter((c) => c.degradada).length,
    excluidos: pares.flatMap(({ caso, base: a, variante: b }) =>
      a.reporte && b.reporte ? [] : [{ caso: caso.id, motivos: [...(a.falta ? [{ lado: "base" as const, motivo: a.falta }] : []), ...(b.falta ? [{ lado: "variante" as const, motivo: b.falta }] : [])] }],
    ),
    base: resumirCalidad(comunes.map((c) => c.a)),
    variante: resumirCalidad(comunes.map((c) => c.b)),
    asociaciones,
  };
}
export type Comparacion = ReturnType<typeof comparar>;

/** Diferencia en puntos porcentuales. Null si alguna de las dos no está definida. */
export const puntos = (base: Tasa, variante: Tasa) => (base.valor === null || variante.valor === null ? null : (variante.valor - base.valor) * 100);

// ---------------------------------------------------------------------------
// Memoria entre meses
// ---------------------------------------------------------------------------

const EFECTOS = {
  iniciales: (r: RunComparado) => r.aciertos.iniciales,
  confirmaciones: (r: RunComparado) => r.confirmacionesHumanas,
  grupos: (r: RunComparado) => r.gruposAtendidos,
  extra: (r: RunComparado) => r.automaticasExtra,
  alertasFalsas: (r: RunComparado) => r.despues.hallazgos.fp,
  finales: (r: RunComparado) => r.aciertos.finales,
} as const;
export type Efecto = keyof typeof EFECTOS;

/** Diferencias `variante - base`, emparejando por semilla y mes. Lanza un error si falta una pareja. */
export function emparejarMemoria(runs: RunComparado[], base: Modalidad, variante: Modalidad) {
  const clave = (r: RunComparado) => `s${r.seed} m${r.mes}`;
  const de = (brazo: Modalidad) => new Map(runs.filter((r) => r.brazo === brazo).map((r) => [clave(r), r]));
  const [a, b] = [de(base), de(variante)];
  if (a.size !== b.size || [...a.keys()].some((k) => !b.has(k))) throw new Error(`las modalidades ${base} y ${variante} no cubren las mismas semillas y meses`);
  const pares = [...a].map(([k, x]) => {
    const y = b.get(k)!;
    return { seed: x.seed, mes: x.mes, diferencia: Object.fromEntries(Object.entries(EFECTOS).map(([e, valor]) => [e, valor(y) - valor(x)])) as Record<Efecto, number> };
  });
  const total = (e: Efecto) => sumar(pares.map((p) => p.diferencia[e]));
  return { pares, total: Object.fromEntries((Object.keys(EFECTOS) as Efecto[]).map((e) => [e, total(e)])) as Record<Efecto, number> };
}
