// Evalúa la memoria de alias en meses consecutivos con una respuesta correcta conocida.
// Uso: npm run eval:memoria
//
//   MYTRO_MEMORIA_SEEDS=1,2,3  semillas (por defecto 1,2,3)
//
// Compara reglas con y sin memoria durante tres meses. Una persona simulada
// aplica la respuesta correcta a cada grupo de revisión. No se llama a ninguna IA.
//
//   (sin argumentos)  medición histórica de dos brazos; escribe src/data/eval-memoria.json
//   --comparar        sin memoria, entre meses e inmediata (ver memoria-comparada.ts); escribe
//                     src/data/eval-memoria-v2.json solo si se cumplen los invariantes
//   --check           comprueba los invariantes de ambas mediciones sin escribir, también con --comparar

import { writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { decisionesDelOraculo, evaluate, type EvalReport } from "../src/lib/evaluate";
import { MEMORIA_VACIA } from "../src/lib/memoria";
import { runPipeline } from "../src/lib/pipeline";
import { buildRecurringMonths } from "../src/lib/recurrente";
import { aplicarRevision } from "../src/lib/revision";
import { construirComparativa, medirMemoria, validarSemillas, verificarComparativa, type Proporcion } from "./memoria-comparada";

export { medirMemoria };

const MESES = 3;
const BRAZOS = ["sin-memoria", "con-memoria"] as const;
const DESTINOS = {
  historico: join(process.cwd(), "src", "data", "eval-memoria.json"),
  comparativa: join(process.cwd(), "src", "data", "eval-memoria-v2.json"),
};

interface Run {
  seed: number;
  brazo: (typeof BRAZOS)[number];
  mes: number;
  periodo: string;
  grupos: number;
  movimientos: number;
  porAlias: number;
  aliasEnMemoria: number;
  antes: EvalReport;
  despues: EvalReport;
}

const pct = (n: number) => `${(n * 100).toFixed(1)}%`;

function resumir(runs: Run[]) {
  return BRAZOS.flatMap((brazo) => Array.from({ length: MESES }, (_, i) => {
    const mes = i + 1;
    const grupo = runs.filter((r) => r.brazo === brazo && r.mes === mes);
    const suma = (valor: (r: Run) => number) => grupo.reduce((total, r) => total + valor(r), 0);
    const hallazgos = (etapa: "antes" | "despues") => ({
      precision: suma((r) => r[etapa].hallazgos.precision) / grupo.length,
      recall: suma((r) => r[etapa].hallazgos.recall) / grupo.length,
      deMas: suma((r) => r[etapa].hallazgos.fp),
      faltantes: suma((r) => r[etapa].hallazgos.fn),
    });
    return {
      brazo,
      mes,
      grupos: suma((r) => r.grupos),
      movimientos: suma((r) => r.movimientos),
      porAlias: suma((r) => r.porAlias),
      falsasAntes: suma((r) => r.antes.conciliacion.fp),
      falsasDespues: suma((r) => r.despues.conciliacion.fp),
      hallazgosAntes: hallazgos("antes"),
      hallazgosDespues: hallazgos("despues"),
    };
  }));
}

function verificar(runs: Run[]): string[] {
  const errores: string[] = [];
  const sinMemoria = new Map(runs.filter((r) => r.brazo === "sin-memoria").map((r) => [`${r.seed}/${r.mes}`, r]));
  for (const r of runs) {
    const etiqueta = `${r.brazo} s${r.seed} mes ${r.mes}`;
    for (const etapa of ["antes", "despues"] as const) {
      const reporte = r[etapa];
      if (reporte.conciliacion.fp !== 0) errores.push(`I-1 ${etiqueta}: ${reporte.conciliacion.fp} conciliación(es) falsa(s) en ${etapa}`);
      if (reporte.idsInventados !== 0) errores.push(`I-2 ${etiqueta}: ${reporte.idsInventados} id(s) inventado(s) en ${etapa}`);
    }

    if (r.brazo === "sin-memoria") continue;
    const base = sinMemoria.get(`${r.seed}/${r.mes}`)!;
    const primerMes = r.mes === 1;
    const comparaciones = [
      ["grupos", base.grupos, r.grupos],
      ["hallazgos de más antes", base.antes.hallazgos.fp, r.antes.hallazgos.fp],
      ...(primerMes
        ? [
            ["conciliaciones correctas antes", base.antes.conciliacion.tp, r.antes.conciliacion.tp],
            ["hallazgos correctos antes", base.antes.hallazgos.tp, r.antes.hallazgos.tp],
          ] as const
        : [["hallazgos faltantes antes", base.antes.hallazgos.fn, r.antes.hallazgos.fn]] as const),
    ] as const;
    for (const [campo, sin, con] of comparaciones) {
      if (primerMes ? con !== sin : con > sin) {
        errores.push(`${primerMes ? "I-3" : "I-4"} s${r.seed} mes ${r.mes}: ${campo} (sin memoria: ${sin}, con memoria: ${con})`);
      }
    }
  }
  return errores;
}

const guardar = (destino: string, datos: unknown) => {
  writeFileSync(destino, JSON.stringify(datos, null, 2) + "\n");
  console.log(`Guardado en ${destino}`);
};

async function medirHistorico(semillas: number[]) {
  const runs: Run[] = [];

  for (const seed of semillas) {
    const meses = buildRecurringMonths({ seed, meses: MESES });
    for (const brazo of BRAZOS) {
      let memoria = MEMORIA_VACIA;
      for (const [i, ds] of meses.entries()) {
        const res = await runPipeline(ds.cfdiFiles, { ...ds.bankCsv, kind: "csv" }, brazo === "con-memoria" ? { memoria } : {});
        const antes = evaluate(res, ds);
        const grupos = res.review.length;
        const movimientos = res.review.reduce((total, item) => total + item.txnIds.length, 0);
        const porAlias = res.matches.filter((match) => match.razones.some((razon) => razon.startsWith("contraparte reconocida por un alias aprendido"))).length;

        let r = res;
        let mem = memoria;
        for (const item of [...res.review]) {
          ({ result: r, memoria: mem } = aplicarRevision(r, item.id, decisionesDelOraculo(item, r, ds), mem, `${ds.periodo}-28`));
        }
        const despues = evaluate(r, ds);
        if (brazo === "con-memoria") memoria = mem;
        const aliasEnMemoria = brazo === "con-memoria" ? mem.alias.length : 0;
        const mes = i + 1;
        runs.push({ seed, brazo, mes, periodo: ds.periodo, grupos, movimientos, porAlias, aliasEnMemoria, antes, despues });
        console.log(
          `${brazo.padEnd(11)} s${seed} mes ${mes} (${ds.periodo}) | revisión=${grupos} grupo(s), ${movimientos} mov. | por alias=${porAlias} | alias en memoria=${aliasEnMemoria} | falsas=${antes.conciliacion.fp} → ${despues.conciliacion.fp} | hall P=${pct(antes.hallazgos.precision)} → ${pct(despues.hallazgos.precision)} R=${pct(antes.hallazgos.recall)} → ${pct(despues.hallazgos.recall)}`,
        );
      }
    }
  }

  const resumen = resumir(runs);
  console.log("\nResumen por brazo y mes:");
  const formatoHallazgos = (h: (typeof resumen)[number]["hallazgosAntes"]) =>
    `P=${pct(h.precision)} R=${pct(h.recall)} de más=${h.deMas} faltantes=${h.faltantes}`;
  console.table(resumen.map((fila) => ({
    Brazo: fila.brazo,
    Mes: fila.mes,
    Grupos: fila.grupos,
    Movimientos: fila.movimientos,
    "Por alias": fila.porAlias,
    "Falsas antes": fila.falsasAntes,
    "Falsas después": fila.falsasDespues,
    "Hallazgos antes": formatoHallazgos(fila.hallazgosAntes),
    "Hallazgos después": formatoHallazgos(fila.hallazgosDespues),
  })));
  return { resumen, runs };
}

async function medirComparativa(semillas: number[]) {
  const runs = await medirMemoria({ semillas, meses: MESES });
  const datos = construirComparativa(runs, { semillas, meses: MESES, fecha: new Date().toISOString() });
  const razon = ({ numerador, denominador, valor }: Proporcion) => `${numerador}/${denominador} (${valor === null ? "sin datos" : pct(valor)})`;
  const { porBrazo, porMes, contribuciones } = datos.resumen;
  console.log("\nTres modalidades (la persona es simulada: sus respuestas no son resultados autónomos):");
  console.table([...porBrazo.map((fila) => ({ ...fila, mes: "todos" })), ...porMes].map((fila) => ({
    Modalidad: fila.brazo,
    Mes: fila.mes,
    Iniciales: fila.aciertos.iniciales,
    "(por memoria)": fila.aciertos.porMemoriaPrevia,
    Persona: fila.aciertos.humanas,
    "2.ª pasada": fila.aciertos.segundaPasada,
    Finales: `${fila.aciertos.finales}/${fila.esperadas}`,
    Decisiones: fila.confirmacionesHumanas,
    Grupos: fila.gruposAtendidos,
    "Alertas falsas": `${fila.hallazgosAntes.falsos} → ${fila.hallazgosDespues.falsos}`,
    Falsas: fila.falsas.finales,
  })));
  for (const c of [contribuciones.memoriaEntreMeses, contribuciones.segundaPasada])
    console.log(
      `${c.variante} frente a ${c.base}: decisiones humanas evitadas=${razon(c.decisionesHumanas.reduccion)}, grupos evitados=${razon(c.gruposAtendidos.reduccion)}, ` +
      `aciertos finales adicionales=${c.aciertosFinalesAdicionales}, alertas falsas finales evitadas=${razon(c.alertasFalsasFinales.reduccion)}`,
    );
  return { datos, errores: verificarComparativa(runs, { semillas, meses: MESES }) };
}

/** Devuelve el código de salida. Los destinos se pueden cambiar para probar la escritura. */
export async function ejecutar(args: string[], { semillas: texto = "1,2,3", destinos = DESTINOS }: { semillas?: string; destinos?: typeof DESTINOS } = {}): Promise<number> {
  const desconocidos = args.filter((arg) => arg !== "--check" && arg !== "--comparar");
  if (desconocidos.length) throw new Error(`Opción desconocida: ${desconocidos.join(" ")}`);
  const semillas = validarSemillas(texto.split(",").map((parte) => (parte.trim() ? Number(parte) : NaN)));
  const check = args.includes("--check");

  if (!check && !args.includes("--comparar")) {
    const { resumen, runs } = await medirHistorico(semillas);
    guardar(destinos.historico, { fecha: new Date().toISOString(), generador: "src/lib/recurrente.ts", semillas, meses: MESES, resumen, runs });
    return 0;
  }

  const errores = check ? verificar((await medirHistorico(semillas)).runs) : [];
  const comparativa = await medirComparativa(semillas);
  errores.push(...comparativa.errores);
  for (const error of errores) console.error(error);
  if (errores.length) return 1;
  if (check) console.log(`OK: la memoria no provocó conciliaciones falsas en ${semillas.length * MESES} meses, en ninguna de las tres modalidades`);
  else guardar(destinos.comparativa, comparativa.datos);
  return 0;
}

// Solo al ejecutarlo directamente: importarlo no mide ni escribe nada.
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  ejecutar(process.argv.slice(2), { semillas: process.env.MYTRO_MEMORIA_SEEDS })
    .then((codigo) => { process.exitCode = codigo; })
    .catch((e) => {
      console.error(e);
      process.exitCode = 1;
    });
}
