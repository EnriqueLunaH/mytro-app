"use client";

import { Button, Card, Chip } from "@heroui/react";
import { useI18n } from "@/i18n/language";
import { enConflicto, type MemoriaAlias } from "@/lib/memoria";

export function MemoryPanel({
  memoria,
  onForget,
  onForgetAll,
}: {
  memoria: MemoriaAlias;
  onForget: (indice: number) => void;
  onForgetAll: () => void;
}) {
  const { t } = useI18n();

  return (
    <Card>
      <Card.Header className="gap-1.5">
        <Card.Title>{t("memory.title")}</Card.Title>
        <Card.Description>{t("memory.description")}</Card.Description>
      </Card.Header>
      <Card.Content>
        <ul className="flex flex-col gap-3">
          {memoria.alias.map((alias, indice) => {
            const palabras = alias.tokens.join(" ");
            return (
              <li key={`${alias.rfc}/${palabras}`} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border px-3 py-2 text-sm">
                <div className="flex flex-col gap-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span><span className="num">{palabras}</span> → {alias.nombre} ({alias.rfc})</span>
                    {enConflicto(memoria, alias) && (
                      <Chip size="sm" variant="soft" color="warning">
                        {t("memory.conflict")}
                      </Chip>
                    )}
                  </div>
                  <p className="text-xs text-muted">{t("memory.learnedIn", { period: alias.periodo })}</p>
                  <p className="text-xs text-muted">{t("memory.example", { text: alias.ejemplo })}</p>
                </div>
                <Button size="sm" variant="outline" onPress={() => onForget(indice)}>
                  {t("memory.forget")}
                </Button>
              </li>
            );
          })}
        </ul>
      </Card.Content>
      <Card.Footer>
        <Button
          variant="outline"
          onPress={() => {
            if (window.confirm(t("memory.forgetAllConfirm"))) onForgetAll();
          }}
        >
          {t("memory.forgetAll")}
        </Button>
      </Card.Footer>
    </Card>
  );
}
