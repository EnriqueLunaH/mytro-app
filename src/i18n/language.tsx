"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { I18nProvider } from "@heroui/react";
import { LANG_COOKIE, LOCALE, messages, translate, type Lang, type Translate } from "./messages";

interface I18n {
  lang: Lang;
  /** Configuración regional para formatear números, fechas y moneda. */
  locale: string;
  t: Translate;
  setLang: (lang: Lang) => void;
}

const I18nContext = createContext<I18n | null>(null);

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
      t: (key, vars) => translate(lang, key, vars),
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
