# ¿Por qué esta idea? — Conciliador CFDI con agentes de IA

> Proyecto para el **Zyrelyx Global AI Hackathon** (1–7 dic 2026).
> Nombre de trabajo: **Mytro** — conciliación contable automática para pequeños negocios en un país con facturación electrónica obligatoria.

## 1. El problema en una frase

Cada mes, millones de freelancers y pymes en México tienen que **cuadrar sus facturas electrónicas (CFDI) contra los movimientos de su banco** y detectar errores antes de declarar impuestos. Hoy lo hacen a mano en Excel o le pagan a un contador por hacerlo.

### Por qué duele
- **Es obligatorio.** En México toda venta o gasto deducible necesita un CFDI (un XML timbrado por el SAT). Si un gasto no tiene factura, o la factura no coincide con el pago, **no es deducible** y pagas más impuestos.
- **Es tedioso y propenso a errores.** Montos que no coinciden por centavos, pagos que cubren varias facturas, facturas "PPD" (pago en parcialidades) a las que les falta el *complemento de pago*, facturas canceladas que siguen en tu lista, RFC equivocados…
- **Los estados de cuenta no son estándar.** Cada banco usa un formato distinto de PDF o CSV y las descripciones son crípticas ("SPEI RECIBIDO 0012345 BBVA REF 8812").
- **Es un mercado enorme.** México tiene millones de contribuyentes en RESICO y personas físicas con actividad empresarial, la gran mayoría sin herramientas de contabilidad automatizada.

## 2. Por qué esta idea encaja con la rúbrica del hackathon

| Criterio (peso) | Cómo lo atacamos |
|---|---|
| **Arquitectura técnica (35 %)** | Sistema multiagente **híbrido**: código determinista donde se necesita exactitud (leer XML, sumar montos, reglas fiscales) y LLM solo donde aporta (leer estados de cuenta desordenados, desempatar coincidencias ambiguas, explicar hallazgos). Salidas estructuradas validadas con esquemas, umbrales de confianza, manejo de errores y una traza visible de cada paso de cada agente. |
| **Innovación y originalidad (25 %)** | No es "chatea con tu PDF". Casi nadie en un hackathon global va a atacar la facturación electrónica mexicana. La idea de usar los CFDI como **verdad exacta** para **medir** la precisión del agente es poco común. |
| **Utilidad real y escalabilidad (25 %)** | Ataca un flujo de trabajo concreto y recurrente (cierre mensual) con un usuario claro (freelancer, pyme, despacho contable). El mismo patrón sirve para cualquier país con facturación electrónica (Brasil, Chile, Colombia, India, la UE con e-invoicing). |
| **Ejecución y demo (15 %)** | Demo de 3 minutos muy visual: subes archivos → ves a los agentes trabajar → reporte con alertas. Botón "probar con datos de ejemplo" para que el juez la use sin registrarse. |

## 3. La ventaja que pocos tendrán: precisión medible

Un CFDI es un XML con datos exactos (monto, fecha, RFC, UUID). Eso nos permite:
1. Generar casos de prueba con **respuesta correcta conocida** (qué factura corresponde a qué movimiento).
2. Correr el pipeline y **medir de verdad** la precisión del extractor bancario y del conciliador.
3. Mostrar esas métricas en la app y en el README.

Los jueces son ingenieros; un número medido y reproducible pesa más que cualquier afirmación. **Regla de oro:** solo publicamos métricas que salgan de correr el código (las reglas descalifican por inventar resultados).

## 4. Arquitectura en una vista

```
 XML CFDI ──► [Parser CFDI]  (determinista, sin LLM)  ──┐
                                                       ├─► [Conciliador] ──► [Auditor] ──► Reporte + cola de revisión
 PDF/CSV  ──► [Extractor bancario] (Claude, JSON     ──┘   reglas primero,   reglas fiscales
              validado con esquema; CSV sin LLM)           LLM solo para     + explicación
                                                           casos ambiguos
```

| Agente | Qué hace | ¿LLM? |
|---|---|---|
| Parser CFDI | Lee los XML: emisor, receptor, total, método de pago (PUE/PPD), tipo de comprobante, UUID | No |
| Extractor bancario | Convierte un estado de cuenta en movimientos estructurados | Sí, para PDF; CSV con código |
| Conciliador | Empareja facturas ↔ movimientos por monto, fecha y RFC/nombre; desempata con LLM | Híbrido |
| Auditor | Marca problemas: PPD sin complemento, gasto sin factura, factura sin pago, cancelada, RFC distinto | Reglas (+ LLM para explicar) |
| Cola de revisión | Lo que sale con baja confianza va a un humano en vez de adivinar | — |

## 5. Riesgos y cómo los mitigamos

| Riesgo | Mitigación |
|---|---|
| Un juez extranjero no sabe qué es un CFDI | README y video abren con el problema universal; glosario corto. |
| Tres días es poco tiempo | Alcance cerrado: conciliación + auditoría. **No** calculamos impuestos ni declaramos. |
| Datos reales son privados | Generamos CFDI y estados de cuenta sintéticos realistas (RFC genéricos de prueba). |
| La app depende de la API de Claude | Los pasos deterministas funcionan sin LLM; el demo con CSV corre aunque falle la API. |

## 6. Qué queda fuera (a propósito)
- Cálculo de ISR/IVA y presentación de declaraciones.
- Descarga automática de CFDI desde el portal del SAT (requiere e.firma del usuario).
- Conexión directa a bancos.

Están en el roadmap del README, pero no compiten por tiempo con lo que los jueces sí van a evaluar.
