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
                                                    ├─► [Reconciler] ─► [Tie resolver (Claude)] ─► [Auditor] ─► report
 Bank CSV ─► [CSV reader]   deterministic ──┐       │    rules first     only real ties, ids and     tax rules
 Bank PDF ─► [Extractor (Claude)] ──────────┴─► balance-chain check      confidence ≥ 0.75 enforced
                 └── self-corrects once if the running balance doesn't add up
```

Design principle: **use the LLM only where it adds value, and verify everything it says.**

| Agent | Role | LLM? | Guardrails |
|---|---|---|---|
| CFDI parser | Reads stamped XML (CFDI 4.0 / 3.3, Pagos 2.0 complement) | No | Rejects unstamped or invalid XML, de-duplicates UUIDs |
| Bank extractor | Turns PDF/text statements into transactions | Yes (Claude, structured output) | Zod schema; running-balance check row by row; one self-correction round with the exact failing rows |
| Reconciler | Scores every (invoice, movement) pair by amount, date and counterparty name; mutual-best matching with a margin; subset-sum for one payment covering several invoices | No | Ties are never broken by rules |
| Tie resolver | Reads invoice concepts and bank descriptions to break real ties | Yes (Claude, structured output) | Can only pick candidate pairs; each id used once; confidence ≥ 0.75 or it goes to human review; on API failure everything goes to review |
| Auditor | Mexican tax rules (PUE/PPD, payment complements, cash > $2,000, UsoCFDI S01, wrong receiver RFC, unmatched income/expenses) | No | Every finding points to a specific CFDI or bank movement |

The app works **without an API key**: CSV statements are read deterministically and ties go to the review queue. With a key, PDF statements and tie-breaking are enabled. Requests use Claude's server-side fallback (`fallbacks: "default"`) in case a request is declined.

### Failure handling

| Failure | What happens | Code |
|---|---|---|
| Claude API down, 429 or 5xx | The SDK retries with backoff; if it still fails, ties go to human review and the rest of the report is unaffected | `llm.ts` (`guarded`), `reconcile.ts` |
| A call would outlive the serverless limit (120 s) | One time budget per request: each call gets only the time left, and the extractor skips its self-correction round if there is no time | `deadline.ts`, `llm.ts` (`callOptions`) |
| The model declines | Server-side fallback; if the whole chain declines, a clear error | `llm.ts` |
| Output does not match the schema | Discarded, never partially used | `llm.ts` |
| The model invents an id or is unsure | Only candidate pairs and confidence ≥ 0.75 are accepted; the rest goes to review | `reconcile.ts` |
| The extractor misreads a row | The running-balance chain catches it; one self-correction round with the exact failing rows | `bank-csv.ts`, `llm.ts` |
| Abuse of the public endpoint (it spends the server's key) | AI quota per IP and per day; a CSV degrades to rules only, a PDF gets a 429; PDFs capped at 30 pages | `limits.ts`, `route.ts` |
| Many ties at once | Resolved in parallel (at most 4 at a time) and applied in a fixed order | `reconcile.ts` (`mapLimit`) |

Every failure path above is covered by a test in `src/lib/__tests__/`.

## Measured accuracy

Because a CFDI is exact data, we can build a dataset with a **known correct answer** and measure the pipeline. `npm run eval` runs it and writes [`src/data/eval-results.json`](src/data/eval-results.json); the app shows that file as-is. Nothing is typed by hand.

Synthetic dataset: 17 CFDIs and 19 bank movements, with 13 expected matches and 8 seeded problems.

| Mode | Matching precision / recall | Findings precision / recall | Sent to review | Invented ids |
|---|---|---|---|---|
| Rules only, CSV | 100 % / 84.6 % | 100 % / 100 % | 1 tie (2 movements) | 0 |
| Rules + Claude resolver, CSV | *run `npm run eval` with an API key* | | | |
| Claude extractor (PDF text) + resolver | *run `npm run eval` with an API key* | | | |
| **Ablation:** Claude alone, one prompt, no rules | *run `npm run eval` with an API key* | | | |

**Why not just ask Claude to do everything?** The last row answers that. [`src/lib/baseline.ts`](src/lib/baseline.ts) is what a generic wrapper would do: one prompt with the raw XML and the bank movements, the same findings catalog the Auditor uses, schema-validated JSON out, and no rules or checks. It is scored against the same ground truth, including how many ids it references that do not exist, plus time and estimated cost. The app itself never reconciles this way.

## Run it

```bash
npm install
cp .env.example .env.local   # add ANTHROPIC_API_KEY to enable the AI agents (optional)
npm run dev                  # http://localhost:3000
```

| Command | What it does |
|---|---|
| `npm test` | Unit and end-to-end tests (parser, CSV reader, balance check, reconciler, resolver guardrails, auditor, full pipeline vs. ground truth) |
| `npm run eval` | Measures accuracy against the ground truth (all modes, including the ablation, when an API key is set) and saves the results. Without a key it re-measures rules only and keeps earlier AI runs with their dates |
| `npm run eval:check` | Rules-only accuracy gate used by CI: fails if precision or findings recall drop below 100 % |
| `npm run sample` | Writes the sample CFDIs and bank statements to `public/sample/` |

CI (GitHub Actions) runs typecheck, lint, tests, the accuracy gate and the production build on every push.

Optional environment variables: `MYTRO_MODEL`, `MYTRO_DISABLE_LLM=1`, `MYTRO_AI_PER_IP` (AI reconciliations per IP every 10 minutes, default 8) and `MYTRO_AI_PER_DAY` (default 300). The quota is kept in memory per server instance; a shared store such as Redis would replace it in production.

Stack: Next.js 15, TypeScript, Tailwind, Anthropic TypeScript SDK (`claude-opus-5-5`), Zod, fast-xml-parser, Vitest.

## Scope

Out of scope on purpose: computing taxes (ISR/VAT), downloading CFDIs from the SAT portal (needs the taxpayer's e-signature), and direct bank connections.

## Glossary

- **CFDI**: Mexican e-invoice (XML stamped by the SAT). Has a unique **UUID**.
- **PUE / PPD**: paid in one installment at issue time / paid later or in installments.
- **Payment complement** (*complemento de pago*): a CFDI of type P that must be issued when a PPD invoice is paid.
- **RFC**: Mexican taxpayer ID.
- **UsoCFDI S01**: "no tax effects"; the expense is not deductible.

All names, tax IDs and amounts in the sample data are fictitious. Mytro does not replace an accountant's advice.
