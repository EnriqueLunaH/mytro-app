// Escribe los datos de ejemplo en public/sample/ para que cualquiera pueda descargarlos
// y probar la carga de archivos.  Uso: npm run sample

import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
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
console.log(`Escribí ${ds.cfdiFiles.length + 2} archivos en ${dir}`);
