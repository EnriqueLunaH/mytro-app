// Topes de tokens de salida por llamada. Los adaptadores los aplican y la comparativa los publica desde aquí: así lo que
// se informa es lo que se envía.

/** Lo que pide el resolutor clásico por empate. */
export const MAX_TOKENS_CLASICO = 8000;
/** Tope propio del agente de Strands por llamada. */
export const MAX_TOKENS_SALIDA = 1024;
/** Tope del adaptador compatible si no se configura otro. */
export const MAX_TOKENS_COMPAT = 32_768;

/** `configurado` es `maxOutputTokens`, el tope del servicio. */
export const topeCompat = (configurado?: number) => configurado ?? MAX_TOKENS_COMPAT;
export const topeStrands = (configurado?: number) => configurado ?? MAX_TOKENS_SALIDA;
/** Lo que llega al proveedor. */
export const topeEfectivo = (pedido: number, adaptador: number) => Math.min(pedido, adaptador);
