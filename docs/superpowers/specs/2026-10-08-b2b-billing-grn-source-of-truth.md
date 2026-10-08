# B2B billing: the GRN is the source of truth

**Status:** BUILT 2026-10-08 on `feat/b2b-fixes` (not deployed). See "Revisions during the build" at the end, which supersedes §1, §3 and §4 where they differ.
**Raised by:** Shobhit, 2026-10-08. GRNs keep bouncing because packing or dispatch was never marked on the
floor. Auto-marking those steps to unblock billing would break HACCP, so we decouple the page from dispatch
instead.
**Decisions by:** Shobhit, 2026-10-08, in the brainstorm recorded below.
**Supersedes:** row model, period basis, and valuation in `2026-09-15-b2b-billing-register-design.md` §3 and §5.
That spec's GRN→challan attribution stays, but only as enrichment on the page.

## The ask

A real-time view of total GRN value for any period. The GRN is what the client will pay for, so it counts
whether or not MFlow has a dispatch record or the PO for it.

## Decisions

| # | Decision |
|---|---|
| D1 | **The GRN is self-contained.** Every value on a GRN row comes off the GRN: invoice number, invoice date, qty, unit rate, GST. Nothing is priced from the PO, challan or SKU master. |
| D2 | **Each GRN line says which invoice it belongs to.** One GRN can cover several invoices, and its lines can fall in different periods. |
| D3 | **Period = invoice date.** Use the invoice date on the line. If it's missing or can't be read, fall back to the GRN date. |
| D4 | **Billed qty = the GRN qty.** It's the final qty the client pays for, so no subtraction of rejected or damaged qty. |
| D5 | **All values are GST-inclusive.** |
| D6 | **A GRN shows up even when its PO is not in MFlow.** A missing PO usually means PO ingestion was missed. The row counts fully, and **no email is sent** for it. |
| D7 | **The client is identified by the GSTIN printed on the GRN.** It's printed clearly on every client's GRN. |
| D8 | **Invoices with no GRN yet stay on the page** ("awaiting GRN"), so the page is also the chasing list. |
| D9 | **GRN lines add up by construction** (computer-generated documents), so no line is held back for arithmetic. A quiet check still catches *our parser* misreading a digit (§3). |
| D10 | **Recover back to 1 Sep 2026** (§7). |
| D11 | **Never auto-mark packing or dispatch.** HACCP records are created only on the floor. A GRN with no dispatch is surfaced as a gap, never filled in. |

## What exists (verified 2026-10-08)

- `services/billingRegister.ts` makes **one row per dispatched challan**, in a `dispatchedAt` window. GRN value =
  GRN received qty × the **challan's** `unitSellPrice` (`lineValue`, GST-inclusive). A GRN with no challan is
  "unallocated", and `grnValue` is `null` when the PO has no dispatch to price against.
- `grnParse.ts` tells the model to **"Ignore prices"**. It reads `invoiceNos` per GRN (not per line), with no
  invoice date and no GRN date.
- `GrnReceipt` is keyed **(orgId, poNumber, clientGstin)**, and `poNumber` is required. A GRN can't be stored
  without a PO that already exists in MFlow (`resolvePoForClient`, `resolveGrnToPo` search dispatch history).
- `inboundGrn.ts` bounce paths: `no_po`, `ambiguous` and low confidence go to an email asking for manual filing;
  `sku_mismatch` (no overlap with the PO's *dispatched* SKUs) and `sku_unknown` also go to email. **None of
  these save the GRN.** The file is dropped after the alert.
- `grnParseXlsx.ts` (one client's Excel "Combined GRN") reads mapped columns, and **carries no client
  name/GSTIN**.
- GRN uploads store `fileUrl` (Firebase Storage), except pre-migration legacy entries.
- The AR credit, credit-note matching, PO closeout and money-left-on-table logic all read `GrnReceipt` and its
  `challanIds` pinning.

## Design

### 1. New collection: `GrnDocument` (the billing source of truth)

One doc per GRN file. Every readable GRN is written here, whether or not it matches a PO. `GrnReceipt` is left
as it is and keeps serving AR, closeout and credit notes for PO-matched GRNs.

```
GrnDocument {
  orgId, fileHash (unique per org), fileUrl, source: 'upload'|'inbound_email'|'backfill',
  uploadedAt, uploadedBy, uploadedByName,
  clientGstin (required), clientName,
  grnNumber, grnDate,                     // printed GRN id and date
  parsedPoNumber,                         // as printed; may match nothing in MFlow
  poNumber: string|null,                  // canonical MFlow PO when resolved, else null
  lines: [{
    clientSku, invoiceNo, invoiceDate|null,
    qty, unitRate (ex-GST ₹), gstRate (%),
    printedAmount|null,                   // the GRN's own line total, if printed
    value,                                // r2(qty × unitRate × (1 + gstRate/100))
    amountMismatch: boolean,              // |value − printedAmount| > ₹1 (D9 quiet check)
  }],
  isTest: false,                          // set from the matched PO's challans when one is resolved
}
index { orgId, fileHash } unique; { orgId, clientGstin, grnNumber }; { orgId, 'lines.invoiceDate' }
```

- **Dedup:** the same file means the same `fileHash`. The same GRN arriving as a different file (re-forward, or
  PDF *and* Excel) means the same `(clientGstin, grnNumber)`, and is skipped as a duplicate. The existing
  `GrnReceipt` content-signature dedup stays as it is.
- **Line period date** = `invoiceDate ?? grnDate` (D3). A line with neither is filed, but listed under
  "date unreadable" on the page and left out of every period until fixed (§5).

### 2. Parser changes (`grnParse.ts`)

The model is asked to extract the GRN number, GRN date, and per line: invoice number, invoice date, qty, unit
rate (ex-GST), GST rate, and printed line amount. "Ignore prices" goes. `normalizeParsedGrn` gains these fields.
The legacy `invoiceNos` (now the distinct line invoice numbers) and `receivedQty` stay so `GrnReceipt` and
attribution are untouched.

- If a GRN prints a GST **amount** but no rate, derive `gstRate = round(gstAmt / (qty × rate) × 100, 2)`.
- Dates are normalised to IST calendar days (`YYYY-MM-DD`). Indian GRNs print `DD/MM/YYYY`, so the prompt says
  so, to avoid MM/DD flips.
- `max_tokens` is checked against the larger JSON (more fields per line).
- **Excel GRNs (`grnParseXlsx.ts`):** map the rate, GST, invoice no, invoice date and GRN date columns. **Open
  item O1**: confirm the sheet has them, and decide where its client GSTIN comes from (§Open).

### 3. Valuation and the quiet check (D1, D4, D5, D9)

`value = r2(qty × unitRate × (1 + gstRate/100))`. When the GRN prints a line amount and it differs from `value`
by more than ₹1, set `amountMismatch`. The page shows a small "check" marker on that row. It **still counts**,
with no hold and no alert. This only catches our parser misreading a digit.

### 4. Intake changes

**Inbound email (`inboundGrn.ts`):**

1. Parse → debit-note guard (unchanged) → **if `clientGstin` was read and there is ≥1 priced line, write
   `GrnDocument`.**
2. *Then* the existing PO path runs as today and decides whether the GRN **also** gets filed to `GrnReceipt`.
   - `no_po`: **no email** (D6). It sits on the billing page as "PO not in system".
   - `ambiguous`, `sku_mismatch`, `sku_unknown`: keep their current emails. Those are about pinning the GRN to
     the right PO, which AR and closeout still need. The email text changes from "NOT filed" to "counted in
     billing, but not attached to a PO".
3. When there's no GSTIN or no priced lines, the current "needs manual filing" email is sent, as today.

**Manual upload (`routes/grn.ts` /commit):** a GRN with no matching PO can be committed as **billing only**. It
writes `GrnDocument` and skips `GrnReceipt`. PO-matched commits write both.

**Later PO link:** when a PO is entered after its GRN, a nightly pass (or a call from PO ingestion) resolves
`GrnDocument.poNumber` for null-PO docs and files the matching `GrnReceipt` upload, so AR and closeout catch up.
Billing doesn't depend on this.

### 5. The page (`/b2b-billing`)

**One row per (client GSTIN, invoice number)**, using `normInvoiceNo` for the key. Rows come from two sources:

| Source | Row date (period) | Value |
|---|---|---|
| `GrnDocument` lines, grouped by invoice | earliest line `invoiceDate ?? grnDate` | GRN value = Σ line `value` |
| Dispatched challans (`DISPATCHED_STATUSES`, not test) | `dispatchedAt` (no invoice date is stored on a challan) | Invoice value (current `invoiceValueOf`) |

**Merge:** a challan joins a GRN row when `invoiceNoKeys(challan.externalInvoiceNo)` contains the row's invoice
key for the same GSTIN. It also joins when the GRN's `GrnReceipt` upload is already pinned to that challan
(`challanIds`). That covers placeholder-numbered challans that were matched on qty.

**Status column:**

| Has GRN | Has challan | Status |
|---|---|---|
| yes | yes | `received` / `short` / `excess` (GRN qty vs dispatched qty per SKU), plus the variance in ₹ |
| no | yes | `awaiting GRN` (D8) |
| yes | no, PO in MFlow | `no dispatch recorded`: a HACCP/traceability gap (D11) |
| yes | no, PO not in MFlow | `PO not in system` |

**Period filter:** a row is in the window when its row date falls inside it. Merged rows use the GRN invoice date
(it's printed on the document), falling back to the challan's `dispatchedAt`.

**Totals strip:** **GRN value** (headline) · invoice value · awaiting-GRN value · count of GRN rows without a
dispatch. All GST-inclusive.

**Sections below the table:**
- **Date unreadable:** GRN lines with no invoice or GRN date. These are left out of totals. Each one can be
  dated by hand, with the date stored on the line and an audit field.
- The existing **pin GRN to invoice** action stays for `GrnReceipt` uploads that aren't pinned to a challan.

Access stays `plant_manager` only (spec 2026-09-15 D7).

### 6. API

`GET /billing/register?from&to` returns `{ rows, undated }`. `rows[]` gains `rowSource`, `status`,
`grnValue` (from the GRN), `invoiceValue|null`, `grnDocIds`, `amountMismatch`, `poInSystem`. The `unallocated`
array is dropped, because unpinned GRNs are now ordinary rows. The pin action moves onto those rows.
`POST /billing/grn-line-date` sets a hand-entered date on an undated line. It's `plant_manager` only, the
`{ fileHash, lineIdx, expected }` filter is atomic, and it returns 409 when stale.

### 7. Recovery to 1 Sep 2026 (D10)

1. **Saved GRNs:** script `backfill-grn-documents.ts`. For every `GrnReceipt` upload with
   `uploadedAt ≥ 2026-09-01` and a `fileUrl`, fetch the file, re-parse it, and write a `GrnDocument`
   (`source: 'backfill'`). Dry run by default. The script prints uploads with no file (listed, not guessed) and
   parse failures.
2. **Bounced GRNs:** these were never saved, so nothing in the system can be re-read. Once §4 is live, ops
   re-forward the original GRN emails since 1 Sep to the GRN inbox. Use the "GRN needs manual filing" alerts in
   the ops inbox as the list. Dedup (§1) makes re-forwarding a GRN that was already filed harmless.

## Out of scope

- Any change to AR netting, credit notes, PO closeout or money-left-on-table. They keep reading `GrnReceipt`.
- Auto-marking packing or dispatch (D11).
- Comparing GRN rate against PO price. D1 says they always agree, so a check can come later if that's ever wrong.

## Workflow-change checklist

The task graph is not touched. Items 5 and 6 still apply: `no_po` alarm email removed (deliberately), the other
inbound alarms kept with new wording, and `flagEmail` unaffected. Reporting: only `billingRegister` changes.
`grnDispatchRecognition`, `mis`, and `productionProgressDb` keep reading `GrnReceipt`.

## Tests

- `normalizeParsedGrn`: per-line invoice number and date, rate, GST, amount; GST derived from an amount;
  `DD/MM/YYYY` parsing.
- Valuation and the `amountMismatch` threshold.
- Inbound: a `no_po` GRN writes `GrnDocument`, sends no email, and writes no `GrnReceipt`. A `sku_mismatch`
  GRN writes `GrnDocument` and keeps its email. A debit note writes nothing. Dedup on `fileHash` and on
  `(gstin, grnNumber)`.
- Register: a GRN-only row counts toward the total; an awaiting row; merge by invoice key; merge by
  `challanIds` pinning; one GRN with two invoices splits into two rows in two periods; an undated line is left
  out of totals; the date falls back to the GRN date.
- Backfill dry run on fixtures.
- `verifier-ui`: the page with all four statuses.

## Open (resolve at build start, against real documents)

- **O1 Excel GRN:** does the client's Excel sheet carry rate, GST, invoice number/date and GRN date columns? It
  carries no GSTIN, so the plan is to key the client off the known single Excel sender (one client sends it) via
  `ClientTerms`. Confirm which client.
- **O2:** pull one real GRN per client (FirstClub, Noice, Blinkit) and confirm the per-line invoice and price
  fields parse as expected before changing the prompt.

## Revisions during the build (2026-10-08)

- **The printed line total wins.** A GRN line's value is its own printed GST-inclusive total when it has one. The
  computed qty × rate × (1+GST) is used only when there's no printed total, and otherwise only to set
  `amountMismatch` (>₹1 apart). The GRN is the source of truth to the paisa; Hyperpure's computed value is paise
  off its printed total.
- **Hyperpure Excel (O1, partly answered by the existing fixture):** `Landing Rate - GRN` is GST-inclusive, and
  `Tax Amount` is the per-unit tax inside it. Ex-GST rate = LR − tax and GST % = tax / (LR − tax).
  `Total GRN Amount` is the line value. The sheet carries no invoice number, invoice date, GRN date or GSTIN.
  The GSTIN falls back to the matched PO's client. If the PO isn't in MFlow, the sheet can't be billed and goes
  to the existing "needs manual filing" email.
- **Third date fallback:** invoice date → GRN date → **the dispatch the GRN is pinned to** (qty-fit or manual
  pin). This covers undated sheets like Hyperpure's. Only GRNs with none of the three land in "date unreadable".
- **No priced line is not a reason to refuse filing.** Unpriced lines are stored with value null and shown as
  "N unpriced" on the row. When the GRN prints no rate and no total, the PO line price is used
  (`priceSource: 'po'`).
- **"PO in system" is computed when the page loads,** by matching the printed PO against ingested POs
  (`PoDraft.sourcePos.poNumber`), so a PO entered later flips the status with no relink job.
- **Deferred:** the later-PO-link pass (§4) that would also file a `GrnReceipt` once the PO is entered. Billing
  doesn't need it. AR and closeout for such GRNs still need a manual upload against the PO.
- **Backfill fallback:** when the bytes can't be re-read (no file kept, or Resend no longer has the email), the
  backfill rebuilds from stored quantities. Prices come from the PO, else the pinned dispatch's sell price. The
  date comes from the pinned dispatch. The page therefore never shows less than before the change.
  **The backfill must run at deploy:** until it does, GRNs filed before this change are missing from the page.
