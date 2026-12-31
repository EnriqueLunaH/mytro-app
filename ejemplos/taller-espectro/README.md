# Try the upload form: Taller Espectro, November 2026

A full fictitious month to test **Reconcile your files**, in the [live demo](https://mytro-app.vercel.app/) or on your machine. It is harder than the built-in sample: it includes ties, partial payments, a credit note and two cases that Mytro does not solve yet.

All names, tax IDs, UUIDs and bank data are made up. The XML files have no tax seals and no legal validity.

| File | What it is |
|---|---|
| [`cfdi/`](cfdi) | 37 CFDI files: 34 invoices, 2 payment complements and 1 credit note. Two of the invoices are from October |
| [`estado-de-cuenta-noviembre-2026.csv`](estado-de-cuenta-noviembre-2026.csv) | Bank statement with 34 movements |
| [`prueba-importacion/`](prueba-importacion) | A duplicated invoice and a draft without UUID, to test the import |

## Steps

1. Open Mytro and go to **Reconcile your files**.
2. Select the 37 XML files in `cfdi/` together.
3. Choose the CSV as the bank statement.
4. Enter `MTR241115D0V` as your RFC, then reconcile.

## What to expect

Checked on Dec 31, 2026. The AI column comes from two runs of the live demo (Strands agent, `gpt-4.1-mini`), with the same result. A model can still answer differently in another run.

| | Rules only, no keys | With the AI agent |
|---|---|---|
| Movements read, with all balances matching | 34 of 34 | 34 of 34 |
| Movements matched | 16 | 18 |
| Movements or groups sent to review | 4 | 3 |
| Findings | 16 | 16 |

### Matches worth opening

| Bank movement | Match | Why it is interesting |
|---|---|---|
| Museos Mina, $16,936.00 | V-710 + V-711 + V-712 | One deposit pays three invoices |
| Circuito Sendero, $10,440.00 and $26,680.00 | P-901 | One payment complement with two payments |
| Paquetería Farallón, $3,216.60 | G-843 | The amount differs by $15.00, and Mytro reports it |
| Producciones Baliza, two deposits of $6,032.00 | "Isla Niebla" → V-704, "Mercurio" → V-703 | Same client, day and amount. Rules leave it open; the agent finds the evidence in the invoice concepts |

### What goes to review, and why

| Bank movement | Why Mytro asks |
|---|---|
| Foro Origen, two deposits | V-705 and V-706 have the same date, amount and concept. Nothing in the documents tells them apart, so the agent abstains |
| Colectivo Caldera, $9,512.00 | V-714 + V-715 and V-716 + V-717 both add up exactly |
| `MURAL ALT APLICACIÓN 702`, $8,566.60 | The amount and number fit V-702, but the abbreviated name does not match Muralia Altiplano |

### Findings

Twelve of the 16 findings are problems planted in the data:

- An expense and an income without an invoice.
- Two PPD invoices paid without a payment complement (V-725, G-848).
- A PUE invoice from October paid in November (V-726).
- Three PUE invoices with no payment in the bank (V-713, V-727, G-849).
- An invoice issued to another RFC (G-845), and one with use S01 (G-844).
- A cash expense of $2,000.01 (G-847). G-846, for exactly $2,000.00, raises no finding.
- The $15.00 difference in G-843.

**The other four are known limits of the current version:**

- **Archivo Ópalo.** Two deposits pay one invoice (V-728). Mytro does not join several movements into one invoice, so it reports both as income without an invoice.
- **Galería Tule.** The deposit equals V-730 minus credit note E-801. Mytro reads the credit note but does not apply it yet, so it reports an income without an invoice and an unpaid invoice.

## Test the import

Repeat the steps and also select the two files in `prueba-importacion/`. Mytro should still keep 37 CFDI files, and the trace should say that it ignored the copy of G-842 and rejected draft V-799.
