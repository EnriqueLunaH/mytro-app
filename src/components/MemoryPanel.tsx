"use client";

import { Button, Card, Chip } from "@heroui/react";
import { useI18n } from "@/i18n/language";
import { enConflicto, type AliasAprendido, type MemoriaAlias } from "@/lib/memoria";
import { tiene } from "./sesion-memoria";

export function MemoryPanel({
  memoria,
  guardada,
  ocupada,
  contexto,
  onForget,
  onForgetAll,
}: {
  memoria: MemoriaAlias;
  /** Lo que se comprobó que está en el navegador; el resto se marca como no guardado. */
  guardada: MemoriaAlias;
  ocupada: boolean;
  /** Nombre del contexto al que pertenece esta memoria, ya traducido. */
  contexto: string;
  onForget: (alias: AliasAprendido) => void;
  onForgetAll: () => void;
}) {
  const { t } = useI18n();

  return (
    <Card>
      <Card.Header className="gap-1.5">
        <Card.Title>{t("memory.title")}</Card.Title>
        <Card.Description>
          <span className="block font-medium text-foreground">{t("memory.context", { context: contexto })}</span>
          {t("memory.description")}
        </Card.Description>
      </Card.Header>
      <Card.Content>
        <ul className="flex flex-col gap-3">
          {memoria.alias.map((alias) => {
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
                    {!tiene(guardada, alias) && (
                      <Chip size="sm" variant="soft" color="warning">
                        {t("memory.unsaved")}
                      </Chip>
                    )}
                  </div>
                  <p className="text-xs text-muted">{t("memory.learnedIn", { period: alias.periodo })}</p>
                  <p className="text-xs text-muted">{t("memory.example", { text: alias.ejemplo })}</p>
                </div>
                <Button
                  size="sm"
                  variant="outline"
                  isDisabled={ocupada}
                  onPress={() => {
                    if (window.confirm(t("memory.forgetConfirm", { text: palabras }))) onForget(alias);
                  }}
                >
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
          isDisabled={ocupada}
          onPress={() => {
            if (window.confirm(t("memory.forgetAllConfirm", { context: contexto }))) onForgetAll();
          }}
        >
          {t("memory.forgetAll")}
        </Button>
      </Card.Footer>
    </Card>
  );
}
