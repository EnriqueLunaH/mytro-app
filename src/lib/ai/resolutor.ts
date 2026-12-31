// Elección del resolutor de empates. Solo para el servidor: depende únicamente de sus variables de entorno.
//   MYTRO_RESOLVER=clasico|strands   (clasico si falta o no se reconoce)
//
// El agente de Strands exige que el proveedor activo sea la API compatible con OpenAI y que su destino esté escrito en
// MYTRO_FALLBACK_BASE_URL. Si no se cumple, no se cambia de proveedor ni de motor: los empates van a revisión.
//
// Este módulo no importa el SDK. `createStrandsDiferido` lo carga con el primer empate por investigar.

import { pick } from "../idioma";
import type { Resolver } from "../reconcile";
import type { EstadisticasResolutor, MotorResolutor, RazonSinMotor, SeleccionMotor } from "../types";
import { destinoValido } from "./compat";
import { compatConfig } from "./index";
import type { OpcionesStrands, TransporteStrands } from "./strands";
import { LlmError, type LlmProvider, type Usage } from "./types";

export function motorSolicitado(): { motor: MotorResolutor; reconocido: boolean } {
  const valor = process.env.MYTRO_RESOLVER?.trim().toLowerCase();
  return { motor: valor === "strands" ? "strands" : "clasico", reconocido: !valor || valor === "clasico" || valor === "strands" };
}

export type RazonTransporte = Extract<RazonSinMotor, "proveedor-incompatible" | "destino-no-explicito" | "destino-invalido">;
export type TransporteResuelto = { ok: true; modelo: string; transporte: TransporteStrands } | { ok: false; razon: RazonTransporte };

/** Modelo y destino con los que Strands puede usar al proveedor activo, o por qué no puede. Nunca elige otro. */
export function transporteStrands(provider: LlmProvider): TransporteResuelto {
  const config = provider.name === "compat" ? compatConfig() : null;
  if (!config) return { ok: false, razon: "proveedor-incompatible" };
  if (!config.explicito) return { ok: false, razon: "destino-no-explicito" };
  if (!destinoValido(config.baseURL)) return { ok: false, razon: "destino-invalido" };
  const { baseURL, apiKey, maxOutputTokens, perfil } = config;
  return { ok: true, modelo: provider.model, transporte: { baseURL, apiKey, maxOutputTokens, perfil } };
}

/** Motor solicitado y si se puede ejecutar. `impedimento`: algo propio de la petición que apaga la IA. */
export function elegirMotor(provider: LlmProvider | null, impedimento?: "ia-omitida" | "cuota"): SeleccionMotor {
  const solicitado = motorSolicitado().motor;
  const no = (razon: RazonSinMotor): SeleccionMotor => ({ solicitado, disponible: null, razon });
  if (impedimento) return no(impedimento);
  if (!provider) return no(process.env.MYTRO_DISABLE_LLM === "1" ? "ia-desactivada" : "sin-proveedor");
  if (solicitado === "strands") {
    const t = transporteStrands(provider);
    if (!t.ok) return no(t.razon);
  }
  return { solicitado, disponible: solicitado };
}

/**
 * `createStrandsResolver` que no carga el SDK hasta que hay un empate por investigar. Una por reporte: los grupos
 * concurrentes comparten la misma inicialización y, con ella, los contadores. `stats()` está vacío si no se inició.
 */
export function createStrandsDiferido(opciones: OpcionesStrands): { resolver: Resolver; usage: () => Usage | undefined; stats: () => EstadisticasResolutor[] } {
  type Factoria = ReturnType<typeof import("./strands").createStrandsResolver>;
  let factoria: Factoria | undefined;
  let carga: Promise<Factoria> | undefined;
  const iniciar = async () => {
    try {
      return (factoria = (await import("./strands")).createStrandsResolver(opciones));
    } catch {
      throw new LlmError(pick(opciones.idioma ?? "es", "no se pudo iniciar el agente de Strands", "the Strands agent could not be started"), "interno");
    }
  };
  /** Posición en las estadísticas de la factoría de cada petición, en el orden en que se hicieron. */
  const posiciones: number[] = [];
  let peticiones = 0;
  return {
    resolver: async (grupo, facturas) => {
      const peticion = peticiones++;
      const lista = await (carga ??= iniciar());
      const respuesta = lista.resolver(grupo, facturas);
      posiciones[peticion] = lista.stats().length - 1;
      return respuesta;
    },
    usage: () => factoria?.usage(),
    stats: () => {
      const grupos = factoria?.stats() ?? [];
      return posiciones.map((i) => grupos[i]);
    },
  };
}
