// Etapa de desempate de la traza: resume lo que `reconcile` observó en cada empate. Los contadores salen siempre de
// códigos y números; los textos (en español, traducidos en src/i18n/analysis.ts) solo los describen.

import type { EstadisticasResolutor, EstadoConsumo, EstadoInvestigacion, InvestigacionGrupo, MotivoFallo, RazonSinMotor, SeleccionMotor, TraceEvent, TrazaResolutor } from "./types";

const FALLOS: Record<MotivoFallo, true> = { plazo: true, cancelacion: true, "limite-llamadas": true, "limite-herramientas": true, proveedor: true, esquema: true, interno: true };
export const esFallo = (estado: unknown): estado is MotivoFallo => typeof estado === "string" && Object.hasOwn(FALLOS, estado);

/** Motivo tipado del error de un resolutor. Por forma y no por clase: este módulo también llega al navegador. */
export function falloDe(e: unknown): MotivoFallo {
  const motivo = (e as { motivo?: unknown } | null)?.motivo;
  return esFallo(motivo) ? motivo : "interno";
}

export function estadoConsumo({ llamadas, tokens, llamadasSinConsumo }: EstadisticasResolutor): EstadoConsumo {
  if (llamadas === 0) return "sin-llamadas";
  if (!tokens) return "desconocido";
  return llamadasSinConsumo ? "parcial" : "completo";
}

const suma = (ns: number[]) => ns.reduce((a, b) => a + b, 0);
const valores = (o: object | undefined): number[] => Object.values(o ?? {});
/** Suma un dato de todos los grupos, o undefined si alguno no lo informa. */
const sumaSiConsta = (ns: (number | undefined)[]) => (ns.length && ns.every((n) => n !== undefined) ? suma(ns as number[]) : undefined);

const DISPONIBLE_NO: Record<Exclude<RazonSinMotor, "sin-empates" | "inicializacion">, string> = {
  "ia-omitida": "Se pidió conciliar sin IA",
  "ia-desactivada": "IA desactivada en el servidor",
  "sin-proveedor": "IA no configurada",
  cuota: "Se alcanzó el límite de uso de IA",
  "proveedor-incompatible": "El agente de Strands no se ejecutó porque el proveedor de IA activo no es compatible",
  "destino-no-explicito": "El agente de Strands no se ejecutó porque falta indicar su destino",
  "destino-invalido": "El agente de Strands no se ejecutó porque su destino no es válido",
};

interface Reconciliacion {
  stats: { resueltosIa: number; rechazadasIa: number };
  investigaciones: InvestigacionGrupo[];
  resolucionMs: number;
}

/** `conStats`: el resolutor informa lo que observa, así que un grupo consultado sin esos datos nunca llegó a iniciarse. */
export function etapaResolutor(
  { stats, investigaciones: grupos, resolucionMs }: Reconciliacion,
  { motor, usage, conStats, modelo }: { motor?: SeleccionMotor; usage: TraceEvent["llm"]; conStats: boolean; modelo?: string | null },
): TraceEvent {
  const contar = (...estados: EstadoInvestigacion[]) => grupos.filter((g) => estados.includes(g.estado)).length;
  const soloPersona = contar("no-elegible");
  const investigables = grupos.length - soloPersona;
  const consultados = grupos.filter((g) => g.propuestas);
  const iniciados = conStats ? consultados.filter((g) => g.propuestas!.descartadas) : consultados;
  const abstenciones = contar("abstencion");
  const fallos = consultados.filter((g) => esFallo(g.estado)).length;
  const descartadas = suma(consultados.flatMap((g) => valores(g.propuestas!.descartadas)));

  const consumos = new Set(iniciados.map((g) => g.consumo).filter((c) => c !== "sin-llamadas"));
  const consumo: EstadoConsumo | undefined = !consumos.size
    ? "sin-llamadas"
    : consumos.has(undefined)
      ? usage && (fallos ? "parcial" : "completo")
      : consumos.size === 1
        ? [...consumos][0]
        : "parcial";
  const herramientas = sumarHerramientas(iniciados);
  const deFactura = iniciados.flatMap((g) => g.facturaRelacionada ?? []);
  const razon: RazonSinMotor | undefined = iniciados.length ? undefined : consultados.length ? "inicializacion" : (motor?.razon ?? (investigables ? undefined : "sin-empates"));
  const usado = iniciados.length ? (usage?.model ?? iniciados.find((g) => g.modelo)?.modelo ?? modelo ?? undefined) : undefined;

  const resolutor: TrazaResolutor = {
    ...(motor ? { motor: { solicitado: motor.solicitado, disponible: motor.disponible, efectivo: iniciados.length ? motor.disponible : null, ...(razon ? { razon } : {}) } } : {}),
    ...(usado ? { modelo: usado } : {}),
    empates: { investigables, investigados: iniciados.filter((g) => g.llamadas !== 0).length, soloPersona },
    abstenciones,
    fallos,
    propuestas: {
      emitidas: sumaSiConsta(consultados.map((g) => g.propuestas!.emitidas)),
      descartadas,
      entregadas: suma(consultados.map((g) => g.propuestas!.entregadas)),
      aceptadas: stats.resueltosIa,
      rechazadas: stats.rechazadasIa,
    },
    llamadas: sumaSiConsta(iniciados.map((g) => g.llamadas)),
    ...(herramientas ? { herramientas } : {}),
    ...(deFactura.length
      ? { facturaRelacionada: { consultas: suma(deFactura.map((f) => f.consultas)), conEvidencia: suma(deFactura.map((f) => f.conEvidencia)), aceptadas: suma(deFactura.map((f) => f.aceptadas)) } }
      : {}),
    ...(consumo ? { consumo } : {}),
    grupos,
  };

  const evento = { agent: "Resolutor IA", step: "Desempatar candidatos", resolutor } as const;
  if (!consultados.length) {
    const causa = DISPONIBLE_NO[(motor?.razon ?? "sin-proveedor") as keyof typeof DISPONIBLE_NO];
    const reservados = soloPersona ? `; ${soloPersona} solo los puede decidir una persona` : "";
    return { ...evento, ms: 0, status: "omitido", detail: investigables ? `${causa}: los empates se enviaron a revisión humana` : `No hubo empates por investigar${reservados}` };
  }
  const partes = [
    `${stats.resueltosIa} decisión(es) aceptada(s) con confianza ≥ 75 % y evidencia en los datos, ${stats.rechazadasIa} rechazada(s)`,
    ...(descartadas ? [`${descartadas} propuesta(s) descartada(s) antes de llegar al verificador`] : []),
    ...(abstenciones ? [`${abstenciones} abstención(es): la IA respondió sin proponer`] : []),
    ...(fallos ? [`${fallos} empate(s) sin terminar por un fallo`] : []),
  ];
  return {
    ...evento,
    ms: Math.round(resolucionMs),
    // Contestó el respaldo: el principal falló, aunque el resultado sea bueno.
    status: fallos || usage?.fallback || grupos.some((g) => g.respaldo) ? "aviso" : "ok",
    detail: partes.join("; "),
    ...(usage && consumo !== "desconocido" ? { llm: usage } : {}),
    ...(consumo === "parcial" ? { consumoParcial: true as const } : {}),
  };
}

function sumarHerramientas(grupos: InvestigacionGrupo[]): Record<string, number> | undefined {
  if (!grupos.some((g) => g.herramientas)) return undefined;
  const total: Record<string, number> = {};
  for (const g of grupos) for (const [nombre, n] of Object.entries(g.herramientas ?? {})) total[nombre] = (total[nombre] ?? 0) + n;
  return total;
}
