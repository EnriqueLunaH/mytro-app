// Textos de la etapa de desempate. Salen de los códigos y contadores del reporte, no de sus mensajes, así que siguen al
// idioma de la interfaz aunque cambie después.

import type { EstadoConsumo, InvestigacionGrupo, TraceEvent, TrazaResolutor } from "@/lib/types";
import type { Translate } from "./messages";

const herramientas = (usadas: Record<string, number> | undefined, t: Translate): string[] => {
  const list = Object.entries(usadas ?? {}).filter(([, n]) => n > 0).map(([nombre, n]) => `${nombre} ${n}`).join(", ");
  return list ? [t("resolver.tools", { list })] : [];
};

const deFactura = (f: TrazaResolutor["facturaRelacionada"], t: Translate): string[] => (f ? [t("resolver.related", { n: f.consultas, valid: f.conEvidencia, accepted: f.aceptadas })] : []);

const tokens = (consumo: EstadoConsumo | undefined, n: number | undefined, t: Translate): string[] => {
  if (!consumo) return [];
  // Un consumo «parcial» del que no se conoce ningún token es, para quien lee, desconocido.
  return [consumo === "completo" || consumo === "parcial" ? (n === undefined ? t("resolver.tokens.desconocido") : t(`resolver.tokens.${consumo}`, { n })) : t(`resolver.tokens.${consumo}`)];
};

/** Resumen de la etapa en pocas líneas: motor y alcance, propuestas y consultas. */
export function resumirResolutor(r: TrazaResolutor, llm: TraceEvent["llm"], t: Translate): string[] {
  const { motor, empates, propuestas } = r;
  const ejecutado = motor ? !!motor.efectivo : r.grupos.some((g) => g.propuestas);
  const inicio = !motor
    ? []
    : motor.efectivo
      ? [t("resolver.ran", { engine: t(`resolver.engine.${motor.efectivo}`) })]
      : [t("resolver.notRun", { engine: t(`resolver.engine.${motor.solicitado}`) }) + (motor.razon ? `: ${t(`resolver.reason.${motor.razon}`)}` : "")];
  const alcance = [
    ...(empates.investigables ? [t("resolver.investigated", { n: empates.investigados, total: empates.investigables })] : []),
    ...(empates.soloPersona ? [t("resolver.humanOnly", { n: empates.soloPersona })] : []),
  ];
  const lineas = [[...inicio, ...(r.modelo ? [r.modelo] : []), ...alcance]];
  if (ejecutado)
    lineas.push(
      [t("resolver.proposals", { accepted: propuestas.aceptadas, rejected: propuestas.rechazadas, discarded: propuestas.descartadas }), t("resolver.abstentions", { n: r.abstenciones }), t("resolver.failures", { n: r.fallos })],
      [...(r.llamadas === undefined ? [] : [t("resolver.calls", { n: r.llamadas })]), ...herramientas(r.herramientas, t), ...deFactura(r.facturaRelacionada, t), ...tokens(r.consumo, llm && llm.inputTokens + llm.outputTokens, t)],
    );
  return lineas.filter((l) => l.length).map((l) => l.join(" · "));
}

function destinoDePropuestas({ propuestas }: InvestigacionGrupo, t: Translate): string[] {
  if (!propuestas) return [];
  const { descartadas, aceptadas, rechazadas } = propuestas;
  type Descarte = keyof NonNullable<typeof descartadas>;
  type Rechazo = keyof typeof rechazadas;
  return [
    ...(aceptadas ? [t("resolver.accepted", { n: aceptadas })] : []),
    ...(Object.entries(descartadas ?? {}) as [Descarte, number][]).filter(([, n]) => n).map(([motivo, n]) => t(`resolver.discard.${motivo}`, { n })),
    ...(Object.entries(rechazadas) as [Rechazo, number][]).map(([motivo, n]) => t(`resolver.reject.${motivo}`, { n })),
  ];
}

/** Una entrada por empate, en su orden. */
export function describirGrupos(r: TrazaResolutor, t: Translate) {
  return r.grupos.map((g) => ({
    grupo: g.grupo,
    movimientos: g.txnIds.join(", "),
    estado: t(`resolver.state.${g.estado}`),
    detalles: [
      ...destinoDePropuestas(g, t),
      ...(g.llamadas === undefined ? [] : [t("resolver.calls", { n: g.llamadas })]),
      ...herramientas(g.herramientas, t),
      ...deFactura(g.facturaRelacionada, t),
      ...(g.consultasRechazadas ? [t("resolver.toolsRejected", { n: g.consultasRechazadas })] : []),
      ...tokens(g.consumo, g.tokens && g.tokens.entrada + g.tokens.salida, t),
      ...(g.respaldo && g.modelo ? [t("trace.fallback", { model: g.modelo })] : []),
      ...(g.duracionMs === undefined ? [] : [`${g.duracionMs} ${t("unit.ms")}`]),
    ].join(" · "),
  }));
}
