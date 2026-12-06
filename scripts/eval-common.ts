// Piezas compartidas por `npm run eval` (dataset pequeño hecho a mano) y
// `npm run eval:dificil` (meses generados con semilla).

import { existsSync } from "node:fs";
import { loadEnvFile } from "node:process";
import type { LlmProvider } from "../src/lib/ai";
import { getProvider } from "../src/lib/llm";

// tsx no carga .env.local (Next.js sí): lo cargamos aquí, sin pisar variables ya definidas.
export function loadEnv() {
  for (const f of [".env.local", ".env"]) if (existsSync(f)) loadEnvFile(f);
}

/** USD por millón de tokens (entrada, salida). Gemini en la capa gratis no cobra: costo 0. */
const PRICES: Record<string, [number, number]> = { "claude-opus-5-5": [4, 20], "claude-sonnet-5-5": [2, 10], "claude-haiku-5-5": [0.1, 0.5] };

/** Estimado con precios de lista; no incluye reintentos del SDK. */
export function cost(provider: LlmProvider, t: { input: number; output: number }): number | undefined {
  if (provider.name === "gemini" && process.env.MYTRO_GEMINI_PAID !== "1") return 0;
  const p = PRICES[provider.model];
  return p ? Math.round(((t.input * p[0] + t.output * p[1]) / 1e6) * 10_000) / 10_000 : undefined;
}

/**
 * Proveedores a medir. MYTRO_EVAL_MODELS (lista separada por comas) mide varios modelos del
 * proveedor activo en una sola corrida; si no, se mide el modelo configurado.
 */
export function providersToMeasure(): LlmProvider[] {
  // Cada corrida mide un solo modelo: sin respaldo, para no mezclar respuestas de dos modelos.
  // Para medir Qwen (Groq u Ollama), MYTRO_PROVIDER=compat.
  process.env.MYTRO_FALLBACK = "0";
  const base = getProvider();
  const models = process.env.MYTRO_EVAL_MODELS?.split(",")
    .map((m) => m.trim())
    .filter(Boolean);
  if (!base || !models?.length) return base ? [base] : [];
  const envVar = base.name === "gemini" ? "MYTRO_GEMINI_MODEL" : base.name === "compat" ? "MYTRO_FALLBACK_MODEL" : "MYTRO_MODEL";
  return models.map((m) => {
    process.env[envVar] = m;
    return getProvider()!;
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Para medir con un límite de tokens por minuto bajo (la capa gratis de Groq da 8,000): ante un
 * 429 espera y reintenta, en vez de dejar la corrida "sin medir". Solo en las evaluaciones; la
 * app sigue sin esperar porque en una petición real el tiempo es del usuario. `waitedMs` dice
 * cuánto se esperó, para que una corrida que esperó no cuente en el tiempo promedio del modelo.
 */
export function patient(provider: LlmProvider, waitMs = 20_000, retries = 4): LlmProvider & { waitedMs: () => number } {
  let waited = 0;
  return {
    ...provider,
    waitedMs: () => waited,
    async generate(req) {
      for (let i = 0; ; i++) {
        try {
          return await provider.generate(req);
        } catch (e) {
          if (i >= retries || !/\b429\b/.test((e as Error).message)) throw e;
          waited += waitMs;
          await sleep(waitMs);
        }
      }
    },
  };
}
