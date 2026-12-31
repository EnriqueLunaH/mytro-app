"use client";

import { Button, Card, Checkbox, CheckboxGroup, Label } from "@heroui/react";
import { useMemo, useState } from "react";
import { translateMotivo } from "@/i18n/analysis";
import { useI18n } from "@/i18n/language";
import type { MessageKey } from "@/i18n/messages";
import { candidatosDe, sugerenciasDe, validarRevision, type DecisionHumana } from "@/lib/revision";
import type { BankTxn, PaymentEvent, ReconciliationResult, ReviewItem } from "@/lib/types";
import { LearningChoices } from "./LearningChoices";
import { anticipar, type VistaMemoria } from "./sesion-memoria";

const NINGUNA = "__ninguna__";

interface ReviewQueueProps {
  result: ReconciliationResult;
  evLabel: (eventId: string) => string;
  /** Mientras la memoria está ocupada se conservan las selecciones, pero no se puede confirmar. */
  vista: VistaMemoria;
  /** `autorizaciones`: huellas de los alias con evidencia en contra que la persona pidió recordar. */
  onConfirm: (itemId: string, decisiones: DecisionHumana[], autorizaciones: string[]) => void;
}

interface GrupoRevisionProps extends ReviewQueueProps {
  item: ReviewItem;
  movimientos: BankTxn[];
  evById: Map<string, PaymentEvent>;
}

function GrupoRevision({ result, item, movimientos, evById, evLabel, vista, onConfirm }: GrupoRevisionProps) {
  const { t, lang, locale } = useI18n();
  const { contexto, memoria, ocupada, confirmando } = vista;
  const [seleccion, setSeleccion] = useState<Record<string, string[]>>({});
  const [autorizaciones, setAutorizaciones] = useState<string[]>([]);
  const moneda = new Intl.NumberFormat(locale, { style: "currency", currency: "MXN", currencyDisplay: "narrowSymbol" });
  const candidatos = movimientos.map((tx) => candidatosDe(item, tx.id));
  // Una selección con facturas que ya no son candidatas se descarta completa: su suma dejó de valer.
  const obsoletas = movimientos.map((tx, i) => (seleccion[tx.id] ?? []).some((id) => id !== NINGUNA && !candidatos[i].includes(id)));
  const marcados = movimientos.map((tx, i) => (obsoletas[i] ? [] : seleccion[tx.id] ?? []));
  const elegir = (txnId: string, valores: string[]) => {
    setSeleccion((anterior) => ({ ...anterior, [txnId]: valores }));
    // Una autorización vale para la selección con la que se dio, aunque después se vuelva a ella.
    setAutorizaciones([]);
  };
  const decisiones = movimientos.map((tx, i) => ({
    txnId: tx.id,
    eventIds: marcados[i].includes(NINGUNA) ? [] : marcados[i],
  }));

  let mensaje: MessageKey | null = null;
  if (obsoletas.some(Boolean)) {
    mensaje = "review.outdated";
  } else if (marcados.some((valores) => valores.length === 0)) {
    mensaje = "review.pending";
  } else if (marcados.some((valores) => valores.length > 1 && valores.includes(NINGUNA))) {
    mensaje = "review.noneExclusive";
  } else {
    const codigo = validarRevision(result, item.id, decisiones);
    if (codigo) mensaje = `review.error.${codigo}` as MessageKey;
  }
  // El análisis recorre el reporte: solo se repite si cambian la selección, el reporte o la memoria.
  const valida = mensaje === null ? JSON.stringify(decisiones) : null;
  const propuestas = useMemo(
    () => (valida ? anticipar({ contexto, memoria }, result, item.id, JSON.parse(valida) as DecisionHumana[], `${result.periodo}-01`) : []),
    [valida, contexto, memoria, result, item.id],
  );
  const autorizar = (huella: string, recordar: boolean) =>
    setAutorizaciones((anteriores) => [...anteriores.filter((otra) => otra !== huella), ...(recordar ? [huella] : [])]);
  if (ocupada) mensaje = confirmando ? "review.confirming" : "review.busy";

  return (
    <Card variant="secondary">
      <Card.Header>
        <Card.Title>{translateMotivo(item.motivo, lang)}</Card.Title>
        {item.sugerencia && <Card.Description>{t("review.suggestion", { text: item.sugerencia })}</Card.Description>}
      </Card.Header>
      <Card.Content className="grid gap-4 text-sm md:grid-cols-2">
        {movimientos.map((tx, i) => {
          const direccion = tx.tipo === "abono" ? "ingreso" : "egreso";
          const sugerencias = sugerenciasDe(item, tx.id);
          return (
            <div key={tx.id}>
              <p className="num mb-2">
                {tx.fecha} · {moneda.format(tx.monto)} · {tx.descripcion}
              </p>
              {sugerencias.length > 0 && (
                <div className="mb-3 flex flex-col items-start gap-2">
                  <p className="text-sm text-muted">{t("review.truncated")}</p>
                  <div className="flex flex-wrap gap-2">
                    {sugerencias.map((ids) => (
                      <Button key={ids.join("|")} size="sm" variant="secondary" onPress={() => elegir(tx.id, ids)}>
                        {t("review.useSuggestion", { text: ids.map((id) => evById.get(id)!.folio ?? evLabel(id)).join(" + ") })}
                      </Button>
                    ))}
                  </div>
                </div>
              )}
              <CheckboxGroup
                value={marcados[i]}
                onChange={(valores) => elegir(tx.id, valores)}
              >
                <Label>{t("review.choose")}</Label>
                {candidatos[i].map((id) => evById.get(id)!).filter((ev) => ev.direccion === direccion).map((ev) => (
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
        <LearningChoices
          result={result}
          propuestas={propuestas}
          autorizaciones={autorizaciones}
          onAutorizar={autorizar}
          temporal={!contexto}
          isDisabled={ocupada}
        />
        {mensaje && <p className="text-sm text-muted" role="status">{t(mensaje)}</p>}
        <Button isDisabled={mensaje !== null} onPress={() => onConfirm(item.id, decisiones, autorizaciones)}>
          {t("review.confirm")}
        </Button>
      </Card.Footer>
    </Card>
  );
}

export function ReviewQueue({ result, evLabel, vista, onConfirm }: ReviewQueueProps) {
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
          evById={evById}
          evLabel={evLabel}
          vista={vista}
          onConfirm={onConfirm}
        />
      ))}
    </div>
  );
}
