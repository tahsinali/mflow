# B2B billing register: one row per invoice

**Status:** BUILT 2026-09-15 on `feat/b2b-sales-dashboard`. §3 below was revised during the build; see
"Revision after the prod dry run" at the end, which supersedes the one-GRN-one-invoice rules and the field names.
**Raised by:** Shobhit, 2026-09-15: "know how much billing I have done so far in the month already."
**Decisions by:** Shobhit, 2026-09-15, in the brainstorm recorded below.

## The ask

A plain table, with no charts. Each line is one invoice: invoice no, PO no, invoice value, GRN value, and
customer. A filter panel at the top narrows the table by channel or by any of those columns, and a totals
strip answers "billed this month".

## Decisions

| # | Decision |
|---|---|
| D1 | **One row per invoice (challan).** FirstClub fulfils one PO over several dispatches, so a PO can own many rows. |
| D2 | **Invoice value is GST-inclusive.** |
| D3 | **Channel** is one of `firstclub`, `noice` (legal entity Moksh), `blinkit` (legal entity Zomato Hyperpure). |
| D4 | **A dispatch with no invoice number still gets a row** (a placeholder), and its value counts toward the month. The real number is filled in later from the GRN copy. |
| D5 | **An invoice number read from a GRN is written back to the challan**, so dispatch, accounts and this page all agree. |
| D6 | **Mismatches are flagged, never overwritten.** If the GRN's invoice number conflicts with one already on the challan, raise a flag and leave the data alone. A human resolves it. |
| D7 | **Access is `plant_manager` only** for now. This matches the existing rule that only this role sees rupee values. |
| D8 | Noice and Blinkit GRNs already arrive by forwarded email and are ingested (`services/inboundGrn.ts`). FirstClub GRNs come the same way or through the upload page. No new intake is needed. |
| D9 | **Noice and Moksh are one customer.** Noice is the brand, Moksh the legal name on POs, challans and GSTIN. They are a single channel, never two. |
| D10 | **Client GRN copies print our own invoice number**, the same one we send them (confirmed by Shobhit, 2026-09-15). So matching by invoice number (§3 rules 1–2) is the normal path. Qty-fit (rules 3–4) is only a fallback for a GRN the parser couldn't read the number from. |

## What exists (verified 2026-09-15)

- **`Challan`** is the invoice record. Fields used here:
  - `externalInvoiceNo`: the real GST invoice no, typed at `/api/challans/finalize`.
  - `dispatchedAt`, `poNumbers[]`, `clientName`, `clientGstin`, `isTest`.
  - `lines[]`: `dispatchedUnits × unitSellPrice × (1+gstRate)`.
  - Rows count as shipped when `status ∈ DISPATCHED_STATUSES` (dispatched/reconciled/discrepancy).
- **Placeholder invoice numbers already exist.** `services/grnDispatchRecognition.ts` records a forgotten
  dispatch with `externalInvoiceNo = GRNDISP-<po>`. That value, plus blank/null on older challans, is what
  "no invoice number yet" means (D4).
- **`GrnReceipt`** has one doc per (org, PO, client GSTIN). `grns[]` keeps every uploaded GRN with its
  `parsedLines`, and `reconciliation` is aggregated **per PO**. It carries **no invoice number and no link to a
  challan**. This is the gap for D1.
- **Parsers:**
  - `grnParse.ts` sends the PDF to Claude and returns `{poNumber, client, lines}`. It does not extract an invoice no.
  - `grnParseXlsx.ts` maps header aliases (SKU/qty/PO/batch/damaged/rejected) and has no invoice column.
- **`ClientTerms`** has one row per (org, clientGstin) with `clientName` and `shortName`. It has no channel.
- **`SystemFlag`** is the generic flag bus (`type`, `severity`, `audience`, `payload`, `status`).
- **Reusable UI:**
  - `useStickyState` + `usePruneStaleFilter`, and the `lib/dateRange.ts` presets.
  - `lib/csv.tsx` (`CsvButton`).
  - The filter bar in `SalesOrderDispatcherPage.tsx`.

## Design

### 1. Channel tag

- Add `channel: 'firstclub' | 'noice' | 'blinkit' | null` to `ClientTerms` (default `null`).
- Rows join to it by `clientGstin`. A GSTIN with no tag shows as **Untagged**, which is visible and filterable, so a
  new customer can't silently drop out of a channel total.
- Make the tag editable wherever `ClientTerms` is edited today.
- One-off backfill script `backfill-client-channel.ts`:
  - Suggest a channel from `clientName` (`/first\s*club/i` → firstclub, `/moksh|noice/i` → noice,
    `/hyperpure|zomato|blinkit/i` → blinkit).
  - Print the suggestions. Write them only with `--apply`.

### 2. Extract the invoice number from GRNs

- Add `invoiceNo: string | null` to `ParsedGrn`, and `parsedInvoiceNo` to `GrnReceipt.grns[]` (`UploadSchema`).
- **PDF:** add `"invoiceNo": string|null` (the supplier/vendor invoice number the GRN references) to the
  Claude instruction, then normalise it in `normalizeParsedGrn`.
- **xlsx/csv:** add an `INVOICE_HEADERS` alias set (`invoice no`, `invoice number`, `vendor invoice no`,
  `supplier invoice`, …). Apply a multi-value guard like the PO one: exactly one distinct value is used, otherwise `null`.
- **Matching key:** `normInvoiceNo(s)` = uppercase with every non-alphanumeric stripped (`MS/0412` ≡ `MS-0412` ≡ `ms 0412`).
  Always compare normalised values, but store what was printed.

### 3. Attribute each GRN upload to one invoice

Add to `UploadSchema`:
- `challanId: ObjectId | null`
- `matchedBy: 'invoice_no' | 'qty_fit' | 'manual' | null`

Attribution runs in `commitGrn` after the push, for both the upload and inbound-email paths. The same function
runs in the backfill (§6).

For an upload on PO `P`, let `C` = the dispatched challans whose `poNumbers` include `P`, for the same client GSTIN.

1. **Invoice no present, and it equals a `C` challan's real `externalInvoiceNo`** → attach, `matchedBy='invoice_no'`.
2. **Invoice no present, but no `C` challan carries it:**
   - If exactly one `C` challan is a **placeholder** (null/blank/`GRNDISP-*`), or the placeholders can be
     told apart by qty fit (rule 4), then attach, `matchedBy='invoice_no'`, **and write back** (§4).
   - Otherwise (no placeholder, or a placeholder tie), attach nothing and raise **`grn_invoice_mismatch`** (§4).
3. **No invoice no on the GRN, and `C` has exactly one challan not yet attributed** → attach, `matchedBy='qty_fit'`.
   No write-back.
4. **No invoice no, and several unattributed challans** → pick the one whose SKU set matches and whose
   `Σ|dispatched − received|` is smallest.
   - If the best score is strictly better than the next, attach with `matchedBy='qty_fit'`.
   - On a tie, attach nothing. The upload shows as **Unallocated GRN** (§5), and a human assigns it.

A challan already attributed to another upload is still a valid target: one dispatch can have several GRN copies.
Its GRN value is the sum over all uploads attached to it, and the existing `grnContentSig` dedup already stops
re-forwards from double-counting.

### 4. Write-back and the mismatch flag (D5, D6)

**Write-back** happens only when the challan's `externalInvoiceNo` is a placeholder:
- Atomic `findOneAndUpdate({ _id, orgId, externalInvoiceNo: <the placeholder value it had> }, { $set: { externalInvoiceNo, invoiceNoSource: 'grn', invoiceNoFromGrnAt } })`.
- If the conditional update loses a race, treat it as a mismatch. Never blind-overwrite.
- Add `invoiceNoSource: 'dispatch' | 'grn'` (default `'dispatch'`) to `Challan`, so every screen can show the
  "from GRN" badge.
- **Implementer must check:** every denormalised copy of the invoice no. Do `AccountEntry.source.ref`, the challan
  PDF, and the Tally/accounts exports read it from the challan or from a copy? Update each copy in the same step,
  or they drift.

**Never overwritten:** a challan whose `externalInvoiceNo` is a real (non-placeholder) value that differs from the GRN's.
Instead, raise a `SystemFlag`:
```
type: 'grn_invoice_mismatch', severity: 'warning', audience: ['plant_manager'], source: 'grn_attribution',
message: 'GRN for PO <P> cites invoice <X>, but no dispatch on that PO carries it',
payload: { grnReceiptId, grnFileHash, poNumber, clientGstin, parsedInvoiceNo, candidateChallanIds[] }
```
- Dedupe on `(orgId, type, payload.grnFileHash)` while the flag is `open`.
- The `flagEmail` alarm→email bridge should cover this type. Confirm that during the build.

**Human resolution** is a row action on the register (§5), **Resolve**, with two choices:
- **(a) Assign to invoice:** pick a challan. Sets `challanId`, `matchedBy='manual'`, no write-back.
- **(b) Use GRN's number:** an explicit, confirmed overwrite of the challan's `externalInvoiceNo`, audited with
  `invoiceNoSource='grn'` and a note of who did it and when.

Either choice resolves the flag.

### 5. The page: `/b2b-billing` ("B2B Billing")

Nav entry under Sales, `plant_manager` only.

```
┌ Period [This month ▾]  Channel [All ▾]  Customer [All ▾]  GRN [All ▾]                ┐
│ PO no. [______]  Invoice no. [______]                                 [Export CSV]   │
└──────────────────────────────────────────────────────────────────────────────────────┘
 Billed (incl GST)  ₹13,02,400   42 invoices · 3 pending invoice no.
 GRN received       ₹10,88,100   Awaiting GRN ₹1,72,000   Short ₹4,300   Unallocated GRN ₹38,000
 FirstClub ₹8.1L · Noice ₹3.2L · Blinkit ₹1.7L · Untagged ₹0

 Date   Invoice no.            PO no.    Channel    Customer        Invoice ₹   GRN ₹    Var ₹  GRN
 14 Sep MS/0412                FC-88123  FirstClub  FirstClub…      48,200     47,900   -300   short
 14 Sep MS/0409  [from GRN]    ZP-4410   Blinkit    Zomato Hyper…  1,12,000  1,12,000     0   received
 12 Sep —  pending             FC-88123  FirstClub  FirstClub…      31,000         —      —   awaiting
 11 Sep MS/0402 ⚠ mismatch     MK-771    Noice      Moksh…          64,500         —      —   [Resolve]
 —      Unallocated GRN        FC-87990  FirstClub  FirstClub…           —     38,000      —   [Assign]
 ──────────────────────────────────────────────────────────────────────────────────────────────────────
 Totals (filtered)                                                13,02,400 10,88,100 -4,300
```

**Columns:**
- Date (`dispatchedAt`, IST)
- Invoice no, with a badge: `pending` / `from GRN` / `⚠ mismatch`
- PO no. A multi-PO challan shows all its POs, and the PO filter matches any of them.
- Channel
- Customer (`ClientTerms.shortName` ?? `clientName`)
- Invoice ₹ (incl GST)
- GRN ₹: attributed uploads' `receivedQty × that challan line's unitSellPrice × (1+gstRate)`
- Variance ₹
- GRN status: `received` (variance 0), `short`, `excess`, `awaiting` (no upload attached), `matched by qty` as a
  secondary tag

**Unallocated GRN rows:** uploads with `challanId=null` become rows with no invoice value. They add to GRN totals but
never to Billed, so received value can't vanish from the page.

**Filters:**
- **Period:** This month (default), Last month, custom range. Implemented as `dateRange.ts` presets on `dispatchedAt`.
- **Channel:** All / FirstClub / Noice / Blinkit / Untagged.
- **Customer:** from the rows in range.
- **GRN status.**
- **PO no. and Invoice no.:** contains-match.

All filters are sticky (`useStickyState`, pruned when a value goes stale).

**Totals:** the strip and the footer both recompute from the **filtered** rows. The per-channel split stays visible
even when a channel filter is applied, so the full picture is always one glance away.

**Test data:** exclude `isTest` challans. There is no toggle.

**CSV:** the filtered rows, with columns exactly as displayed, plus raw `clientGstin` and `invoiceNoSource`.

### 6. API

**`GET /api/billing/register?from&to`**, `plant_manager` only.
- `orgId` comes from `res.locals`.
- Returns `{ rows, unallocated }` for challans dispatched in `[from, to)`. Filtering and totals happen on the
  client: a month is a few hundred rows at most.
- Server side: one `Challan` query in range, the matching `GrnReceipt` docs by `(poNumber, clientGstin)`, and one
  `ClientTerms` lookup.
- Rupee values come from the same `lineValue` helper `grnReconcile.ts` uses, so this page and SO Dispatch agree
  to the paisa.

**`POST /api/billing/grn-attribution`**, `plant_manager` only.
- Body `{ grnReceiptId, fileHash, action: 'assign' | 'use_grn_invoice_no', challanId }`.
- Allowlisted fields and atomic conditional updates. Resolves the related flag.
- Returns opaque error codes (`attribution_failed`, `challan_not_on_po`, `stale`).

### 7. Backfill (existing GRNs)

`backfill-grn-invoice-attribution.ts` runs as a dry run by default, and writes only with `--apply`.
- For each upload with a stored `fileUrl`: re-parse to fill in `parsedInvoiceNo`, then run §3 attribution and §4
  write-back and flags.
- Legacy uploads without `fileUrl` fall back to qty-fit only.
- Prints a summary: attributed by invoice no / by qty / unallocated / written back / flagged.
- Run it against dev first. Note: Mongo is dev-walled via `MONGODB_DB`, and re-parsing PDFs calls the Claude API.

## Out of scope

- Charts, trends, and month-over-month comparison.
- Channel sell-through (the FirstClub `/channel-sales` feed, which is retail GMV, not our billing).
- Supplier-side purchase POs (`MaterialPO`).
- Access for roles other than `plant_manager`.
- Payment/collection status (that lives in AR on `AccountEntry`; it could become a later column).

## Tests

- `test-grn-invoice-parse`:
  - `normalizeParsedGrn` keeps `invoiceNo`.
  - The xlsx invoice-column alias is recognised, and the multi-value guard returns null.
  - `normInvoiceNo` equivalences.
- `test-grn-attribution`, one test per rule in §3:
  - exact match
  - placeholder write-back, including `GRNDISP-*`
  - real-number conflict → flag and no write
  - flag dedupe
  - single-challan qty fit
  - multi-challan qty fit with a clear winner
  - tie → unallocated
  - race on the conditional update → flag
- `test-billing-register`:
  - FirstClub PO with 3 challans and 2 GRNs → 3 rows, correct per-row GRN ₹, totals.
  - Placeholder row counted in Billed.
  - Unallocated GRN counted in GRN but not in Billed.
  - `isTest` excluded.
  - Month boundary in IST.
  - Non-`plant_manager` gets 403.
- `test-billing-attribution-resolve`: assign, use-GRN-number (audited), flag resolved, stale refusal.
- **Verify:** backend `npx tsc --noEmit`; frontend `npm run build`; `verifier-ui` on `/b2b-billing` as plant_manager.

## Open for the build session

1. List every place that reads the invoice number off a copy rather than the challan (§4 write-back check).
2. Our invoice number is printed on client GRNs (D10). Take one real ingested GRN from each of FirstClub,
   Noice/Moksh and Blinkit and confirm the parser pulls it out. If a parsed GRN comes back with no invoice number,
   treat that as a parser gap to fix, not a normal qty-fit case. For xlsx feeds, record the actual header name
   in `INVOICE_HEADERS`.

## Revision after the prod dry run (2026-09-15, during the build)

A read-only dry run of the attribution backfill against prod (`MONGODB_DB=mflow`, `--no-reparse`) showed the
"one GRN copy receipts exactly one invoice" model in §3 is wrong for real data. Out of 338 GRN uploads, 70
came out ambiguous under it:

- **Noice/Moksh: one GRN receipts several dispatches of a PO** (50). The GRN named SKUs 783207, 846391 and
  951845, while the PO's two challans each carried a subset.
- **FirstClub: several GRN copies for one dispatch** (6). The second copy found the only challan on the PO
  already claimed.
- **Genuine ties** (14). Several dispatches of the same SKU that quantities can't tell apart. The invoice
  number printed on the GRN (D10) resolves these once the re-read runs.

**What changed (supersedes §2–§5 where they conflict):**

- **Fields are lists.**
  - `ParsedGrn.invoiceNos: string[]`, and `GrnReceipt.grns[].parsedInvoiceNos: [String]`.
  - `grns[].challanIds: [ObjectId]`, where empty means unallocated.
  - The xlsx parser collects every distinct invoice number instead of nulling on more than one.
  - The PDF prompt asks for an array.
- **Attribution** (`services/invoiceAttribution.ts` `decideAttribution`):
  - Every printed number matches a dispatch on the PO → attach to all of them.
  - Exactly one number not on the PO → it fills a placeholder, if exactly one placeholder is the plausible home
    (one placeholder, or a strict qty-fit winner among several). That is the only write-back.
  - Anything else with numbers → `invoice_mismatch` + flag, no write.
  - No numbers, one dispatch on the PO → attach, even if another copy already claimed it.
  - No numbers, several dispatches → strict single-dispatch qty fit among unclaimed dispatches. A tie is
    `ambiguous`.
  - If no single dispatch holds every SKU, attach to the unclaimed dispatches that together cover the GRN's SKUs.
- **Register value split:**
  - Uploads pinned to the same set of challans are pooled.
  - `allocateReceived` splits the pool per SKU in dispatch order: each challan takes up to what it shipped, and
    any excess goes to the last one.
- **Human resolution API:** `POST /api/billing/grn-attribution
  { grnReceiptId, fileHash, challanIds[], useGrnInvoiceNo?: { challanId, invoiceNo, expectedInvoiceNo } }`.
  `invoiceNo` must be one printed on that GRN.
- **Scripts take `--commit`** (repo convention), not `--apply`. The attribution backfill's dry run calls the
  same `attributeReceiptUploads` with `{ dryRun: true }`.

**Prod dry run after the revision** (no re-read): 267 attributed by quantity, 45 waiting on a dispatch that was
never recorded (correct), 26 ambiguous, 0 flags, 0 write-backs.

**Flags are board-only.** `grn_invoice_mismatch` is severity `warning`, and `flagEmail` only emails `critical`
types, so it shows on the Alarms board and not in email.
