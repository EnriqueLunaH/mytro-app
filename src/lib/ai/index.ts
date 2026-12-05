// Elige el proveedor de IA según la configuración:
//   MYTRO_PROVIDER=gemini|claude  fuerza uno;
//   si no, se usa el que tenga clave (Gemini primero: tiene capa gratis).
//   MYTRO_DISABLE_LLM=1 apaga la IA aunque haya clave.

import { createClaudeProvider } from "./claude";
import { createGeminiProvider } from "./gemini";
import type { LlmProvider } from "./types";

export * from "./types";

// Flash-Lite: en la capa gratis responde en ~1 s; gemini-3.8-flash llegó a tardar 55 s por saturación.
export const DEFAULT_GEMINI_MODEL = "gemini-3.5-flash-lite";
export const DEFAULT_CLAUDE_MODEL = "claude-opus-5-5";

const geminiKey = () => process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY;
const claudeKey = () => process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN;

let cached: { key: string; provider: LlmProvider | null } | null = null;

export function getProvider(): LlmProvider | null {
  const forced = process.env.MYTRO_PROVIDER?.toLowerCase();
  const disabled = process.env.MYTRO_DISABLE_LLM === "1";
  const gKey = geminiKey();
  const cKey = claudeKey();
  const cacheKey = [forced, disabled, !!gKey, !!cKey, process.env.MYTRO_GEMINI_MODEL, process.env.MYTRO_MODEL].join("|");
  if (cached?.key === cacheKey) return cached.provider;

  let provider: LlmProvider | null = null;
  const gemini = () => (gKey ? createGeminiProvider(process.env.MYTRO_GEMINI_MODEL || DEFAULT_GEMINI_MODEL, gKey) : null);
  const claude = () => (cKey ? createClaudeProvider(process.env.MYTRO_MODEL || DEFAULT_CLAUDE_MODEL) : null);
  if (!disabled) provider = forced === "claude" ? claude() : forced === "gemini" ? gemini() : (gemini() ?? claude());

  cached = { key: cacheKey, provider };
  return provider;
}

export const llmAvailable = () => getProvider() !== null;
