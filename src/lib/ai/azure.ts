// Despliegues de Azure (Foundry y Azure OpenAI) sobre la API compatible con OpenAI. Solo para el servidor.
//
// Azure recibe en `model` el nombre del despliegue, que cada quien elige. Lo que un modelo acepta se decide por eso con
// un perfil aparte, no buscando pistas en el nombre.
// https://learn.microsoft.com/azure/foundry/openai/how-to/reasoning

export const PERFILES_AZURE = ["nano", "luna", "deepseek"] as const;
export type PerfilAzure = (typeof PERFILES_AZURE)[number];

/** Nombre de catálogo de cada perfil. Un despliegue que se llame exactamente así no necesita indicar su perfil. */
export const MODELO_DE_PERFIL: Record<PerfilAzure, string> = { nano: "gpt-5-nano", luna: "gpt-6-luna", deepseek: "DeepSeek-V4.1-Flash" };

export const esPerfilAzure = (valor: unknown): valor is PerfilAzure => PERFILES_AZURE.includes(valor as PerfilAzure);

/** Perfil cuyo modelo de catálogo se llama exactamente así, sin distinguir mayúsculas. */
export const perfilPorNombre = (modelo: string): PerfilAzure | undefined => PERFILES_AZURE.find((p) => MODELO_DE_PERFIL[p].toLowerCase() === modelo.toLowerCase());

const HOST_AZURE = /^[a-z0-9][a-z0-9-]*\.(services\.ai|openai)\.azure\.com$/;

export function esAzure(baseURL: string): boolean {
  if (!URL.canParse(baseURL)) return false;
  const { protocol, hostname, port } = new URL(baseURL);
  return protocol === "https:" && !port && HOST_AZURE.test(hostname);
}

/**
 * Normaliza el endpoint de un recurso a la ruta `/openai/v1` del mismo host, o devuelve null. Se compara el texto
 * completo: así quedan fuera credenciales, puertos, consultas, fragmentos, otras rutas y enlaces de Markdown.
 */
export function normalizarEndpointAzure(endpoint: string): string | null {
  const m = /^https:\/\/([a-z0-9][a-z0-9-]*\.(services\.ai|openai)\.azure\.com)\/(models|openai\/v1)\/?$/i.exec(endpoint);
  // `/models` solo existe en los recursos de Foundry.
  if (!m || (m[3].toLowerCase() === "models" && m[2].toLowerCase() !== "services.ai")) return null;
  return `https://${m[1].toLowerCase()}/openai/v1`;
}

export interface AjustesChat {
  /** Nombre con el que el modelo recibe el tope de tokens de salida. Ausente: el que use cada adaptador. */
  tope?: "max_completion_tokens";
  /** El modelo rechaza `temperature`. */
  sinTemperatura?: true;
  /** `reasoning_effort` obligatorio en las peticiones con herramientas. */
  esfuerzoConHerramientas?: "none";
  /** Puede rechazar un `tool_choice` que obligue a usar una herramienta. */
  sinForzarHerramienta?: true;
}

const AJUSTES: Record<PerfilAzure, AjustesChat> = {
  nano: { tope: "max_completion_tokens", sinTemperatura: true },
  // Chat Completions rechaza sus herramientas con cualquier otro valor, también si se omite.
  luna: { tope: "max_completion_tokens", sinTemperatura: true, esfuerzoConHerramientas: "none" },
  // Conserva los parámetros generales de cada adaptador. En modo de razonamiento, algunos servicios que lo alojan solo
  // admiten `tool_choice` "auto" o "none"; no está confirmado para Azure, así que no se fuerza.
  deepseek: { sinForzarHerramienta: true },
};

/** Ajustes de un despliegue de Azure. Fuera de Azure el perfil no se aplica. */
export function ajustesChat({ baseURL, model, perfil }: { baseURL: string; model: string; perfil?: PerfilAzure }): AjustesChat {
  if (!esAzure(baseURL)) return {};
  const elegido = perfil ?? perfilPorNombre(model);
  return elegido ? AJUSTES[elegido] : {};
}

/** MYTRO_FALLBACK_PERFIL. Un valor desconocido no se aplica, y `reconocido` permite avisarlo. */
export function perfilConfigurado(): { perfil?: PerfilAzure; reconocido: boolean } {
  const valor = process.env.MYTRO_FALLBACK_PERFIL?.trim().toLowerCase();
  if (!valor) return { reconocido: true };
  return esPerfilAzure(valor) ? { perfil: valor, reconocido: true } : { reconocido: false };
}
