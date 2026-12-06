# ¿Por qué esta idea? — Conciliador CFDI con agentes de IA

> Nombre de trabajo: **Mytro** — conciliación contable automática para pequeños negocios en un país con facturación electrónica obligatoria.

## 1. El problema en una frase

Cada mes, millones de freelancers y pymes en México tienen que **cuadrar sus facturas electrónicas (CFDI) contra los movimientos de su banco** y detectar errores antes de declarar impuestos. Hoy lo hacen a mano en Excel o le pagan a un contador por hacerlo.

### Por qué duele
- **Es obligatorio.** En México toda venta o gasto deducible necesita un CFDI (un XML timbrado por el SAT). Si un gasto no tiene factura, o la factura no coincide con el pago, **no es deducible** y pagas más impuestos.
- **Es tedioso y propenso a errores.** Montos que no coinciden por centavos, pagos que cubren varias facturas, facturas "PPD" (pago en parcialidades) a las que les falta el *complemento de pago*, facturas canceladas que siguen en tu lista, RFC equivocados…
- **Los estados de cuenta no son estándar.** Cada banco usa un formato distinto de PDF o CSV y las descripciones son crípticas ("SPEI RECIBIDO 0012345 BBVA REF 8812").
- **Es un mercado enorme.** México tiene millones de contribuyentes en RESICO y personas físicas con actividad empresarial, la gran mayoría sin herramientas de contabilidad automatizada.

## 2. Por qué esta idea vale la pena

| Criterio | Cómo lo atacamos |
|---|---|
| **Arquitectura técnica** | Sistema multiagente **híbrido**: código determinista donde se necesita exactitud (leer XML, sumar montos, reglas fiscales) y LLM solo donde aporta (leer estados de cuenta desordenados, desempatar coincidencias ambiguas, explicar hallazgos). Salidas estructuradas validadas con esquemas, umbrales de confianza, manejo de errores y una traza visible de cada paso de cada agente. Los agentes no dependen de un modelo: Gemini o Claude detrás de una misma interfaz. |
| **Innovación y originalidad** | No es "chatea con tu PDF". Casi nadie está atacando la facturación electrónica mexicana con agentes de IA. La idea de usar los CFDI como **verdad exacta** para **medir** la precisión del agente es poco común. Y lo demostramos con una **ablación**: el mismo problema resuelto por un solo prompt "wrapper" contra nuestro diseño híbrido, medidos con la misma respuesta correcta. |
| **Utilidad real y escalabilidad** | Ataca un flujo de trabajo concreto y recurrente (cierre mensual) con un usuario claro (freelancer, pyme, despacho contable). El mismo patrón sirve para cualquier país con facturación electrónica (Brasil, Chile, Colombia, India, la UE con e-invoicing). La IA se llama solo para lo ambiguo, así que el costo no crece con cada fila: casi todo se concilia con reglas. |
| **Ejecución y demo** | Demo de 3 minutos muy visual: subes archivos → ves a los agentes trabajar → reporte con alertas. Botón "probar con datos de ejemplo" para que cualquiera la use sin registrarse. |

## 3. La ventaja que pocos tendrán: precisión medible

Un CFDI es un XML con datos exactos (monto, fecha, RFC, UUID). Eso nos permite:
1. Generar casos de prueba con **respuesta correcta conocida** (qué factura corresponde a qué movimiento).
2. Correr el pipeline y **medir de verdad** la precisión del extractor bancario y del conciliador.
3. Mostrar esas métricas en la app y en el README.

Los jueces son ingenieros; un número medido y reproducible pesa más que cualquier afirmación. **Regla de oro:** solo publicamos métricas que salgan de correr el código (las reglas descalifican por inventar resultados).

### La ablación: ¿por qué no le damos todo al LLM y ya?

Es la primera pregunta que hará cualquiera. `npm run eval` la responde con datos: además de nuestros modos, corre un **baseline "solo LLM"** ([`src/lib/baseline.ts`](src/lib/baseline.ts)), que es lo que haría un wrapper genérico: un solo prompt con los XML crudos y los movimientos, el mismo catálogo de hallazgos que usa el Auditor, salida JSON con esquema y **ninguna** regla ni verificación. Se mide con la misma respuesta correcta y la tabla muestra, por modo:

- precisión y cobertura de conciliaciones y de hallazgos;
- **IDs inventados**: referencias a CFDI o movimientos que no existen (alucinaciones);
- tiempo y tokens enviados al modelo (en la capa gratis de Gemini el costo es 0, así que los tokens son la medida útil).

La hipótesis que queremos demostrar (o corregir si los números dicen otra cosa): el híbrido nunca afirma algo falso y cuesta una fracción, porque la IA solo ve los casos ambiguos. Ese contraste es el corazón del pitch.

**Primeros resultados (5 dic, capa gratis de Gemini, una corrida por modo):**

| Modo | Modelo | Hallazgos encontrados | Tiempo |
|---|---|---|---|
| Híbrido (reglas + resolutor) | gemini-3.5-flash-lite | 8 de 8 | 1.4 s |
| Solo LLM (ablación) | gemini-3.5-flash-lite | **6 de 8** | 3.0 s |
| Híbrido (reglas + resolutor) | gemini-3.6-flash | 8 de 8 | 3.9 s |
| Solo LLM (ablación) | gemini-3.6-flash | 8 de 8 | 31.3 s |

Lectura honesta:
- Con el modelo pequeño, el híbrido encuentra todo y el wrapper no: solo, Flash-Lite omitió la factura PPD pagada sin complemento y el gasto en efectivo mayor a $2,000, en dos corridas distintas.
- Un modelo más grande, solo, también acierta en este dataset. Con 17 CFDI y un empate, esta tabla no distingue los dos diseños en precisión, solo en latencia. Por eso hicimos el benchmark difícil.

**Meses difíciles con semilla (5 dic, `npm run eval:dificil`, 3 meses distintos por tamaño):** [`src/lib/stress.ts`](src/lib/stress.ts) genera cada mes junto con su respuesta correcta: nombres que el banco abrevia o corta, facturas del mismo monto al mismo cliente, un depósito que paga 2 o 3 de 4 facturas abiertas, complementos que cubren varias PPD, PUE de octubre cobradas en noviembre, CFDI a otro RFC, efectivo, S01 y movimientos que no llevan CFDI.

| Tamaño | Modo | Modelo | Conciliaciones falsas (suma) | Hallazgos P / R | Tiempo prom. |
|---|---|---|---|---|---|
| ~25 CFDI | Híbrido | flash-lite | 0 | 100 % / 100 % | 1.3 s |
| | Solo LLM | flash-lite | **10** | 69.0 % / 58.9 % | 4.1 s |
| | Híbrido | 3.6-flash | 0 | 100 % / 100 % | 4.5 s |
| | Híbrido | qwen3.8-27b (Groq) | 0 | 100 % / 100 % | 1.3 s |
| | Solo LLM | 3.6-flash | 1 (+1 UUID inventado) | 100 % / 100 % | 43.7 s |
| ~49 CFDI | Híbrido | flash-lite | 0 | 100 % / 100 % | 1.1 s |
| | Solo LLM | flash-lite | **12** | 85.9 % / 47.4 % | 6.4 s |
| | Híbrido | 3.6-flash | 0 | 100 % / 100 % | 6.7 s |
| | Híbrido | qwen3.8-27b (Groq) | 0 | 100 % / 100 % | 1.2 s ¹ |
| | Solo LLM | 3.6-flash | 0 | 100 % / 95.1 % | 103.2 s |
| ~123 CFDI | Híbrido | flash-lite | 0 | 97.4 % / 100 % | 2.1 s |
| | Solo LLM | flash-lite | **36** | 57.7 % / **26.4 %** | 14.6 s |
| | ambos | 3.6-flash | sin medir: la capa gratis da 20 peticiones al día a este modelo; el reintento del 6 dic recibió 503 (saturado) y luego 429 | | |
| | Híbrido | qwen3.8-27b (Groq) | 0 | 97.4 % / 100 % | — ¹ |

¹ La capa gratis de Groq da 8,000 tokens por minuto y el resolutor manda hasta 4 empates a la vez, así que algunos meses recibieron 429. La evaluación espera y reintenta en vez de dejar el mes sin medir; un mes que esperó no entra en el tiempo promedio, porque su tiempo mide el límite del plan y no al modelo. Quedaron 2 de 3 meses en ~49 CFDI y ninguno en ~123. Qwen solo no se corrió: el prompt único de la ablación necesita 22–105 mil tokens y no cabe en ese límite.

El argumento, corregido con estos datos:
- **Con el mismo modelo barato, el híbrido es más correcto, no solo más rápido:** 0 conciliaciones falsas contra 58 en 9 meses; solo, Flash-Lite omitió las 24 PPD sin complemento, 36 de 41 PUE sin pago, 21 de 24 CFDI a otro RFC y 20 de 24 gastos en efectivo mayores a $2,000.
- **Con un modelo fuerte, solo se acerca hasta ~50 CFDI**, pero el híbrido lo iguala o supera con 10–15 veces menos tiempo y ~15 veces menos tokens, y el híbrido con el modelo barato también le gana en precisión.
- **El híbrido no depende de Gemini:** con Qwen 3.8 27B (otro proveedor, pesos abiertos) detrás de las mismas reglas dio los mismos resultados que con Flash-Lite en los 9 meses, enviando 2–8 mil tokens por mes, que caben en la capa gratis de Groq; el prompt único del wrapper (22–105 mil) no cabe.
- **Sin medir:** 3.6-flash en ~125 CFDI. Se agotó la cuota diaria y el reintento del 6 dic recibió 503 (saturado); quedan como "sin medir", no como falla.
- **Lo que el híbrido falla:** en un mes, un depósito que pagaba 3 facturas coincidía al centavo con otra factura ajena; la regla de suma no corrió y salieron 4 hallazgos falsos (ninguna conciliación falsa). No ajustamos las reglas al generador.
- El generador es nuestro y puede compartir puntos ciegos con nuestras reglas; por eso tiene semilla y está abierto.
- En la capa gratis, la latencia depende de la demanda más que del tamaño del modelo: `gemini-3.8-flash` llegó a tardar 55 s en una petición trivial. Por eso el modelo por defecto es `gemini-3.5-flash-lite`.

### Aprendizaje de la revisión humana entre meses

Cuando la descripción bancaria es insuficiente para reconocer a la contraparte, una confirmación humana puede enseñar un alias que asocia palabras de esa descripción con su RFC. Mytro exige coincidencias por palabras completas y omite los alias en conflicto. La persona puede borrar los alias guardados en su navegador. La evaluación usa solo reglas y una revisión simulada con la respuesta correcta, sobre 3 semillas de un generador diseñado para este escenario. Las cifras corresponden a meses sintéticos. Si un pagador aprendido empieza a pagar facturas del mismo monto de otro cliente, Mytro puede asignar el pago al cliente original. Olvidar el alias evita que se aplique en futuras conciliaciones.

| Mes | Grupos en revisión sin memoria | Grupos en revisión con memoria | Conciliaciones por alias aprendido | Conciliaciones falsas (ambos brazos) | Precisión de hallazgos antes de la revisión, sin memoria → con memoria |
|---|---|---|---|---|---|
| 1 | 6 | 6 | 0 | 0 | 40.0 % → 40.0 % |
| 2 | 6 | 3 | 9 | 0 | 40.0 % → 100.0 % |
| 3 | 6 | 3 | 9 | 0 | 40.0 % → 100.0 % |

## 4. Arquitectura en una vista

```
 XML CFDI ──► [Parser CFDI]  (determinista, sin LLM)  ──┐
                                                       ├─► [Conciliador] ──► [Auditor] ──► Reporte + cola de revisión
 PDF/CSV  ──► [Extractor bancario] (LLM, JSON        ──┘   reglas primero,   reglas fiscales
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
| Orquestador | Reparte un **plazo de tiempo** entre los agentes, aplica la cuota de IA y deja avisos en la traza | No |

### Cómo falla con gracia

| Falla | Qué pasa | Dónde |
|---|---|---|
| La API del LLM no responde, da 429 (también al agotar la cuota gratis) o 5xx | Con respaldo configurado, la petición va a Qwen (Groq u Ollama); si no, el SDK reintenta con backoff. Si aun así falla, los empates van a revisión humana y el resto del reporte sale igual | `ai/fallback.ts`, `ai/gemini.ts`, `ai/claude.ts`, `reconcile.ts` |
| Gemini se cuelga por saturación de la capa gratis | Con respaldo, tiene a lo más 25 s por llamada y luego responde Qwen dentro del mismo plazo; la traza marca qué pasos respondió el respaldo | `ai/fallback.ts` |
| Una llamada tardaría más que el límite de la función (120 s) | Plazo compartido por petición: cada llamada usa solo el tiempo que queda; la autocorrección del extractor se salta si no hay tiempo | `deadline.ts`, `ai/types.ts` (`ensureTime`) |
| El modelo rechaza la petición | Respaldo del lado del servidor (`fallbacks: "default"`); si aun así rechaza, error claro | `llm.ts` |
| La salida no cumple el esquema | Se descarta, nunca se usa a medias | `llm.ts` |
| La IA inventa un id o decide con poca confianza | Solo se aceptan pares candidatos y confianza ≥ 0.75; lo demás va a revisión | `reconcile.ts` |
| El extractor lee mal un movimiento | La cadena de saldos lo detecta; una ronda de autocorrección con las filas exactas | `bank-csv.ts`, `llm.ts` |
| Alguien abusa del endpoint público | Cuota de IA por IP y por día; un CSV degrada a solo reglas, un PDF recibe 429; tope de 30 páginas | `limits.ts`, `route.ts` |
| Varios empates a la vez | Se consultan en paralelo (máximo 4) y se aplican en orden fijo | `reconcile.ts` (`mapLimit`) |
| Un alias aprendido coincide con dos clientes distintos | Se ignoran ambos alias y el empate va a revisión | `memoria.ts` |

## 5. Riesgos y cómo los mitigamos

| Riesgo | Mitigación |
|---|---|
| Alguien de fuera de México no sabe qué es un CFDI | README y video abren con el problema universal; glosario corto. |
| Tres días es poco tiempo | Alcance cerrado: conciliación + auditoría. **No** calculamos impuestos ni declaramos. |
| Datos reales son privados | Generamos CFDI y estados de cuenta sintéticos realistas (RFC genéricos de prueba). |
| La app depende de la API de un LLM | Los pasos deterministas funcionan sin LLM; el demo con CSV corre aunque falle la API. Los agentes no dependen de un proveedor: Gemini o Claude se eligen por configuración, y Qwen (vía Groq u Ollama) entra de respaldo si Gemini está saturado. |
| No hay presupuesto para pagar una API | Gemini (Google AI Studio) tiene capa gratis y la app casi no llama al LLM (una llamada por empate, una o dos por PDF). La cuota por IP y por día protege esa capa gratis. |
| La capa gratis de Gemini puede usar los datos enviados para mejorar los productos de Google | Aviso en la pantalla de subida: solo datos de prueba o anonimizados. Con datos reales, capa de pago o Claude. |
| La app desplegada gasta nuestra clave sin control | Cuota por IP y por día, tope de páginas del PDF y de tamaño del texto. |
| La función se corta a mitad de una llamada y el usuario ve un error genérico | Plazo compartido que respeta el límite de la función; la UI muestra el código si la respuesta no es JSON. |
| Alguien piensa que es "otro wrapper" | Ablación medida contra un baseline de un solo prompt (sección 3). |
| La parte con IA nunca se probó contra la API real | Correr `npm run eval` con clave antes del video y publicar el resultado tal cual. |
| No todos leen español | README en inglés; pendiente: interfaz y video en inglés. |

## 6. Qué queda fuera (a propósito)
- Cálculo de ISR/IVA y presentación de declaraciones.
- Descarga automática de CFDI desde el portal del SAT (requiere e.firma del usuario).
- Conexión directa a bancos.

Están en el roadmap del README, pero no compiten por tiempo con el núcleo del producto.

## 7. Estado y plan (actualizado el 5 de diciembre de 2026)

Ya está hecho:
- [x] Pipeline completo: parser CFDI, extractor (CSV sin IA, PDF/texto con LLM), conciliador con resolutor IA, auditor, cola de revisión y traza.
- [x] Evaluación reproducible contra la respuesta correcta (`npm run eval`).
- [x] Plazo de tiempo compartido por petición, errores del SDK traducidos y resolutor en paralelo con tope.
- [x] Cuota de IA por IP y por día, tope de páginas del PDF, archivos omitidos visibles en la traza.
- [x] Baseline "solo LLM" para la ablación, con conteo de IDs inventados y costo estimado.
- [x] Meses difíciles con semilla (~25, ~50 y ~125 CFDI) para la ablación, con chequeo en CI de 0 conciliaciones falsas.
- [x] Híbrido medido con Qwen vía Groq en los 9 meses difíciles: mismos resultados que con Flash-Lite.
- [ ] Medir gemini-3.6-flash solo en ~125 CFDI (sin medir: cuota diaria agotada y, al reintentar, API saturada).
- [x] Proveedor de IA intercambiable (`src/lib/ai/`): Gemini por defecto (capa gratis) y Claude como alternativa, con las mismas validaciones y pruebas.
- [x] Respaldo híbrido: si Gemini no responde, Qwen (`qwen/qwen3.8-27b` vía Groq, u Ollama en local con `MYTRO_FALLBACK_BASE_URL`) contesta la misma petición (`ai/compat.ts`, `ai/fallback.ts`).
- [x] CI en GitHub Actions: tipos, lint, pruebas, evaluación sin IA (falla si baja la precisión) y build.
- [x] Cola de revisión interactiva y memoria de alias entre meses, medida con npm run eval:memoria

Falta, en orden de prioridad:
1. Desplegar en Vercel con `GEMINI_API_KEY` y `GROQ_API_KEY` (el repositorio ya está en GitHub).
2. ~~Correr `npm run eval` con la clave de Gemini y publicar los números reales~~ Hecho el 5 dic, también con el dataset difícil (sección 3). Falta solo 3.6-flash en ~125 CFDI: `MYTRO_PROVIDER=gemini MYTRO_EVAL_MERGE=1 MYTRO_EVAL_MODELS=gemini-3.6-flash npm run eval:dificil` cuando se renueve la cuota (~18 de las 20 peticiones diarias).
3. ~~Interfaz en inglés (con opción de español): textos de la UI, hallazgos y traza.~~ Hecho.
4. ~~Dataset más difícil con semilla~~ Hecho (`src/lib/stress.ts`: empates, nombres abreviados o cortados, un depósito que paga varias facturas). Falta: varios formatos de banco, texto con errores tipo OCR y medir la autocorrección con y sin el aviso de saldos.
5. Prueba de escala (cientos de CFDI, miles de movimientos) con tiempos medidos.
6. Traza en vivo (streaming) para que en el demo se vea a cada agente trabajar.
7. Video de 2:30–3:00 en inglés.

Desde ahora, commits pequeños y descriptivos: el historial también se revisa.
