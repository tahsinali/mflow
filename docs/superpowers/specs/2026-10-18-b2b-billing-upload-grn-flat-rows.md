# B2B Billing — upload a GRN from an awaiting row, one flat row per invoice

Date: 2026-10-18 · Builds on `2026-10-08-b2b-billing-grn-source-of-truth.md` and `2026-09-15-b2b-billing-register-design.md`.

## Why

Inbound GRN email can break silently. No Moksh GRN has been filed since 2026-09-15 (273 before), so all 22
Moksh dispatches since 2026-10-13 sit at "awaiting GRN", e.g. MS001267 / MBFPO171922. Nothing on the page lets
the person looking at an awaiting row fix it there. This adds a manual fallback on that row and flattens the
page so each row reads on its own.

## 1. "Upload GRN" on every awaiting row

- An **Upload GRN** button on each row with `status === 'awaiting'`, shown only to roles that may upload GRNs
  (`CHALLAN_ROLES`, the same gate `/grn/resolve` + `/grn/commit` use).
- Accepts PDF / xlsx / xls, the same parsers as `/upload-grn` (reuse `/grn/resolve`; no new parse path).
- After the parse, an inline card under the row shows: GRN no., printed PO, printed invoice no(s), lines
  (SKU · qty · value), and the row's own PO + invoice no. beside them.
- **Mismatch → warn, allow attaching (decided).** If the printed PO or invoice no. differs from the row's
  (after `normInvoiceNo` / `poNumbersMatch`), show e.g. "GRN says PO X / invoice Y; this row is PO Z /
  MS001267". The person must tick "Attach to this invoice anyway" to proceed. A GRN with no invoice number at
  all (Hyperpure Excel) is not a mismatch; say "GRN prints no invoice number" and attach normally.
- **Commit pins the GRN to the row's dispatch(es)**, so the row joins whatever the GRN prints:
  - Add `challanIds: ObjectId[]` (manual pin) to **`GrnDocument`**, and make `billingRegister` step 5 union a
    group with the challans in its docs' `challanIds`, next to the existing invoice-key and `GrnReceipt` pin
    joins. Pinning on the GrnDocument (not only the GrnReceipt) means it works even when the dispatch's PO
    is not in MFlow and only a billing-only file is possible.
  - When the PO resolves (`resolvePoForClient` against the row's PO, else the printed PO), also run the
    normal `commitGrn` with `challanIds = [row challan]`, `matchedBy: 'manual'`, so PO reconciliation and Fill %
    on the Dispatcher page update too.
  - Allowlist the new body field (`pinChallanIds`). Check that every id is a dispatched challan of
    `res.locals.orgId` before writing, never trusting the body.
- **Already-filed GRN (duplicate hash or GRN no.).** Do not error. Add the pin to the existing GrnDocument
  (and its GrnReceipt upload, if any) and say "This GRN was already in MFlow; it is now attached to this
  invoice." This also fixes GRNs that arrived but never joined their dispatch.
- After success, reload the register. The row turns received / short / excess.
- If the same GRN is already pinned to a different challan, warn ("already attached to MS00xxxx") and let the
  person choose to move it or add this one too. Never move it silently.

## 2. One flat row per invoice (no PO grouping)

- Remove the PO header rows and the `groups` grouping in `B2bBillingPage.tsx`. Each row is one invoice.
- Columns: Invoice date · **Invoice no. · PO no.** (same row) · Channel · Customer · Ordered ₹ · Invoice ₹ ·
  GRN ₹ · Var ₹ · Fill % · Status (Upload GRN / match dispatch sit in Status).
- A row covering several POs lists them comma-separated (or as "PO1 +2" with the rest on hover).
- **Ordered ₹ per row = total ordered value of that row's PO(s)** (decided), repeated on each invoice of the
  PO. The footer's Ordered total keeps counting each PO once (it already does: `totals.ordered` dedups by PO).
- **Fill % per row = this row's GRN-acknowledged units ÷ its PO's ordered units** (decided: per row, not per
  PO; confirmed by the user 2026-10-18). A PO's rows sum to the PO's fill, which the PO summary row (§3)
  relies on. Not GRN units ÷ units dispatched on the invoice: that acceptance rate does not add up per PO.
  - Backend: add `grnUnits` (sum of the row's GRN line qty, null when no GRN) to `RegisterRow`. Ordered units
    already come back in `poTotals[po].orderedUnits`.
- Default sort stays newest first.

## 3. PO summary when filtering by PO (added scope)

- When the PO filter (`poQ`) is set, show **one summary row per matching PO** above the invoice rows:
  Ordered ₹, Invoiced ₹, GRN ₹, Var ₹, **PO fill % = sum of its rows' fill**, GRNed to date (from
  `poTotals`), and "N dispatches".
- Under a PO filter, sort that PO's invoice rows **oldest first** and label each with its dispatch sequence:
  "Dispatch 1 of 3", "2 of 3", … by `dispatchedAt` (GRN-only rows have no dispatch number). This answers "in
  what order did this PO ship".
- The sequence counts every dispatch of the PO, not just the ones in the selected period. If the period
  hides some, say "Dispatch 3 of 4 (1 outside this period)". The backend needs a per-PO dispatch count, or a
  list of dispatch dates, in `poTotals`.

## Not in scope (tracked separately)

- Finding *why* Moksh GRN email stopped (needs Cloud Run logs; `gcloud auth login`).
- A durable inbound-email log, and an alarm when a client's GRN feed goes quiet.
- Treating leading zeros as equal (MS1250 ≡ MS001250) in `normInvoiceNo`.

## Verify

- Backend `npx tsc --noEmit`; frontend `npm run build`.
- New test (`test-billing-upload-grn-pin.ts`):
  - a GrnDocument with `challanIds` joins an awaiting row whose invoice no. it doesn't print;
  - a duplicate upload adds the pin instead of failing;
  - a pin to another org's challan is refused.
- Existing billing-register tests still pass.
- `verifier-ui`, as a role that can upload GRNs:
  - filter to an awaiting Moksh row and upload its GRN; the row turns received;
  - with a PO filter, the summary row and "Dispatch n of N" show.
