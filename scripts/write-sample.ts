// Escribe los datos de ejemplo en public/sample/ para que cualquiera pueda descargarlos
// y probar la carga de archivos.  Uso: npm run sample

import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildRecurringMonths } from "../src/lib/recurrente";
import { buildSampleDataset } from "../src/lib/sample";

const dir = join(process.cwd(), "public", "sample");
rmSync(dir, { recursive: true, force: true });
mkdirSync(dir, { recursive: true });

const ds = buildSampleDataset();
for (const f of [...ds.cfdiFiles, ds.bankCsv, ds.bankText]) writeFileSync(join(dir, f.name), f.content, "utf8");
writeFileSync(
  join(dir, "index.json"),
  JSON.stringify({ rfc: ds.rfc, periodo: ds.periodo, cfdi: ds.cfdiFiles.map((f) => f.name), banco: [ds.bankCsv.name, ds.bankText.name] }, null, 2),
);
let escritos = ds.cfdiFiles.length + 3;
for (const [i, mes] of buildRecurringMonths({ seed: 1, meses: 3 }).entries()) {
  const destino = join(dir, "recurrente", `mes-${i + 1}`);
  mkdirSync(destino, { recursive: true });
  const archivos = [...mes.cfdiFiles, mes.bankCsv];
  for (const archivo of archivos) writeFileSync(join(destino, archivo.name), archivo.content, "utf8");
  escritos += archivos.length;
}
console.log(`Escribí ${escritos} archivos en ${dir}`);
