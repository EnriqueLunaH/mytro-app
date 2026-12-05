"use client";

import { Dropdown } from "@heroui/react";
import { useI18n } from "@/i18n/language";
import { LANGS, type Lang } from "@/i18n/messages";

const NAMES: Record<Lang, string> = { en: "English", es: "Español" };

export default function LanguageSwitcher() {
  const { lang, setLang, t } = useI18n();

  return (
    <Dropdown>
      <Dropdown.Trigger
        aria-label={`${t("nav.language")}: ${NAMES[lang]}`}
        className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-lg px-2.5 text-sm font-medium text-muted outline-none transition-colors hover:bg-default hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
      >
        <GlobeIcon />
        <span className="num text-xs font-semibold tracking-wide">{lang.toUpperCase()}</span>
        <ChevronIcon />
      </Dropdown.Trigger>
      <Dropdown.Popover placement="bottom end" className="min-w-36">
        <Dropdown.Menu
          aria-label={t("nav.language")}
          selectionMode="single"
          disallowEmptySelection
          selectedKeys={[lang]}
          onSelectionChange={(keys) => {
            if (keys === "all") return;
            const [next] = [...keys];
            if (next === "en" || next === "es") setLang(next);
          }}
        >
          {LANGS.map((code) => (
            <Dropdown.Item key={code} id={code} textValue={NAMES[code]}>
              {NAMES[code]}
              <Dropdown.ItemIndicator />
            </Dropdown.Item>
          ))}
        </Dropdown.Menu>
      </Dropdown.Popover>
    </Dropdown>
  );
}

function GlobeIcon() {
  return (
    <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="12" cy="12" r="10" />
      <path d="M2 12h20M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z" />
    </svg>
  );
}

function ChevronIcon() {
  return (
    <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="m6 9 6 6 6-6" />
    </svg>
  );
}
