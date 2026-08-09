# GRN Reconciliation & Dispatch-Attribution Fixes

**Date:** 2026-08-09
**Status:** spec — ready to implement
**Origin:** deep audit of GRN reconciliation for MOKSH & Firstclub (see "Findings" below).

Already shipped this session (do NOT redo): PO/GRN **email recipients** reverted to the
configured `settings.poNotifyEmails` distro only — no role-based expansion — across
`notifyPoEvent`, `inboundGrn`, and `receiptReminderSweep` (commit `f0a7735`, Cloud Run
`mflow-api-00279-xkk`).

---

## Findings (why this work exists)

Per-PO GRN reconciliation is unreliable for clients who bundle/split GRNs (MOKSH, Firstclub):

- **Unattributable dispatch.** `poDispatchedLines()` only counts **single-PO** challans, so
  multi-PO bundled challans + untagged (empty `poNumbers`) challans contribute nothing. For
  MOKSH that's ₹0.45M of dispatch invisible to reconciliation. **~91% is recoverable** because
  every challan line carries a `jobId`, and the job (or its `sourceAllocations`) knows the PO.
- **Stuck "reconciled / ₹0" POs.** ~15 POs have a real client GRN but empty reconciliation and
  status `reconciled` — they read as *done/clean* but are actually ₹0-valued (e.g. `BLRPO117763`:
  dispatched ₹45,697 via untagged challans `CH/1`+`CH/2`, GRN matches exactly, shows ₹0).
- **Client-level variance is not currently computable.** Only ~36% of MOKSH dispatch (4% of
  Firstclub) is single-PO **and** GRN'd; ~50–96% is dispatched to POs the client hasn't GRN'd
  yet (pending). The two naive aggregates disagree by millions in opposite directions.
- **GRN SKU parse noise + client SKU errors.** GRN parsed lines contain HSN codes (`20081990`)
  and malformed tokens (`78LCL`); and clients sometimes cite a SKU/PO that isn't on the order
  (Firstclub GRN'd `SKU252912054` against `PO-134688`, which never ordered it).

## Data-model facts to rely on

- `Challan.poNumbers: [String]` — challan-level **set** of the distinct POs of the jobs on it.
  It does NOT record which *line* maps to which PO. May be empty (untagged) or length>1 (bundled).
- `Challan.lines[].jobId` — **required** ref to `ProductionJob`. This is the per-line PO key.
- `ProductionJob.poNumber` — a single PO **or** a concatenated merged-run label, e.g.
  `"BLRPO129624 + BLRPO129622 + BLRPO129601 + BLRPO129591 + MBFPO157320"`.
- `ProductionJob.sourceAllocations: [{ poNumber, clientGstin, units }]` — the per-PO unit split
  for a merged job (authoritative for merged jobs).

---

## Work items

### 1. Per-line dispatch attribution in reconciliation ⭐ (core fix)
**File:** `backend/src/services/grnReceipt.ts` → `poDispatchedLines()` (feeds `recomputeAndSave`).
Also touches the challan lookup (currently `Challan.find({ poNumbers: poNumber })`, which never
matches empty-`poNumbers` challans, so untagged dispatch is invisible).

**Change:** stop requiring the whole challan to be single-PO (`if poNumbers.length !== 1 continue`).
Resolve each dispatched **line's** PO by precedence:
1. Challan is single-PO → `challan.poNumbers[0]` (current behavior; also disambiguates merged jobs).
2. Else → `line.jobId → job.poNumber` when the job is a single PO.
3. Merged job (`job.poNumber` contains `+`) on a multi-PO challan → split via `job.sourceAllocations`
   matching line units; if not resolvable 1:1, **flag** the line, don't guess.

Ensure reconciliation reaches dispatch by `jobId → PO`, not only via `challan.poNumbers`.

**Acceptance:** MOKSH recovers ~₹407k of ₹445k unattributable; the ~15 stuck POs get real
dispatched values; no PO is credited units belonging to another PO on the same challan.

### 2. GRN status: no dispatch ⇒ `pending`, not `reconciled`
**File:** `grnReceipt.ts` → status assignment in `recomputeAndSave`.
A GRN with **no matching dispatch** must not be stamped `reconciled` (reads as clean/done). Use
`pending` / `awaiting_dispatch`. Do after #1 so genuinely-dispatched POs resolve first.

**Acceptance:** a GRN'd-but-undispatched PO no longer shows as `reconciled / ₹0`.

### 3. Re-reconciliation backfill (one-off, org-scoped, dry-run first)
Re-run reconciliation across all POs after #1–#2 so stuck/newly-attributable POs correct.
Optionally backfill untagged challans' `poNumbers` from `line.jobId → job.poNumber`
(`CH/1→[BLRPO117763]`, `CH/2→[BLRPO117763]`, `CH/3→[MBFPO150219, BLRPO117438]`, …) for views
that key on `challan.poNumbers`. Scope by `orgId`; print a report before writing.
(The earlier `reReconcilePoGrn` backfill keyed on PO number, so it missed PO-less challans.)

### 4. GRN parsing cleanup (SKU-noise + wrong-SKU)
**Files:** `grnParse.ts`, `grnMatch.ts`, `inboundGrn.ts`, + a small review UI.
- **Constrained parse:** pass the mapped PO's known SKU list to the parser so GRN lines map to
  candidates instead of free extraction (kills HSN/garbled SKUs).
- **SKU-overlap guard:** if none of a GRN's SKUs are on the matched PO → don't auto-file → review
  (also catches wrong-PO/wrong-SKU like Firstclub `134688`).
- **Exception-review UI:** surface only GRNs that don't cleanly map; correct by **picking from the
  PO's real SKUs** (dropdown), repoint the PO, or **flag client-error**. Keep "fix our parse" vs
  "flag client's wrong doc" as **distinct** actions — never silently overwrite a real discrepancy.
- **Alias learning:** persist `client-SKU → our-SKU` so corrections don't recur.

### 5. Client-level reconciliation view (downstream — after #1–#3)
New backend aggregation + `GET /challans/grn-*` route; frontend tab on
`frontend/src/challans/GrnUploadPage.tsx`. ₹-gate to `plant_manager` (money-visibility rule).
**Blocked** until #1–#3 land — today the inputs are ~50–96% incomplete, so the view would render
unreliable numbers. It nets out per-PO cross-splitting once dispatch is fully attributed.

### 6. Minor: duplicate challan-line guard
`CH/241` had `951845` entered twice (2+2=4). Add a dedupe/guard on challan line entry
(same `clientSku` + `batchCode` + `jobId`).

### 7. Unify GST price-basis: funnel tiles vs table columns
**Files:** GRN reconciliation view — `GET /challans/grn-list` summary aggregation
(`backend/src/routes/challans.ts`) + `frontend/src/challans/GrnUploadPage.tsx`.

**Bug:** the funnel tiles and the table columns value the *same* received quantities on
*different* price bases, so they don't tie out:
- **Tiles** (DEMAND / GRN RECD / ACCEPTED / DAMAGED / REJECTED) price each unit at the **ex-GST
  PO price** and exclude no-PO-price SKUs.
- **Table columns** (Dispatched / Received / Variance) come from the stored
  `reconciliation.totalReceivedValue`/`totalInvoiced`, which use the **GST-inclusive dispatch
  price** (= PO price × (1 + gstRate)).

Concrete case (Zomato, this-month discrepancy): tile GRN RECD **₹5,932** vs table Received rows
**₹3,354 + ₹2,875 = ₹6,229**. The gap is exactly the 5% GST — `5,932 × 1.05 = 6,229`; every SKU's
dispatch price is its PO price × 1.05.

**Change:** standardize both on **one** basis. Recommend **GST-inclusive** (matches invoices/AR and
the "Variance ₹" that's actually chased), so GRN RECD would read ₹6,229 and tie to the rows.
Whatever basis is chosen, apply it to tiles AND columns AND the SKU-exclusion rule consistently, and
update the caption.

**Acceptance:** sum of the table's Received column (in view) equals the GRN RECD tile; same for
Dispatched vs DEMAND (accounting for ordered-vs-dispatched, which is a different axis — see §note).

### 8. Per-client GRN match strategy — Firstclub (batch-code mismatch ⇒ false ₹0)
**File:** `backend/src/services/grnReconcile.ts` → `grnMatchStrategy()` / `SKU_ONLY_GSTINS`.

**Bug:** the match strategy defaults to strict **SKU + batch code**; only NOICE/MOKSH
(`29AAPCM0407K1Z7`) is opted into **SKU-only**. Clients whose GRNs carry **their own** lot numbers
(not ours) can never match under SKU+batch, so **every line reads `not_received` and received = ₹0**
even when the GRN is valid. The code comment already flags this: *"FirstClub & others stay strict
until their own rules are written."*

Concrete case — **PO-131090-FRHBLRKKH01** (Firstclub `29AAGCF0834Q1Z4`): a real GRN of 100 ×
`SKU252912054` (Sharbati 5kg ≈ ₹32k, batch `563466`) credited **0**; whole PO shows a phantom
₹154,994 discrepancy. This breaks **all** Firstclub reconciliation (a big part of why Firstclub was
only ~4% reconcilable in the audit).

**Change (minimum):** add Firstclub's GSTIN to `SKU_ONLY_GSTINS`
(`'29AAGCF0834Q1Z4'`), then re-reconcile Firstclub POs (item #3).
**Change (better, per the comment's intent):** flip the **default to SKU-only**, and keep an explicit
*batch-strict* allowlist only for clients who actually echo our internal batch codes on their GRNs —
since most clients cite their own lots. Decide which clients (if any) truly need batch-strict before
flipping.

**Acceptance:** PO-131090 shows received ≈ ₹32k (100 units of SKU252912054) and its discrepancy
drops accordingly; Firstclub POs stop showing full-value phantom ₹0-received discrepancies.

### 9. Manual GRN upload — accept xlsx + csv (not just PDF)
**Page:** https://mflow.web.app/dispatch/grn (`frontend/src/challans/GrnUploadPage.tsx`).
**Files:** `GrnUploadPage.tsx`, `backend/src/routes/grn.ts` (`POST /grn/resolve` + `/commit`),
parsers in `backend/src/services/`.

**Current state:** upload is **PDF-only** — the file input is `accept="application/pdf"` and
`/grn/resolve` hardcodes `parseGrnPdf(dataBase64)`. An `grnParseXlsx.ts` parser already exists
(built for the Hyperpure inbound-email GRN feature) but the manual page can't use it.

**Change:**
- **Frontend:** widen `accept` to include xlsx + csv
  (`.pdf, .xlsx, application/vnd.openxmlformats-officedocument.spreadsheetml.sheet, .csv, text/csv`).
- **Backend `/grn/resolve`:** branch on file type (by extension/mime carried on the upload payload):
  PDF → `parseGrnPdf`; xlsx → **reuse `parseGrnXlsx`**; csv → new `parseGrnCsv` (mirror the xlsx
  column-mapping parser). All three return the same `ParsedGrn`, so `resolveGrnToPo` / commit are
  unchanged. `pdfHash` already hashes arbitrary base64, so dedup works for any format (consider
  renaming it `fileHash`).
- **Confidence gate:** xlsx/csv carry no client name/GSTIN, so use `parseConfident(parsed, /*requireClient*/ false)`
  for those formats (same as the inbound xlsx path) — otherwise every spreadsheet routes to review.
- **Note:** the inbound-email xlsx path is gated to `settings.inboundGrn.xlsxSenders`; the **manual**
  upload needs no such gate (the operator picks the file).

**Acceptance:** a user can upload an xlsx or csv GRN on /dispatch/grn and it resolves + commits
through the same reconcile path as a PDF.

---

## Suggested order
1 → 2 → 3 (unlocks trustworthy per-PO **and** client data) → 4 (parse quality) → 5 (view). 6, 7, 8, 9 anytime
(7 is a self-contained display fix; **8 is a near one-liner with big impact** — do it early, then re-reconcile
Firstclub via #3; 9 is an independent upload-UX add that reuses the existing xlsx parser.)

## Not code (operational follow-ups)
- Chase pending GRNs (MOKSH ~₹2.0M, Firstclub ~₹1.1M un-GRN'd) — reconciliation can't confirm
  receipts that were never sent.
- Firstclub GRN for `PO-134688` cites `SKU252912054` (not on that PO) — flag back to the client.
