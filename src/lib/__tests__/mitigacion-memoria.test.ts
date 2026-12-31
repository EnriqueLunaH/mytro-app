import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { ejecutar, generarVariante, medirCoste, medirMitigacion, resumirMitigacion, verificarMitigacion, type MedicionMitigacion } from "../../../scripts/eval-mitigacion-memoria";
import { medirMemoria } from "../../../scripts/memoria-comparada";
import { MEMORIA_VACIA } from "../memoria";
import { buildRecurringMonths } from "../recurrente";

type Medido = Awaited<ReturnType<typeof medirMitigacion>>;
const SEMILLAS = [1, 2, 3];
let medido: Medido;
beforeAll(async () => { medido = await medirMitigacion(); }, 60_000);
const fila = (variante: string, escenario: string, politica: string) =>
  resumirMitigacion(medido.mediciones).find((r) => r.variante === variante && r.escenario === escenario && r.politica === politica)!;
const errores = (variante: string, politica: string) =>
  resumirMitigacion(medido.mediciones).filter((r) => r.variante === variante && r.politica === politica).reduce((n, r) => n + r.erroresPropagados, 0);

describe("Mitigación con evidencia en contra", () => {
  it("A1: con respuestas correctas y la política por defecto no cambia ninguna medición de la 010", async () => {
    expect(await medirMemoria({ aprendizaje: { autorizaciones: [] } })).toEqual(await medirMemoria());
    expect(fila("original", "correctas", "conservadora")).toMatchObject({ advertencias: 0, aciertosPosteriores: 54, aciertosSegundaPasada: 3 });
  });

  it("A2: en el patrón original la política conservadora evita los 24 errores, y autorizar los reproduce", () => {
    expect(["historica", "conservadora", "autoriza"].map((p) => errores("original", p))).toEqual([24, 0, 24]);
    expect(fila("original", "intercambiadas", "conservadora")).toMatchObject({ advertencias: 6, sobreCorrectas: 0, sobreIncorrectas: 6, aprendizajesEvitados: 6, conciliacionesHumanas: 6, erroresHumanos: 6 });
  });

  it("A3: con una tesorería compartida advierte sobre asociaciones correctas y no recordarlas cuesta cobertura", () => {
    expect(fila("tesoreria-compartida", "correctas", "conservadora")).toMatchObject({ advertencias: 6, sobreCorrectas: 6, erroresPropagados: 0, aciertosPosteriores: 36 });
    expect(fila("tesoreria-compartida", "correctas", "autoriza")).toMatchObject({ aprendizajesEvitados: 0, aciertosPosteriores: 54 });
  });

  it("A4: sin un movimiento independiente no inventa advertencias y los errores siguen", () => {
    expect(medido.mediciones.filter((m) => m.variante === "sin-evidencia" && m.advertencias.total)).toEqual([]);
    expect(errores("sin-evidencia", "conservadora")).toBe(24);
  });

  it("A8: es reproducible, no contamina entre ejecuciones ni cambia los datasets originales", async () => {
    const antes = structuredClone(buildRecurringMonths({ seed: 2, meses: 3 }));
    const otra = await medirMitigacion({ semillas: [2] });
    expect(otra.mediciones).toEqual(medido.mediciones.filter((m) => m.seed === 2));
    expect(buildRecurringMonths({ seed: 2, meses: 3 })).toEqual(antes);
    expect(generarVariante("original", 2)).toEqual(antes);
    const [cambiado, ...resto] = generarVariante("sin-evidencia", 2);
    expect(resto).toEqual(antes.slice(1));
    expect({ ...cambiado, bankCsv: antes[0].bankCsv }).toEqual(antes[0]);
    expect(MEMORIA_VACIA.alias).toEqual([]);
  });

  it("los límites se cumplen y el archivo guardado corresponde a lo que se mide", () => {
    expect(verificarMitigacion(medido, { semillas: SEMILLAS })).toEqual({ regresiones: [], mejoras: [] });
    const guardado = JSON.parse(readFileSync("src/data/eval-mitigacion-memoria.json", "utf8"));
    expect(guardado.mediciones).toEqual(medido.mediciones);
    expect(guardado.resumen).toEqual(resumirMitigacion(medido.mediciones));
  });

  const conservadora = (m: MedicionMitigacion) => m.variante === "original" && m.escenario === "intercambiadas" && m.politica === "conservadora" && m.seed === 1;
  it.each<[string, (m: MedicionMitigacion) => void, RegExp]>([
    ["errores propagados", (m) => { m.erroresPropagados = 1; }, /1 error\(es\) propagados/],
    ["menos aciertos", (m) => { m.aciertos.posteriores = 11; }, /11 aciertos posteriores/],
    ["advertencias sobre correctas", (m) => { m.advertencias.sobreCorrectas = 1; }, /asociaciones correctas/],
    ["una decisión humana perdida", (m) => { m.conciliacionesHumanas = 1; }, /cambió lo que decidió la persona/],
    ["un error humano menos", (m) => { m.erroresHumanos = 1; }, /cambió lo que decidió la persona/],
    ["un alias aprendido sin permiso", (m) => { m.aprendizajesEvitados = 1; }, /no corresponde a lo autorizado/],
  ])("la comprobación detecta %s", (_, estropear, mensaje) => {
    const mediciones = structuredClone(medido.mediciones);
    estropear(mediciones.find(conservadora)!);
    const { regresiones } = verificarMitigacion({ ...medido, mediciones }, { semillas: SEMILLAS });
    expect(regresiones).toHaveLength(1);
    expect(regresiones[0]).toMatch(mensaje);
  });

  it("detecta mediciones ausentes o repetidas, advertencias en la referencia y una autorización que no equivale a aprender", () => {
    const con = (cambio: Partial<Medido>) => verificarMitigacion({ ...medido, ...cambio }, { semillas: SEMILLAS }).regresiones.join("\n");
    expect(con({ mediciones: medido.mediciones.filter((m) => !conservadora(m)) })).toMatch(/falta la medición/);
    expect(con({ mediciones: [...medido.mediciones, medido.mediciones[0]] })).toMatch(/repetidas/);
    expect(con({ runs: new Map([...medido.runs, ["original/autoriza", []]]) })).toMatch(/original: autorizar todos/);
    const mediciones = structuredClone(medido.mediciones);
    mediciones[0].advertencias.total = 1;
    expect(con({ mediciones })).toMatch(/la referencia no debe advertir/);
  });

  it("informa de una mejora sin fallar", () => {
    const mediciones = structuredClone(medido.mediciones);
    mediciones.find((m) => m.variante === "sin-evidencia" && m.politica === "conservadora" && m.erroresPropagados)!.erroresPropagados = 0;
    expect(verificarMitigacion({ ...medido, mediciones }, { semillas: SEMILLAS })).toMatchObject({ regresiones: [], mejoras: [expect.stringMatching(/menos que el límite/)] });
  });

  it("A9: mide el coste de grupos reales y de un caso denso", async () => {
    const coste = await medirCoste({ repeticiones: 1 });
    expect(coste).toHaveLength(5);
    expect(coste.every((c) => c.grupos > 0 && c.msPeorGrupo >= 0)).toBe(true);
  });

  it("--check no escribe, guardar sí, y las opciones o semillas inválidas se rechazan", async () => {
    const silencio = [vi.spyOn(console, "log").mockImplementation(() => {}), vi.spyOn(console, "table").mockImplementation(() => {})];
    const carpeta = mkdtempSync(join(tmpdir(), "mitigacion-"));
    const destino = join(carpeta, "salida.json");
    try {
      expect(await ejecutar(["--check"], { semillas: "1", destino })).toBe(0);
      expect(existsSync(destino)).toBe(false);
      expect(await ejecutar([], { semillas: "1", destino })).toBe(0);
      expect(JSON.parse(readFileSync(destino, "utf8"))).toMatchObject({ version: 1, semillas: [1] });
      await expect(ejecutar(["--otra"])).rejects.toThrow(/Opción desconocida/);
      await expect(ejecutar(["--check"], { semillas: "1,,2" })).rejects.toThrow();
    } finally {
      rmSync(carpeta, { recursive: true });
      silencio.forEach((espia) => espia.mockRestore());
    }
  }, 60_000);

  it("los comandos de CI existen", () => {
    const { scripts } = JSON.parse(readFileSync("package.json", "utf8"));
    const ci = readFileSync(".github/workflows/ci.yml", "utf8");
    for (const comando of ["eval:robustez:check", "eval:mitigacion:check"]) {
      expect(scripts[comando]).toMatch(/--check$/);
      expect(ci).toContain(`npm run ${comando}`);
    }
  });
});
