"use client";

import { Button, Card, Checkbox, CheckboxGroup, Label } from "@heroui/react";
import { useState } from "react";
import { translateMotivo } from "@/i18n/analysis";
import { useI18n } from "@/i18n/language";
import type { MessageKey } from "@/i18n/messages";
import { validarRevision, type DecisionHumana } from "@/lib/revision";
import type { BankTxn, PaymentEvent, ReconciliationResult, ReviewItem } from "@/lib/types";

const NINGUNA = "__ninguna__";

interface ReviewQueueProps {
  result: ReconciliationResult;
  evLabel: (eventId: string) => string;
  onConfirm: (itemId: string, decisiones: DecisionHumana[]) => void;
}

interface GrupoRevisionProps extends ReviewQueueProps {
  item: ReviewItem;
  movimientos: BankTxn[];
  candidatos: PaymentEvent[];
}

function GrupoRevision({ result, item, movimientos, candidatos, evLabel, onConfirm }: GrupoRevisionProps) {
  const { t, lang, locale } = useI18n();
  const [seleccion, setSeleccion] = useState<Record<string, string[]>>({});
  const moneda = new Intl.NumberFormat(locale, { style: "currency", currency: "MXN", currencyDisplay: "narrowSymbol" });
  const marcados = movimientos.map((tx) => seleccion[tx.id] ?? []);
  const decisiones = movimientos.map((tx, i) => ({
    txnId: tx.id,
    eventIds: marcados[i].includes(NINGUNA) ? [] : marcados[i],
  }));

  let mensaje: MessageKey | null = null;
  if (marcados.some((valores) => valores.length === 0)) {
    mensaje = "review.pending";
  } else if (marcados.some((valores) => valores.length > 1 && valores.includes(NINGUNA))) {
    mensaje = "review.noneExclusive";
  } else {
    const codigo = validarRevision(result, item.id, decisiones);
    if (codigo) mensaje = `review.error.${codigo}` as MessageKey;
  }

  return (
    <Card variant="secondary">
      <Card.Header>
        <Card.Title>{translateMotivo(item.motivo, lang)}</Card.Title>
        {item.sugerencia && <Card.Description>{t("review.suggestion", { text: item.sugerencia })}</Card.Description>}
      </Card.Header>
      <Card.Content className="grid gap-4 text-sm md:grid-cols-2">
        {movimientos.map((tx, i) => {
          const direccion = tx.tipo === "abono" ? "ingreso" : "egreso";
          return (
            <div key={tx.id}>
              <p className="num mb-2">
                {tx.fecha} · {moneda.format(tx.monto)} · {tx.descripcion}
              </p>
              <CheckboxGroup
                value={marcados[i]}
                onChange={(valores) => setSeleccion((anterior) => ({ ...anterior, [tx.id]: valores }))}
              >
                <Label>{t("review.choose")}</Label>
                {candidatos.filter((ev) => ev.direccion === direccion).map((ev) => (
                  <Checkbox key={ev.id} value={ev.id}>
                    <Checkbox.Content>
                      <Checkbox.Control>
                        <Checkbox.Indicator />
                      </Checkbox.Control>
                      <Label>{evLabel(ev.id)} · <span className="num">{moneda.format(ev.monto)}</span> · {ev.concepto}</Label>
                    </Checkbox.Content>
                  </Checkbox>
                ))}
                <Checkbox value={NINGUNA}>
                  <Checkbox.Content>
                    <Checkbox.Control>
                      <Checkbox.Indicator />
                    </Checkbox.Control>
                    <Label>{t("review.noneOfThese")}</Label>
                  </Checkbox.Content>
                </Checkbox>
              </CheckboxGroup>
            </div>
          );
        })}
      </Card.Content>
      <Card.Footer className="flex flex-col items-start gap-3">
        {mensaje && <p className="text-sm text-muted" role="status">{t(mensaje)}</p>}
        <Button isDisabled={mensaje !== null} onPress={() => onConfirm(item.id, decisiones)}>
          {t("review.confirm")}
        </Button>
      </Card.Footer>
    </Card>
  );
}

export function ReviewQueue({ result, evLabel, onConfirm }: ReviewQueueProps) {
  const { t } = useI18n();
  if (result.review.length === 0) return <p className="text-sm text-muted">{t("review.none")}</p>;

  const txById = new Map(result.txns.map((tx) => [tx.id, tx]));
  const evById = new Map(result.events.map((ev) => [ev.id, ev]));

  return (
    <div className="flex flex-col gap-3">
      {result.review.map((item) => (
        <GrupoRevision
          key={item.id}
          result={result}
          item={item}
          movimientos={item.txnIds.map((id) => txById.get(id)!)}
          candidatos={item.eventIds.map((id) => evById.get(id)!)}
          evLabel={evLabel}
          onConfirm={onConfirm}
        />
      ))}
    </div>
  );
}
