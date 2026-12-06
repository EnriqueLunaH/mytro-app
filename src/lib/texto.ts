export const STOPWORDS = new Set(["SA", "DE", "CV", "SC", "SAPI", "RL", "DEL", "LA", "LOS", "LAS", "EL", "Y", "SAB", "S", "A", "C", "V"]);

export const clean = (s: string) =>
  s
    .toUpperCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^A-Z0-9 ]/g, " ");

export function nameScore(nombre: string, rfc: string, descripcion: string): number {
  const desc = clean(descripcion);
  if (rfc && desc.includes(rfc)) return 1;
  const descTokens = desc.split(/\s+/).filter(Boolean);
  const tokens = clean(nombre)
    .split(/\s+/)
    .filter((t) => t.length >= 3 && !STOPWORDS.has(t));
  if (!tokens.length) return 0;
  let hits = 0;
  for (const t of tokens) {
    if (desc.includes(t)) hits++;
    else if (t.length >= 5 && descTokens.some((d) => d.length >= 4 && (t.startsWith(d) || d.startsWith(t.slice(0, 5))))) hits += 0.75;
  }
  return Math.min(1, hits / tokens.length);
}
