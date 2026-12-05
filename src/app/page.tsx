import Reconciler from "@/components/Reconciler";
import evalResults from "@/data/eval-results.json";

export default function Home() {
  return (
    <main className="mx-auto max-w-6xl px-5 py-10">
      <header className="mb-10 flex flex-col gap-3 border-b border-stone-300 pb-8">
        <div className="flex items-baseline gap-3">
          <h1 className="text-3xl font-semibold tracking-tight">Mytro</h1>
          <span className="text-sm text-stone-500">conciliación CFDI con agentes de IA</span>
        </div>
        <p className="max-w-3xl text-lg leading-relaxed text-stone-700">
          Sube tus facturas electrónicas (XML del SAT) y tu estado de cuenta. Mytro empareja cada factura con su movimiento bancario y te dice qué
          corregir antes de declarar: gastos sin factura, cobros sin facturar, complementos de pago faltantes y más.
        </p>
      </header>
      <Reconciler savedEval={evalResults} />
      <footer className="mt-16 border-t border-stone-300 pt-6 text-sm text-stone-500">
        Datos de ejemplo ficticios. Mytro no sustituye la asesoría de un contador. Hecho para el Zyrelyx Global AI Hackathon 2026.
      </footer>
    </main>
  );
}
