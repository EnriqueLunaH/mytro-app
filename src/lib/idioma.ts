// Idioma de los textos que el backend escribe para la persona: errores y razones de la IA.
// La interfaz envía su idioma en cada petición. Sin dato (scripts, pruebas) se usa español,
// así que el comportamiento original no cambia.

export type Idioma = "es" | "en";

export function parseIdioma(value: unknown): Idioma {
  return value === "en" ? "en" : "es";
}

/** Elige el texto según el idioma. Se escriben las dos versiones juntas, cerca del código que las produce. */
export const pick = (idioma: Idioma, es: string, en: string): string => (idioma === "en" ? en : es);
