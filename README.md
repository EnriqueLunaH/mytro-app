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

## Measured accuracy

Because a CFDI is exact data, we can build a dataset with a **known correct answer** and measure the pipeline. `npm run eval` runs it and writes [`src/data/eval-results.json`](src/data/eval-results.json); the app shows that file as-is. Nothing is typed by hand.

Synthetic dataset: 17 CFDIs and 19 bank movements, with 13 expected matches and 8 seeded problems.

| Mode | Matching precision / recall | Findings precision / recall | Sent to review |
|---|---|---|---|
| Rules only, CSV | 100 % / 84.6 % | 100 % / 100 % | 1 tie (2 movements) |
| Rules + Claude resolver, CSV | *run `npm run eval` with an API key* | | |
| Claude extractor (PDF text) + resolver | *run `npm run eval` with an API key* | | |

## Run it

```bash
npm install
cp .env.example .env.local   # add ANTHROPIC_API_KEY to enable the AI agents (optional)
npm run dev                  # http://localhost:3000
```

| Command | What it does |
|---|---|
| `npm test` | Unit and end-to-end tests (parser, CSV reader, balance check, reconciler, resolver guardrails, auditor, full pipeline vs. ground truth) |
| `npm run eval` | Measures accuracy against the ground truth and saves the results |
| `npm run sample` | Writes the sample CFDIs and bank statements to `public/sample/` |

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
