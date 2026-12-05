"use client";

import LanguageSwitcher from "@/components/LanguageSwitcher";
import Reconciler from "@/components/Reconciler";
import ThemeToggle from "@/components/ThemeToggle";
import { useI18n } from "@/i18n/language";

type ReconcilerProps = React.ComponentProps<typeof Reconciler>;

export default function HomeView({ savedEval, hardEval }: Pick<ReconcilerProps, "savedEval" | "hardEval">) {
  const { t } = useI18n();

  return (
    <div className="flex min-h-dvh flex-col">
      {/* Barra flotante: separada de los bordes, con vidrio y sombra; se queda visible al desplazarse. */}
      <header className="sticky top-4 z-30 mx-auto mt-4 flex h-14 w-[calc(100%-2.5rem)] max-w-6xl items-center justify-between rounded-2xl border border-border/70 bg-surface/80 px-4 shadow-xl shadow-black/10 backdrop-blur-xl">
        <span className="text-title font-semibold">Mytro</span>
        <div className="flex items-center gap-1">
          <LanguageSwitcher />
          <ThemeToggle />
        </div>
      </header>

      <main className="mx-auto w-full max-w-6xl flex-1 px-5 py-12">
        <section className="mb-12 flex flex-col gap-4 border-b border-border/70 pb-10">
          <p className="eyebrow">{t("hero.eyebrow")}</p>
          <h1 className="text-display text-balance">{t("hero.title")}</h1>
          <p className="max-w-3xl text-body text-pretty text-foreground/80">{t("hero.lead")}</p>
        </section>

        <Reconciler savedEval={savedEval} hardEval={hardEval} />
      </main>

      <footer className="border-t border-border/70">
        <div className="mx-auto max-w-6xl px-5 py-6 text-sm text-muted">{t("footer.note")}</div>
      </footer>
    </div>
  );
}
