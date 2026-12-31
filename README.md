# Mytro — CFDI reconciliation with AI agents

> **Automatic bookkeeping reconciliation for small businesses in a country with mandatory e-invoicing.**
> **Live demo:** [mytro-app.vercel.app](https://mytro-app.vercel.app/) · Spanish write-up of the idea: [IDEA.md](IDEA.md).

In Mexico every sale and every deductible expense must be backed by a **CFDI**, an XML e-invoice stamped by the tax authority (SAT). Each month, millions of freelancers and small businesses have to match their CFDIs against their bank statement and catch problems before filing taxes. Today they do it by hand in Excel or pay an accountant.

Mytro takes the month's CFDI XML files and the bank statement (CSV, PDF, or a `.txt` file with the text copied from a PDF) and returns:

- **Matches** between invoices and bank movements, each with its evidence and a confidence score.
- **Findings** with concrete fixes: expenses without an invoice, income that was never invoiced, PPD invoices missing their payment complement, cash expenses over $2,000 (non-deductible), invoices issued to the wrong tax ID, and more.
- A **human review queue** for genuine ties, so the system never guesses.
- A **trace** of every step each agent took.

## Live demo

[mytro-app.vercel.app](https://mytro-app.vercel.app/) needs no account. Press **Reconcile sample data** to run a fictitious month. Its configuration on Dec 31, 2026:

| Part | In the live demo |
|---|---|
| Model | `gpt-4.1-mini` on Azure, through the [OpenAI-compatible adapter](src/lib/ai/compat.ts) |
| Tie resolver | The [Strands agent](src/lib/ai/strands.ts) |
| Fallback model | None. If the model fails, ties go to human review |
| Bank statement | CSV or TXT. **PDF files are rejected with an error**, because this adapter only sends text: copy the PDF's text into a `.txt` file. Reading PDF files directly needs Gemini or Claude |

[`GET /api/reconcile`](https://mytro-app.vercel.app/api/reconcile) returns the active model and resolver.

One recorded run of each sample there, on Dec 31, 2026:

- **Sample month:** 13 of 13 matches and 8 of 8 findings. The agent resolved the only tie with 2 model calls and 4 tool calls, in 3.1 s and 3,456 tokens, and the verifier accepted its 2 proposals.
- **Recurring clients, month 1:** the agent investigated 2 ties and abstained on both, so they went to human review.

These runs show that the deployed system works. They are not a benchmark: see [Measured accuracy](#measured-accuracy).

**Try the upload form:** [`ejemplos/taller-espectro/`](ejemplos/taller-espectro) has a harder fictitious month, with 37 CFDI files, a bank statement and the expected results, including two cases that Mytro does not solve yet.

## Architecture

```
 CFDI XML ──► [CFDI parser]    code ─────────────────────┐
 Bank CSV ──► [CSV reader]     code ──┐                  ├──► [Reconciler]  code: rules first; their
 PDF / TXT ─► [Bank extractor] LLM ───┴─► balance check ─┘         │        matches go to the auditor
                    ▲                          │                   │ only real ties
                    └─ one correction round ───┘                   ▼
                                                            [Tie resolver]  LLM: Strands agent with
                                                                   │        read-only tools, or classic
                                                                   │ proposals
                                                                   ▼
                                                         [Evidence verifier]  code: confidence ≥ 0.75
                                                             │         │      and distinctive evidence
                                                    accepted │         │ everything else
                                                             ▼         ▼
                                     report ◄── [Auditor]  code      [Human review] ──► [Alias memory]
                                                tax rules                               in the browser,
                                                                                        for later months

 LLM = Gemini, Claude or any OpenAI-compatible API (Azure, Groq, Ollama), chosen by configuration (src/lib/ai/)
```

Design principle: **use the LLM only where it adds value, and verify everything it says.**

| Agent | Role | LLM? | Guardrails |
|---|---|---|---|
| CFDI parser | Reads stamped XML (CFDI 4.0 / 3.3, Pagos 2.0 complement) | No | Rejects unstamped or invalid XML, de-duplicates UUIDs |
| Bank extractor | Turns PDF/text statements into transactions | Yes (structured output) | Zod schema; running-balance check row by row, plus opening + net = closing; one self-correction round with the exact failures; no report if the mismatch persists |
| Reconciler | Scores every (invoice, movement) pair by amount, date and counterparty name; mutual-best matching with a margin; subset-sum for one payment covering several invoices | No | Ties are never broken by rules |
| Tie resolver | Reads invoice concepts and bank descriptions to break real ties. Two engines: the **Strands agent** decides which read-only tools to call, and the **classic** resolver makes one structured call per tie | Yes (tool calling or structured output) | Can only pick candidate pairs; the agent can only propose a pair it has already checked with `contrastarPar`; each id used once; confidence ≥ 0.75 **and** distinctive evidence in the source data (`evidencia.ts`), or it goes to human review; on API failure everything goes to review |
| Auditor | Mexican tax rules (PUE/PPD, payment complements, cash > $2,000, UsoCFDI S01, wrong receiver RFC, unmatched income/expenses) | No | Every finding points to a specific CFDI or bank movement |

The app works **without an API key**: CSV statements are read deterministically and ties go to the review queue. With a key, tie-breaking and statements in text are enabled. PDF files also need Gemini or Claude, because the OpenAI-compatible adapter only sends text.

### Model-agnostic by design

The agents never import a model SDK (the [Strands tie resolver](src/lib/ai/strands.ts) is the exception: it uses the Strands Agents SDK with its OpenAI model client; see [below](#run-it)). They ask an `LlmProvider` for "JSON that matches this Zod schema" ([`src/lib/ai/types.ts`](src/lib/ai/types.ts)), and every answer is validated against that schema before an agent sees it. Three adapters ship today:

| Provider | Adapter | Notes |
|---|---|---|
| **Gemini** (Google AI Studio) | [`ai/gemini.ts`](src/lib/ai/gemini.ts) | Default when `GEMINI_API_KEY` is set (model `gemini-3.5-flash-lite`). JSON Schema output, PDFs as inline data, retries with backoff. Has a free tier |
| **Claude** (Anthropic) | [`ai/claude.ts`](src/lib/ai/claude.ts) | Used when only `ANTHROPIC_API_KEY` is set, or with `MYTRO_PROVIDER=claude`. Structured outputs, native PDF input, effort control, server-side fallback when a request is declined |
| **Any OpenAI-compatible API**: Azure, [Groq](https://console.groq.com) or a local [Ollama](https://ollama.com) | [`ai/compat.ts`](src/lib/ai/compat.ts) | Works alone with `MYTRO_PROVIDER=compat`, which is how the live demo runs `gpt-4.1-mini` on Azure. It is also the **fallback** when `GROQ_API_KEY` (or `MYTRO_FALLBACK_BASE_URL`) is set: if Gemini is saturated (503), out of quota (429), slow or returns invalid output, the same request goes to `qwen/qwen3.8-27b`. JSON mode with the schema in the prompt, Qwen's reasoning hidden. Text only: as a fallback it leaves PDF files to the primary model, and alone it rejects them |

**Fallback** ([`ai/fallback.ts`](src/lib/ai/fallback.ts)): with a fallback configured, the primary model does not retry and gets at most 25 s per call, leaving time in the request budget for Qwen to answer. The trace marks every step answered by the fallback (`fallback: qwen/…`), and the evaluation scripts turn it off so each run measures a single model. The live demo has no fallback configured.

Swapping models is a configuration change, and `npm run eval` measures whichever provider is active against the same ground truth.

### Failure handling

| Failure | What happens | Code |
|---|---|---|
| LLM API down, 429 (including an exhausted free quota) or 5xx | With a fallback configured, the request goes to Qwen (Groq or Ollama). Otherwise the SDK retries with backoff. If it still fails, ties go to human review and the rest of the report is unaffected | `ai/fallback.ts`, `ai/gemini.ts`, `ai/claude.ts`, `reconcile.ts` |
| The primary model hangs (saturated free tier) | With a fallback, it gets at most 25 s per call, then Qwen answers within the same request budget | `ai/fallback.ts` |
| A call would outlive the serverless limit (120 s) | One time budget per request: each call gets only the time left, and the extractor skips its self-correction round if there is no time | `deadline.ts`, `ai/types.ts` (`ensureTime`) |
| The model declines or is cut off | Clear error (Claude also retries on its server-side fallback model) | `ai/*.ts` |
| A PDF file reaches a provider that only reads text | The run stops with HTTP 422 and asks for the document's text. The model is not called | `ai/compat.ts` |
| Output is not valid JSON or does not match the schema | Discarded, never partially used | `ai/*.ts` |
| Wrong model id for the key | Clear error naming `MYTRO_GEMINI_MODEL` | `ai/gemini.ts` |
| The model invents an id or is unsure | Only candidate pairs with confidence ≥ 0.75 are accepted, and only if the invoice number, concept or name in the bank description sets them apart from every rival; the rest goes to review | `evidencia.ts`, `reconcile.ts` |
| The extractor misreads a row | The running-balance chain catches it; one self-correction round with the exact failing rows | `saldos.ts`, `llm.ts` |
| The extractor misses movements (rows add up, but the declared closing balance does not) | One self-correction round; if the mismatch persists, or the retry just drops the contradicting balance or any movement already read (unless it was a duplicate, or the balances from the first reading support removing it), the run stops with HTTP 422 before reconciling or auditing. If the retry rereads the opening or closing balance, the trace asks to check it against the document | `saldos.ts`, `pipeline.ts` |
| Abuse of the public endpoint (it spends the server's key) | AI quota per IP and per day; a CSV degrades to rules only, a PDF gets a 429; PDFs capped at 30 pages | `limits.ts`, `route.ts` |
| Many ties at once | Resolved in parallel (at most 4 at a time) and applied in a fixed order | `reconcile.ts` (`mapLimit`) |
| A learned alias matches two different clients | Neither is used; the tie goes to review | `memoria.ts` |

Every failure path above is covered by a test in `src/lib/__tests__/`.

## Measured accuracy

> **[Comparative report](docs/informe-comparativo.md)**: rules, model alone, classic resolver and Strands agent over the same 16 cases, next to a deterministic control with no model, plus the study of memory across months. It is generated from the stored measurements and checked in CI. The AI modes of that comparison are not measured yet, including the Strands agent that the live demo runs. The tables below are earlier, dated measurements with the classic resolver, other models and an earlier version of the scorer, so their numbers do not describe the agent and should not be mixed with the report's.

Because a CFDI is exact data, we can build a dataset with a **known correct answer** and measure the pipeline. `npm run eval` runs it and writes [`src/data/eval-results.json`](src/data/eval-results.json); the app shows that file as-is. Nothing is typed by hand.

Synthetic dataset: 17 CFDIs and 19 bank movements, with 13 expected matches and 8 seeded problems.

Measured on Dec 5, 2026 with `MYTRO_EVAL_MODELS=gemini-3.5-flash-lite,gemini-3.6-flash npm run eval` (Gemini free tier, one run per mode):

| Mode | Model | Matching P / R | Findings P / R | Sent to review | Invented ids | Time |
|---|---|---|---|---|---|---|
| Rules only, CSV | none | 100 % / 84.6 % | 100 % / 100 % | 1 tie (2 movements) | 0 | 17 ms |
| Rules + LLM tie resolver, CSV | gemini-3.5-flash-lite | 100 % / 100 % | 100 % / 100 % | 0 | 0 | 1.4 s |
| LLM extractor (PDF text) + resolver | gemini-3.5-flash-lite | 100 % / 100 % | 100 % / 100 % | 0 | 0 | 4.6 s |
| **Ablation:** the LLM alone, one prompt, no rules | gemini-3.5-flash-lite | 100 % / 100 % | 100 % / **75 %** | 0 | 0 | 3.0 s |
| Rules + LLM tie resolver, CSV | gemini-3.6-flash | 100 % / 100 % | 100 % / 100 % | 0 | 0 | 3.9 s |
| LLM extractor (PDF text) + resolver | gemini-3.6-flash | 100 % / 100 % | 100 % / 100 % | 0 | 0 | 22.2 s |
| **Ablation:** the LLM alone, one prompt, no rules | gemini-3.6-flash | 100 % / 100 % | 100 % / 100 % | 0 | 0 | 31.3 s |

P = precision, R = recall. The app shows [`src/data/eval-results.json`](src/data/eval-results.json) as-is.

**Why not just ask the LLM to do everything?** The ablation rows answer that. [`src/lib/baseline.ts`](src/lib/baseline.ts) is what a generic wrapper would do: one prompt with the raw XML and the bank movements, the same findings catalog the Auditor uses, schema-validated JSON out, and no rules or checks. It is scored against the same ground truth, including how many ids it references that do not exist, plus time and the tokens it sends to the model. The app itself never reconciles this way.

What the numbers say, without overselling them:

- **With the small, fast model, the hybrid is complete and the wrapper is not.** Alone, Flash-Lite missed 2 of the 8 seeded tax problems (a paid PPD invoice with no payment complement, and a cash expense over $2,000), in two separate runs. With the same model behind the rules, every check passed.
- **A larger model alone also got this dataset right.** On 17 CFDIs and one tie, this table cannot tell the two designs apart on accuracy, only on latency (31.3 s vs 3.9 s). That is why we built the harder benchmark below.
- **On the free tier, latency depends on demand more than on model size:** `gemini-3.8-flash` took up to 55 s for a trivial request, which is why the default is `gemini-3.5-flash-lite`.

### Ablation on hard, seeded months

[`src/lib/stress.ts`](src/lib/stress.ts) generates months with a known answer from a seed. Each scenario writes its CFDIs, its bank movements and its correct answer together, so the ground truth comes from how the data was built, never from the pipeline being measured. The hard parts are the ones real months have: names the bank abbreviates or cuts off, 2 or 3 invoices of the same amount to one client, one deposit that pays 2 or 3 of a client's 4 open invoices, payment complements covering several PPD invoices (some from October), October PUE invoices paid in November, small amount differences, invoices issued to another RFC, cash above and below $2,000, S01, and bank movements that need no CFDI (ATM, card payment, own transfers, fees). Scale 1 ≈ 25 CFDIs, scale 5 ≈ 125.

`MYTRO_EVAL_MODELS=gemini-3.5-flash-lite,gemini-3.6-flash npm run eval:dificil` writes [`src/data/eval-dificil.json`](src/data/eval-dificil.json), which the app shows as-is. Measured on Dec 5, 2026, 3 seeds (3 different months) per size, Gemini free tier, averaged. The Qwen rows were measured on Dec 6 with `MYTRO_PROVIDER=compat MYTRO_EVAL_MODOS=ia-csv MYTRO_EVAL_MERGE=1 npm run eval:dificil` (`qwen/qwen3.8-27b` on Groq's free tier):

| Month size | Mode | Model | Matching P / R | False matches (sum) | Findings P / R | Invented ids | Avg. time |
|---|---|---|---|---|---|---|---|
| ~25 CFDIs | Rules only | none | 100 % / 82.4 % | 0 | 100 % / 100 % | 0 | < 0.1 s |
| | Rules + resolver | flash-lite | 100 % / 100 % | 0 | 100 % / 100 % | 0 | 1.3 s |
| | **LLM alone** | flash-lite | 85.5 % / 88.2 % | **10** | 69.0 % / **58.9 %** | 0 | 4.1 s |
| | Rules + resolver | 3.6-flash | 100 % / 100 % | 0 | 100 % / 100 % | 0 | 4.5 s |
| | Rules + resolver | qwen3.8-27b | 100 % / 100 % | 0 | 100 % / 100 % | 0 | 1.3 s |
| | **LLM alone** | 3.6-flash | 98.0 % / 98.0 % | 1 | 100 % / 100 % | 1 | 43.7 s |
| ~49 CFDIs | Rules only | none | 100 % / 84.8 % | 0 | 100 % / 100 % | 0 | < 0.1 s |
| | Rules + resolver | flash-lite | 100 % / 100 % | 0 | 100 % / 100 % | 0 | 1.1 s |
| | **LLM alone** | flash-lite | 87.9 % / 87.9 % | **12** | 85.9 % / **47.4 %** | 0 | 6.4 s |
| | Rules + resolver | 3.6-flash | 100 % / 100 % | 0 | 100 % / 100 % | 0 | 6.7 s |
| | Rules + resolver | qwen3.8-27b | 100 % / 100 % | 0 | 100 % / 100 % | 0 | 1.2 s ¹ |
| | **LLM alone** | 3.6-flash | 100 % / 100 % | 0 | 100 % / 95.1 % | 0 | 103.2 s |
| ~123 CFDIs | Rules only | none | 100 % / 84.3 % | 0 | 98.0 % / 99.3 % | 0 | 0.1 s |
| | Rules + resolver | flash-lite | 100 % / 99.6 % | 0 | 97.4 % / 100 % | 0 | 2.1 s |
| | **LLM alone** | flash-lite | 85.1 % / 82.7 % | **36** | 57.7 % / **26.4 %** | 0 | 14.6 s |
| | Rules + resolver / LLM alone | 3.6-flash | not measured: the free tier allows 20 requests per day for this model; the retry on Dec 6 got 503s (overloaded) and then 429s | | | | |
| | Rules + resolver | qwen3.8-27b | 100 % / 99.6 % | 0 | 97.4 % / 100 % | 0 | — ¹ |

¹ Groq's free tier allows 8,000 tokens per minute and the resolver sends up to 4 ties at once, so some months hit a 429. The evaluation then waits and retries instead of leaving the month unmeasured; a month that waited does not count toward the average time, because its time measures the plan's limit, not the model. That left 2 of 3 months at ~49 CFDIs and none at ~123. Qwen alone was not run: the single prompt of the ablation needs 22–105 thousand tokens, which does not fit in that limit.

What this does and does not show:

- **With the same cheap model, the hybrid is more correct, not just faster.** Across 9 months it made 0 false matches; Flash-Lite alone made 58, and the share of seeded tax problems it found fell from 59 % to 26 % as the month grew. Over the 9 months it missed all 24 paid PPD invoices with no complement, 36 of 41 unpaid PUE invoices, 21 of 24 invoices issued to another RFC and 20 of 24 cash expenses over $2,000, and it flagged ATM withdrawals and card payments as expenses without an invoice, which its own prompt says need none.
- **A strong model alone is close up to ~50 CFDIs, and the hybrid matches it at a fraction of the cost.** Gemini 3.6 Flash alone made 1 false match and invented 1 UUID (a garbled one) in 6 months and missed a few findings; the hybrid with that same model made no errors, in 4.5–6.7 s instead of 44–103 s, sending about 2–5 thousand tokens instead of 30–63 thousand, because only the ties reach the model. The hybrid with the *cheap* model was also more accurate than the strong model alone.
- **The hybrid does not depend on Gemini.** With Qwen 3.8 27B (another vendor, open weights) behind the same rules, the hybrid gave the same results as with Flash-Lite in all 9 months: 0 false matches, and the same 4 wrong findings in the case described below. It sent about 2–8 thousand tokens per month, which fits in Groq's free tier; the wrapper's single prompt (22–105 thousand) does not.
- **We have not measured the strong model alone at ~125 CFDIs.** The free-tier daily quota ran out, and a retry the next day got 503s (overloaded); those runs are recorded as "not measured", not as failures. `MYTRO_EVAL_MERGE=1 npm run eval:dificil` measures only what is missing.
- **The hybrid is not perfect, and the benchmark shows where.** In one ~120-CFDI month a deposit that paid 3 invoices had exactly the same amount as an unrelated invoice, so the sum rule never ran: the deposit was left unmatched and its 3 invoices were reported as unpaid (4 wrong findings, no false match). We did not tune the rules to this generator; that case stays in the numbers.
- **The generator is ours.** It encodes what we think a hard month looks like, so it can share blind spots with our rules. That is why it is seeded and open: anyone can change the mix in `stress.ts` and rerun.

### Learning from human review across months

An alias links the significant words in a bank description to a counterparty's RFC. Mytro learns it when a person confirms which invoices a movement pays for a single counterparty whose name Mytro could not recognize in the description.

- An alias requires an exact match on each of its words.
- When matching aliases point to different counterparties, Mytro ignores the aliases for that movement.
- The person can forget individual aliases or clear the whole memory.
- The browser stores the memory locally.
- Confirming a match and learning from it are separate decisions. Before confirming, the review shows which alias would be learned. If another movement in the report, from the same payer, is explained only by a different client, Mytro points it out. By default it then applies the match without remembering the alias, unless the person explicitly asks to remember it (`aprendizaje.ts`).
- That evidence is a reason for caution, not proof of a mistake: one payer can pay for several clients.
- Human confirmation is the only source of new aliases. The rules and the AI resolver never teach the memory.

| Month | Review groups, no memory | Review groups, with memory | Matches by a learned alias | False matches (both arms) | Findings precision before review: no memory → with memory |
|---|---|---|---|---|---|
| 1 | 6 | 6 | 0 | 0 | 40.0 % → 40.0 % |
| 2 | 6 | 3 | 9 | 0 | 40.0 % → 100.0 % |
| 3 | 6 | 3 | 9 | 0 | 40.0 % → 100.0 % |

- The benchmark uses rules only, with the AI resolver off, 3 seeds and a simulated reviewer who gives the ground-truth answer.
- The generator deliberately includes clients who pay from accounts with other names. The results show how the mechanism behaves on these scenarios. Estimating the savings in real months requires separate measurements.
- With wrong answers simulated in month 1 (3 seeds, 3 scenarios), 24 false matches spread to months 2 and 3. If the person never remembers the warned aliases, none do. That holds only when the month contains an independent movement that contradicts the answer: in the two test variants without one there is no warning on wrong answers, and all 24 remain.
- The caution has a cost. In a variant where one treasury account really pays for two clients, both correct answers are warned about, and never remembering them lowers later automatic matches from 54 to 36. Explicitly remembering them keeps all 54. These policies are simulations, not a measurement of real users.
- When CLIP collects payments for different clients, its aliases conflict and the tie still goes to review each month.
- If a learned payer starts paying another client's invoices for the same amount, Mytro can match the payment to the original client. The person can correct the memory by forgetting the alias.

## Run it

```bash
npm install
cp .env.example .env.local   # optional: add your keys to enable the AI agents
npm run dev                  # http://localhost:3000
```

[`.env.example`](.env.example) is set up like the live demo: the Strands agent with `gpt-4.1-mini` on Azure.

- **Azure:** fill in `AZURE_AI_ENDPOINT` (it ends in `/openai/v1`) and `AZURE_AI_API_KEY`.
- **Gemini**, which has a [free tier](https://aistudio.google.com/apikey): fill in `GEMINI_API_KEY`, then set `MYTRO_PROVIDER=gemini` and `MYTRO_RESOLVER=clasico`.
- **No keys:** the app runs on rules only, and ties go to human review.

| Command | What it does |
|---|---|
| `npm test` | Unit and end-to-end tests (parser, CSV reader, balance check, reconciler, resolver guardrails, auditor, full pipeline vs. ground truth) |
| `npm run eval:dificil` | The same ablation on seeded hard months of ~25, ~50 and ~125 CFDIs (`MYTRO_STRESS_SEEDS`, `MYTRO_STRESS_ESCALAS`, `MYTRO_EVAL_MERGE=1` to fill in only what is missing). `-- --check` runs it rules-only in CI and fails on a single false match |
| `npm run eval` | Measures accuracy against the ground truth (all modes, including the ablation, when an API key is set) and saves the results. Without a key it re-measures rules only and keeps earlier AI runs with their dates |
| `npm run eval:check` | Rules-only accuracy gate used by CI: fails if precision or findings recall drop below 100 % |
| `npm run eval:memoria` | Compares recurring months with and without alias memory using rules only and saves `src/data/eval-memoria.json` |
| `npm run eval:memoria:check` | Checks the alias memory invariants in CI without writing results |
| `npm run eval:robustez` | Measures how wrong confirmations spread to later months, without warnings (`src/data/eval-robustez-memoria.json`). `eval:robustez:check` is the CI gate |
| `npm run eval:mitigacion` | Compares that baseline with never remembering, or always remembering, the aliases Mytro warns about (`src/data/eval-mitigacion-memoria.json`). `eval:mitigacion:check` is the CI gate |
| `npm run eval:comparativa` | Four-mode comparison over 16 fixed cases. Measures the rules and marks the AI modes as omitted, even if there are keys. `eval:comparativa:check` is the CI gate: the full matrix against a simulated provider, with no network |
| `npm run eval:comparativa -- --diagnostico` | Checks the local configuration for a real run: provider, model, service, credentials, output limits and plan. Opens no connections, writes nothing and prints no secrets |
| `npm run eval:comparativa -- --real` | **Uses quota.** Runs the AI modes with the model in `MYTRO_FALLBACK_*` (`MYTRO_PROVIDER=compat`) and saves `src/data/eval-comparativa-v1.json`. Add `--reemplazar` to overwrite an earlier run |
| `npm run eval:informe` | Regenerates the [comparative report](docs/informe-comparativo.md) from the stored measurements, with no network or keys. `eval:informe:check` fails in CI if the report does not match them |
| `npm run sample` | Writes the sample CFDIs and bank statements to `public/sample/` |

CI (GitHub Actions) runs typecheck, lint, tests, the accuracy gate, the alias memory checks, the four-mode comparison check, the report check and the production build on every push.

Optional environment variables: `GROQ_API_KEY` (enables the Qwen fallback through Groq), `MYTRO_FALLBACK_BASE_URL` (another OpenAI-compatible API for the fallback, e.g. `http://localhost:11434/v1` for Ollama), `MYTRO_FALLBACK_MODEL` (default `qwen/qwen3.8-27b`; with Ollama, the local tag such as `qwen3:8b`), `MYTRO_FALLBACK_API_KEY`, `MYTRO_FALLBACK=0` (turn the fallback off), `MYTRO_PROVIDER` (`gemini`, `claude` or `compat`), `MYTRO_GEMINI_MODEL` (default `gemini-3.5-flash-lite`; check which models your key can use in AI Studio), `MYTRO_MODEL` (Claude model), `MYTRO_DISABLE_LLM=1`, `MYTRO_AI_PER_IP` (AI reconciliations per IP every 10 minutes, default 8) and `MYTRO_AI_PER_DAY` (default 300). The quota is kept in memory per server instance; a shared store such as Redis would replace it in production.

**Privacy:** upload only test or anonymized data to the live demo. It sends the evidence of each tie, and the whole statement when it is a TXT file, to a model on Azure. On Gemini's free tier, Google may use submitted content to improve its products, and the app shows a warning when Gemini is the active provider. With real taxpayer data, use a paid tier or Claude.

### Choosing the engine that investigates ties

`MYTRO_RESOLVER` is read only on the server: `clasico` (default) or `strands`. The Strands agent queries the evidence with read-only tools, at most 3 model calls, 6 tool calls and 1,024 output tokens per call for each tie. It only runs when the active provider is an OpenAI-compatible API with an explicit destination:

```
MYTRO_RESOLVER=strands
MYTRO_PROVIDER=compat
MYTRO_FALLBACK_BASE_URL=https://your-service.example/v1
MYTRO_FALLBACK_MODEL=a-model-with-tool-calling
MYTRO_FALLBACK_API_KEY=...
```

If something is missing, ties go to human review and the trace says why: Mytro does not switch provider or engine on its own. Both engines go through the same verifier and report the same counters per tie (proposals, rejections, abstentions, failures, calls, tokens and time). The live demo runs the Strands engine with a real model, but its accuracy has not been benchmarked yet: the automated tests use a simulated model.

**Azure deployments.** Point `MYTRO_FALLBACK_BASE_URL` to `https://<resource>.services.ai.azure.com/openai/v1` (or `<resource>.openai.azure.com`) and set `MYTRO_FALLBACK_MODEL` to the deployment name. What a model accepts depends on its profile ([`ai/azure.ts`](src/lib/ai/azure.ts)): GPT-5 Nano and GPT-6 Luna get `max_completion_tokens` and no `temperature`, and Luna also gets `reasoning_effort: "none"` with tools. The profile is inferred only when the deployment has the exact catalog name; for a custom name set `MYTRO_FALLBACK_PERFIL=nano|luna|deepseek` on the server. Other models, such as the live demo's `gpt-4.1-mini`, use the general settings and need no profile.

`npm run prueba:azure` checks whether one deployment completes the whole exchange on a single synthetic tie, and says whether a failure is a configuration problem, an incompatibility between the deployment and the request, a rejection without an identified cause, an abstention or a wrong decision. From an Azure error it only shows recognized codes, types and parameter paths, plus the request id:

| Command | What it does |
|---|---|
| `npm run prueba:azure` | Simulated run, no network or keys |
| `npm run prueba:azure -- --check` | Simulates every diagnosis for one profile (`--perfil=nano\|luna\|deepseek`, `--motor=strands\|clasico`) |
| `npm run prueba:azure -- --diagnostico` | Prints the technical structure of the requests (parameters, roles, tool schemas) without their content, the host or keys. No network |
| `npm run prueba:azure -- --real --perfil=nano` | **Paid.** At most 3 requests (1 with `--motor=clasico`) of up to 1,024 output tokens. Reads `AZURE_AI_ENDPOINT`, `AZURE_AI_API_KEY` and `MODEL_GPT_NANO`, `MODEL_GPT_LUNA` or `MODEL_DEEPSEEK` from the environment or `.env.local` |

Exit code: 0 correct decision accepted, 2 invalid configuration (nothing was sent), 1 anything else.

### Stack

Next.js 15, React 19, TypeScript, Tailwind CSS, HeroUI, Strands Agents SDK with the OpenAI SDK (tie resolver agent), Google Gen AI SDK (Gemini), Anthropic TypeScript SDK (Claude), plain `fetch` for OpenAI-compatible APIs (Azure, Groq, Ollama), Zod, fast-xml-parser, Vitest. The live demo is hosted on Vercel.

## Scope

Out of scope on purpose: computing taxes (ISR/VAT), downloading CFDIs from the SAT portal (needs the taxpayer's e-signature), and direct bank connections.

## Glossary

- **CFDI**: Mexican e-invoice (XML stamped by the SAT). Has a unique **UUID**.
- **PUE / PPD**: paid in one installment at issue time / paid later or in installments.
- **Payment complement** (*complemento de pago*): a CFDI of type P that must be issued when a PPD invoice is paid.
- **RFC**: Mexican taxpayer ID.
- **UsoCFDI S01**: "no tax effects"; the expense is not deductible.

All names, tax IDs and amounts in the sample data are fictitious. Mytro does not replace an accountant's advice.
