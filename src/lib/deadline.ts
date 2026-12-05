// Presupuesto de tiempo de una petición. La función del servidor tiene un límite duro
// (maxDuration); si una llamada a la IA lo rebasa, la plataforma mata la petición y el
// usuario ve un error genérico. Con un plazo compartido, cada llamada sabe cuánto le queda
// y, si se agota, el pipeline degrada con gracia (los empates van a revisión humana).

export interface Deadline {
  /** Milisegundos que quedan (nunca negativo). */
  remaining(): number;
  /** Se aborta cuando se acaba el plazo: corta también los reintentos del SDK. */
  signal: AbortSignal;
}

export function createDeadline(ms: number, now: () => number = Date.now): Deadline {
  const end = now() + ms;
  return {
    remaining: () => Math.max(0, end - now()),
    signal: AbortSignal.timeout(ms),
  };
}

/** Plazo sin límite práctico (scripts de evaluación, pruebas). */
export const noDeadline = (): Deadline => createDeadline(30 * 60_000);
