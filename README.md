# Mytro — CFDI reconciliation with AI agents

> **Automatic bookkeeping reconciliation for small businesses in a country with mandatory e-invoicing.**
> Built for the Zyrelyx Global AI Hackathon (Dec 1–7, 2026). Spanish write-up of the idea: [IDEA.md](IDEA.md).

In Mexico every sale and every deductible expense must be backed by a **CFDI**, an XML e-invoice stamped by the tax authority (SAT). Each month, millions of freelancers and small businesses have to match their CFDIs against their bank statement and catch problems before filing taxes. Today they do it by hand in Excel or pay an accountant.

Mytro takes the month's CFDI XML files and the bank statement (CSV, PDF or pasted text) and returns:

- **Matches** between invoices and bank movements, each with its evidence and a confidence score.
- **Findings** with concrete fixes: expenses without an invoice, income that was never invoiced, PPD invoices missing their payment complement, cash expenses over $2,000 (non-deductible), invoices issued to the wrong tax ID, and more.
- A **human review queue** for genuine ties, so the system never guesses.
- A **trace** of every step each agent took.

## Architecture

```
 CFDI XML ─► [CFDI parser]  deterministic ──────────┐
                                                    ├─► [Reconciler] ─► [Tie resolver (LLM)] ─► [Auditor] ─► report
 Bank CSV ─► [CSV reader]   deterministic ──┐       │    rules first     only real ties, ids and   tax rules
 Bank PDF ─► [Extractor (LLM)] ─────────────┴─► balance-chain check      confidence ≥ 0.75 enforced
                 └── self-corrects once if the running balance doesn't add up

 LLM = Gemini (Google AI Studio) or Claude, behind one provider interface (src/lib/ai/)
```

Design principle: **use the LLM only where it adds value, and verify everything it says.**

| Agent | Role | LLM? | Guardrails |
|---|---|---|---|
| CFDI parser | Reads stamped XML (CFDI 4.0 / 3.3, Pagos 2.0 complement) | No | Rejects unstamped or invalid XML, de-duplicates UUIDs |
| Bank extractor | Turns PDF/text statements into transactions | Yes (structured output) | Zod schema; running-balance check row by row; one self-correction round with the exact failing rows |
| Reconciler | Scores every (invoice, movement) pair by amount, date and counterparty name; mutual-best matching with a margin; subset-sum for one payment covering several invoices | No | Ties are never broken by rules |
| Tie resolver | Reads invoice concepts and bank descriptions to break real ties | Yes (structured output) | Can only pick candidate pairs; each id used once; confidence ≥ 0.75 or it goes to human review; on API failure everything goes to review |
| Auditor | Mexican tax rules (PUE/PPD, payment complements, cash > $2,000, UsoCFDI S01, wrong receiver RFC, unmatched income/expenses) | No | Every finding points to a specific CFDI or bank movement |

The app works **without an API key**: CSV statements are read deterministically and ties go to the review queue. With a key, PDF statements and tie-breaking are enabled.

### Model-agnostic by design

The agents never import a model SDK. They ask an `LlmProvider` for "JSON that matches this Zod schema" ([`src/lib/ai/types.ts`](src/lib/ai/types.ts)), and every answer is validated against that schema before an agent sees it. Two adapters ship today:

| Provider | Adapter | Notes |
|---|---|---|
| **Gemini** (Google AI Studio) | [`ai/gemini.ts`](src/lib/ai/gemini.ts) | Default when `GEMINI_API_KEY` is set (model `gemini-3.5-flash-lite`). JSON Schema output, PDFs as inline data, retries with backoff. Has a free tier, which the live demo uses |
| **Claude** (Anthropic) | [`ai/claude.ts`](src/lib/ai/claude.ts) | Used when only `ANTHROPIC_API_KEY` is set, or with `MYTRO_PROVIDER=claude`. Structured outputs, native PDF input, effort control, server-side fallback when a request is declined |

Swapping models is a configuration change, and `npm run eval` measures whichever provider is active against the same ground truth.

### Failure handling

| Failure | What happens | Code |
|---|---|---|
| LLM API down, 429 (including an exhausted free quota) or 5xx | The SDK retries with backoff; if it still fails, ties go to human review and the rest of the report is unaffected | `ai/gemini.ts`, `ai/claude.ts`, `reconcile.ts` |
| A call would outlive the serverless limit (120 s) | One time budget per request: each call gets only the time left, and the extractor skips its self-correction round if there is no time | `deadline.ts`, `ai/types.ts` (`ensureTime`) |
| The model declines or is cut off | Clear error (Claude also retries on its server-side fallback model) | `ai/*.ts` |
| Output is not valid JSON or does not match the schema | Discarded, never partially used | `ai/*.ts` |
| Wrong model id for the key | Clear error naming `MYTRO_GEMINI_MODEL` | `ai/gemini.ts` |
| The model invents an id or is unsure | Only candidate pairs and confidence ≥ 0.75 are accepted; the rest goes to review | `reconcile.ts` |
| The extractor misreads a row | The running-balance chain catches it; one self-correction round with the exact failing rows | `bank-csv.ts`, `llm.ts` |
| Abuse of the public endpoint (it spends the server's key) | AI quota per IP and per day; a CSV degrades to rules only, a PDF gets a 429; PDFs capped at 30 pages | `limits.ts`, `route.ts` |
| Many ties at once | Resolved in parallel (at most 4 at a time) and applied in a fixed order | `reconcile.ts` (`mapLimit`) |

Every failure path above is covered by a test in `src/lib/__tests__/`.

## Measured accuracy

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

**Why not just ask the LLM to do everything?** The ablation rows answer that. [`src/lib/baseline.ts`](src/lib/baseline.ts) is what a generic wrapper would do: one prompt with the raw XML and the bank movements, the same findings catalog the Auditor uses, schema-validated JSON out, and no rules or checks. It is scored against the same ground truth, including how many ids it references that do not exist, plus time and estimated cost. The app itself never reconciles this way.

What the numbers say, without overselling them:

- **With the small, fast model, the hybrid is complete and the wrapper is not.** Alone, Flash-Lite missed 2 of the 8 seeded tax problems (a paid PPD invoice with no payment complement, and a cash expense over $2,000), in two separate runs. With the same model behind the rules, every check passed.
- **A larger model alone also got this dataset right, but at about 8× the latency** (31.3 s vs 3.9 s), and its single prompt grows with every invoice in the month, while the hybrid only sends the ambiguous ties.
- **The dataset is small** (17 CFDIs, 19 movements, one tie). A harder, seeded dataset with many ties and noisy statements is the next step, so these results show a direction, not a benchmark.
- **On the free tier, latency depends on demand more than on model size:** `gemini-3.8-flash` took up to 55 s for a trivial request, which is why the default is `gemini-3.5-flash-lite`.

## Run it

```bash
npm install
cp .env.example .env.local   # paste GEMINI_API_KEY (free at aistudio.google.com/apikey) to enable the AI agents (optional)
npm run dev                  # http://localhost:3000
```

| Command | What it does |
|---|---|
| `npm test` | Unit and end-to-end tests (parser, CSV reader, balance check, reconciler, resolver guardrails, auditor, full pipeline vs. ground truth) |
| `npm run eval` | Measures accuracy against the ground truth (all modes, including the ablation, when an API key is set) and saves the results. Without a key it re-measures rules only and keeps earlier AI runs with their dates |
| `npm run eval:check` | Rules-only accuracy gate used by CI: fails if precision or findings recall drop below 100 % |
| `npm run sample` | Writes the sample CFDIs and bank statements to `public/sample/` |

CI (GitHub Actions) runs typecheck, lint, tests, the accuracy gate and the production build on every push.

Optional environment variables: `MYTRO_PROVIDER` (`gemini` or `claude`), `MYTRO_GEMINI_MODEL` (default `gemini-3.5-flash-lite`; check which models your key can use in AI Studio), `MYTRO_MODEL` (Claude model), `MYTRO_DISABLE_LLM=1`, `MYTRO_AI_PER_IP` (AI reconciliations per IP every 10 minutes, default 8) and `MYTRO_AI_PER_DAY` (default 300). The quota is kept in memory per server instance; a shared store such as Redis would replace it in production.

**Privacy:** on Gemini's free tier, Google may use submitted content to improve its products, so the live demo asks users to upload test or anonymized data only. With real taxpayer data, use a paid tier or Claude.

Stack: Next.js 15, TypeScript, Tailwind, Google Gen AI SDK (Gemini) and Anthropic TypeScript SDK (Claude), Zod, fast-xml-parser, Vitest.

## Scope

Out of scope on purpose: computing taxes (ISR/VAT), downloading CFDIs from the SAT portal (needs the taxpayer's e-signature), and direct bank connections.

## Glossary

- **CFDI**: Mexican e-invoice (XML stamped by the SAT). Has a unique **UUID**.
- **PUE / PPD**: paid in one installment at issue time / paid later or in installments.
- **Payment complement** (*complemento de pago*): a CFDI of type P that must be issued when a PPD invoice is paid.
- **RFC**: Mexican taxpayer ID.
- **UsoCFDI S01**: "no tax effects"; the expense is not deductible.

All names, tax IDs and amounts in the sample data are fictitious. Mytro does not replace an accountant's advice.
