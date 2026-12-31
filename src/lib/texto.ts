export const STOPWORDS = new Set(["SA", "DE", "CV", "SC", "SAPI", "RL", "DEL", "LA", "LOS", "LAS", "EL", "Y", "SAB", "S", "A", "C", "V"]);

export const clean = (s: string) =>
  s
    .toUpperCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^A-Z0-9 ]/g, " ");

export const palabras = (s: string) => clean(s).split(/\s+/).filter(Boolean);
export const palabrasNombre = (nombre: string) => palabras(nombre).filter((p) => !STOPWORDS.has(p));

/** Giros y formas de nombrar un negocio: los comparten muchas empresas y no distinguen a ninguna. */
export const PALABRAS_GENERICAS = new Set(`
AGENCIA ALIMENTOS ARRENDADORA ASESORES ASESORIA ASOCIADOS CAFETERIA CENTRO COMERCIAL COMERCIALIZADORA COMERCIO
COMPANIA COMPUTO CONSTRUCCIONES CONSTRUCTORA CONSULTORES CONSULTORIA CONTABLE CORPORATIVO DESARROLLO DESARROLLOS
DESPACHO DIGITAL DIGITALES DISENO DISTRIBUCIONES DISTRIBUIDORA EDITORIAL EMPRESA EMPRESAS FERRETERIA GRUPO HERMANOS
IMPORTADORA INDUSTRIA INDUSTRIAL INDUSTRIAS INGENIERIA INMOBILIARIA INTEGRALES INTERNACIONAL LABORATORIO LABORATORIOS
LOGISTICA MANUFACTURAS MATERIALES MENSAJERIA MEXICANA MEXICANO MEXICO NACIONAL OPERADORA PAPELERIA PRODUCTOS
PROMOTORA PROVEEDORA PUBLICIDAD REPRESENTACIONES RESTAURANTE SERVICIO SERVICIOS SISTEMAS SOLUCIONES TECNOLOGIA
TECNOLOGIAS TELECOMUNICACIONES TIENDAS TRANSPORTES VENTAS
`.trim().split(/\s+/));

/** Servicios que el banco suele escribir como concepto del pago. */
export const PALABRAS_SERVICIO = new Set("HONORARIOS IGUALA LICENCIA LICENCIAS MENSUAL MENSUALIDAD NOMINA RENTA SOPORTE".split(" "));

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
