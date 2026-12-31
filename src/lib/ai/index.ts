// Elige el proveedor de IA según la configuración:
//   MYTRO_PROVIDER=gemini|claude|compat  fuerza uno;
//   si no, se usa el que tenga clave (Gemini primero: tiene capa gratis).
//   MYTRO_DISABLE_LLM=1 apaga la IA aunque haya clave.
// Respaldo: con GROQ_API_KEY (o MYTRO_FALLBACK_BASE_URL para Ollama u otra API compatible con
// OpenAI), si el principal falla la petición va a Qwen. MYTRO_FALLBACK=0 lo desactiva.

import { perfilConfigurado } from "./azure";
import { createClaudeProvider } from "./claude";
import { createCompatProvider, esGroq, GROQ_BASE_URL, type CompatOptions } from "./compat";
import { withFallback } from "./fallback";
import { createGeminiProvider } from "./gemini";
import type { LlmProvider } from "./types";

export * from "./types";

// Flash-Lite: en la capa gratis responde en ~1 s; gemini-3.8-flash llegó a tardar 55 s por saturación.
export const DEFAULT_GEMINI_MODEL = "gemini-3.5-flash-lite";
export const DEFAULT_CLAUDE_MODEL = "claude-opus-5-5";
export const DEFAULT_FALLBACK_MODEL = "qwen/qwen3.8-27b";

const geminiKey = () => process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY;
const claudeKey = () => process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN;
const groqKey = () => process.env.GROQ_API_KEY;

export interface ConfigCompat extends CompatOptions {
  /** El destino viene de MYTRO_FALLBACK_BASE_URL; si no, se eligió Groq porque hay GROQ_API_KEY. */
  explicito: boolean;
}

/** Groq si hay clave; MYTRO_FALLBACK_BASE_URL apunta a otra API compatible (p. ej. Ollama local). */
export function compatConfig(): ConfigCompat | null {
  const explicita = process.env.MYTRO_FALLBACK_BASE_URL;
  const baseURL = explicita || (groqKey() ? GROQ_BASE_URL : "");
  if (!baseURL) return null;
  // La clave de Groq solo se manda a Groq, no a un servidor local.
  const apiKey = process.env.MYTRO_FALLBACK_API_KEY || (esGroq(baseURL) ? groqKey() : undefined);
  return { explicito: !!explicita, baseURL, apiKey, model: process.env.MYTRO_FALLBACK_MODEL || DEFAULT_FALLBACK_MODEL, perfil: perfilConfigurado().perfil };
}

let cached: { key: string; provider: LlmProvider | null } | null = null;

export function getProvider(): LlmProvider | null {
  const forced = process.env.MYTRO_PROVIDER?.toLowerCase();
  const disabled = process.env.MYTRO_DISABLE_LLM === "1";
  const gKey = geminiKey();
  const cKey = claudeKey();
  const compat = compatConfig();
  const useFallback = process.env.MYTRO_FALLBACK !== "0" && !!compat;
  const cacheKey = [forced, disabled, !!gKey, !!cKey, JSON.stringify(compat), useFallback, process.env.MYTRO_GEMINI_MODEL, process.env.MYTRO_MODEL].join("|");
  if (cached?.key === cacheKey) return cached.provider;

  // Con respaldo, el principal no reintenta: el reintento es el otro modelo, que no está saturado.
  const gemini = () => (gKey ? createGeminiProvider(process.env.MYTRO_GEMINI_MODEL || DEFAULT_GEMINI_MODEL, gKey, useFallback ? 1 : 3) : null);
  const claude = () => (cKey ? createClaudeProvider(process.env.MYTRO_MODEL || DEFAULT_CLAUDE_MODEL, useFallback ? 0 : 2) : null);
  const qwen = () => (compat ? createCompatProvider(compat) : null);

  let provider: LlmProvider | null = null;
  if (!disabled) {
    provider = forced === "claude" ? claude() : forced === "gemini" ? gemini() : forced === "compat" ? qwen() : (gemini() ?? claude() ?? qwen());
    if (provider && provider.name !== "compat" && useFallback) provider = withFallback(provider, qwen()!);
  }

  cached = { key: cacheKey, provider };
  return provider;
}

export const llmAvailable = () => getProvider() !== null;
