// Protecciones del endpoint público: cada conciliación con IA se paga con la clave del
// servidor, así que se limita por IP y por día, y se acotan los documentos que se envían.

export type LimitCheck = { ok: true } | { ok: false; retryAfterS: number };

/**
 * Ventana deslizante en memoria. En serverless cada instancia lleva su propia cuenta, así
 * que es un tope "mejor esfuerzo"; para producción se cambia por Redis/Upstash con la misma
 * interfaz.
 */
export class RateLimiter {
  private hits = new Map<string, number[]>();

  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
    private readonly now: () => number = Date.now,
  ) {}

  check(key: string): LimitCheck {
    const t = this.now();
    const recent = (this.hits.get(key) ?? []).filter((x) => x > t - this.windowMs);
    if (recent.length >= this.limit) {
      this.hits.set(key, recent);
      return { ok: false, retryAfterS: Math.max(1, Math.ceil((recent[0] + this.windowMs - t) / 1000)) };
    }
    recent.push(t);
    this.hits.set(key, recent);
    if (this.hits.size > 10_000) this.prune(t);
    return { ok: true };
  }

  private prune(t: number) {
    for (const [k, v] of this.hits) if (!v.some((x) => x > t - this.windowMs)) this.hits.delete(k);
  }
}

const envInt = (name: string, fallback: number) => {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};

/** Conciliaciones con IA por IP cada 10 minutos, y en total por día (por instancia). */
export const aiPerIp = new RateLimiter(envInt("MYTRO_AI_PER_IP", 8), 10 * 60_000);
export const aiPerDay = new RateLimiter(envInt("MYTRO_AI_PER_DAY", 300), 24 * 60 * 60_000);

/** Revisa ambos topes; solo consume cupo diario si la IP todavía tiene cupo. */
export function checkAiQuota(ip: string): LimitCheck {
  const perIp = aiPerIp.check(ip);
  if (!perIp.ok) return perIp;
  return aiPerDay.check("global");
}

export function clientIp(req: Request): string {
  return req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || req.headers.get("x-real-ip") || "local";
}

export const MAX_PDF_PAGES = 30;
export const MAX_TEXT_CHARS = 300_000;

/**
 * Número aproximado de páginas de un PDF sin dependencias: el mayor entre los objetos
 * /Type /Page y el /Count del árbol de páginas. Devuelve 0 si no se puede saber (p. ej.
 * objetos comprimidos); en ese caso solo aplica el tope de tamaño del archivo.
 */
export function countPdfPages(pdf: Buffer): number {
  const s = pdf.toString("latin1");
  const pageObjects = s.match(/\/Type\s*\/Page(?![a-zA-Z])/g)?.length ?? 0;
  const counts = [...s.matchAll(/\/Type\s*\/Pages[\s\S]{0,200}?\/Count\s+(\d+)|\/Count\s+(\d+)[\s\S]{0,200}?\/Type\s*\/Pages/g)].map((m) => Number(m[1] ?? m[2]));
  return Math.max(pageObjects, ...counts, 0);
}
