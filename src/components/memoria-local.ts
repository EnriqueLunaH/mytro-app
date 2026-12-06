import { MEMORIA_VACIA, parseMemoria, type MemoriaAlias } from "@/lib/memoria";

const CLAVE_MEMORIA = "mytro-memoria-v1";

export function cargarMemoria(): MemoriaAlias {
  if (typeof window === "undefined") return MEMORIA_VACIA;
  try {
    const texto = window.localStorage.getItem(CLAVE_MEMORIA);
    return texto === null ? MEMORIA_VACIA : parseMemoria(JSON.parse(texto)) ?? MEMORIA_VACIA;
  } catch {
    return MEMORIA_VACIA;
  }
}

export function guardarMemoria(m: MemoriaAlias): void {
  try {
    window.localStorage.setItem(CLAVE_MEMORIA, JSON.stringify(m));
  } catch {
    // El navegador puede bloquear el almacenamiento o haber agotado su espacio.
  }
}
