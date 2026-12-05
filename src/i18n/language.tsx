"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { I18nProvider } from "@heroui/react";
import { LANG_COOKIE, LOCALE, messages, type Lang, type MessageKey } from "./messages";

type Vars = Record<string, string | number>;

interface I18n {
  lang: Lang;
  /** Configuración regional para formatear números, fechas y moneda. */
  locale: string;
  t: (key: MessageKey, vars?: Vars) => string;
  setLang: (lang: Lang) => void;
}

const I18nContext = createContext<I18n | null>(null);

/** Sustituye {nombre} por el valor correspondiente; deja intacto el marcador si falta el valor. */
function format(template: string, vars?: Vars): string {
  if (!vars) return template;
  return template.replace(/\{(\w+)\}/g, (match, key: string) => (key in vars ? String(vars[key]) : match));
}

/**
 * El idioma inicial llega desde el servidor (cookie), así que el primer render coincide con el
 * cliente y no hay destello ni diferencias de hidratación.
 */
export function LanguageProvider({ initialLang, children }: { initialLang: Lang; children: ReactNode }) {
  const [lang, setLangState] = useState<Lang>(initialLang);

  useEffect(() => {
    document.documentElement.lang = lang;
    document.title = messages[lang]["meta.title"];
  }, [lang]);

  const setLang = useCallback((next: Lang) => {
    setLangState(next);
    document.cookie = `${LANG_COOKIE}=${next}; path=/; max-age=31536000; samesite=lax`;
  }, []);

  const value = useMemo<I18n>(
    () => ({
      lang,
      locale: LOCALE[lang],
      t: (key, vars) => format(messages[lang][key], vars),
      setLang,
    }),
    [lang, setLang],
  );

  // I18nProvider hace que los textos internos de HeroUI (botones "Descartar", etc.) sigan el idioma de la app y no el del navegador.
  return (
    <I18nContext.Provider value={value}>
      <I18nProvider locale={LOCALE[lang]}>{children}</I18nProvider>
    </I18nContext.Provider>
  );
}

export function useI18n(): I18n {
  const value = useContext(I18nContext);
  if (!value) throw new Error("useI18n debe usarse dentro de LanguageProvider");
  return value;
}
