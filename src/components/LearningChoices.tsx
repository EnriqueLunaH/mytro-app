"use client";

import { Description, Label, Radio, RadioGroup } from "@heroui/react";
import { useI18n } from "@/i18n/language";
import { advertida, type PropuestaAlias } from "@/lib/aprendizaje";
import { tokensAlias } from "@/lib/memoria";
import type { ReconciliationResult } from "@/lib/types";

interface LearningChoicesProps {
  result: ReconciliationResult;
  propuestas: PropuestaAlias[];
  /** Huellas de las advertidas que la persona aceptó recordar. */
  autorizaciones: string[];
  onAutorizar: (huella: string, recordar: boolean) => void;
  /** El reporte no tiene una memoria propia: lo aprendido no pasa a otros meses. */
  temporal: boolean;
  isDisabled: boolean;
}

/** Qué recordaría Mytro al confirmar un grupo y, si hay evidencia en contra, la decisión de recordarlo o no. */
export function LearningChoices({ result, propuestas, autorizaciones, onAutorizar, temporal, isDisabled }: LearningChoicesProps) {
  const { t, locale } = useI18n();
  const moneda = new Intl.NumberFormat(locale, { style: "currency", currency: "MXN", currencyDisplay: "narrowSymbol" });
  const txn = (id: string) => result.txns.find((tx) => tx.id === id)!;
  const facturas = (ids: string[]) => ids.map((id) => result.events.find((ev) => ev.id === id)!).map((ev) => ev.folio ?? ev.concepto).sort().join(" + ");
  const palabras = (txnId: string) => tokensAlias(txn(txnId).descripcion)?.join(" ") ?? "";
  // Un CFDI sin nombre deja el RFC en su lugar, y aquí no se muestra.
  const cliente = ({ alias }: PropuestaAlias) => (alias.nombre === alias.rfc ? t("learn.unnamed") : alias.nombre);
  const dudosas = propuestas.filter(advertida).length;

  return (
    <div className="flex w-full flex-col gap-3 text-sm">
      {/* Fuera de las opciones y siempre presente: solo se anuncia el aviso, no cada cambio de opción. */}
      <p role="status" className={dudosas ? "font-medium" : "sr-only"}>{dudosas ? t("learn.pending", { n: dudosas }) : ""}</p>
      {propuestas.map((propuesta) => {
        const { alias, evidencia, duda, huella } = propuesta;
        const words = alias.tokens.join(" ");
        const client = cliente(propuesta);
        if (!duda) return <p key={huella} className="text-muted">{t("learn.plain", { words, client })}</p>;
        const origen = txn(duda.movimiento);
        const datos = { words, client, date: origen.fecha, amount: moneda.format(origen.monto), invoices: facturas(duda.eventIds) };
        return (
          <div key={huella} className="flex flex-col gap-3 border-t border-border pt-3">
            <p>
              {evidencia === "contradiccion-directa"
                ? t("learn.direct", { ...datos, other: duda.contraparte || t("learn.unnamed") })
                : t("learn.related", { ...datos, payer: palabras(duda.disputado), disputed: facturas(duda.disputadas) })}{" "}
              {t("learn.maybe")}
            </p>
            <RadioGroup
              value={autorizaciones.includes(huella) ? "recordar" : "solo"}
              onChange={(valor) => onAutorizar(huella, valor === "recordar")}
              isDisabled={isDisabled}
            >
              <Label>{t("learn.question", { words, client })}</Label>
              {(["solo", "recordar"] as const).map((valor) => (
                <Radio key={valor} value={valor}>
                  <Radio.Content>
                    <Radio.Control>
                      <Radio.Indicator />
                    </Radio.Control>
                    {t(`learn.${valor}`)}
                  </Radio.Content>
                  <Description>{t(valor === "recordar" && temporal ? "learn.recordar.temporal" : `learn.${valor}.help`)}</Description>
                </Radio>
              ))}
            </RadioGroup>
          </div>
        );
      })}
    </div>
  );
}
