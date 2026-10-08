# Credit notes — enter a missing invoice number at confirmation

**Branch:** `feat/grn-cn-fixes` · **Spec it amends:** `specs/2026-10-06-credit-note-automation-design.md` (D23)

## Problem

On the Credit Notes confirm screen, a dispatch on the debit note's PO with no real invoice number (blank, or the
`GRNDISP-*` placeholder a GRN-recognised dispatch gets) shows as "can't cite — no invoice number" and Confirm is
blocked (D23). The number only arrives later if a GRN write-back fills it unambiguously
(`invoiceAttribution.ts`), which often doesn't happen. There is no way to fix it from the credit-note screen.

## Scope (agreed 2026-10-08)

- **In:** fix A. On a candidate dispatch with no invoice number, the confirmer types it in; it is saved to that
  dispatch's `Challan.externalInvoiceNo`, and the candidate becomes confirmable.
- **Out:** showing number-less dispatches under "Show all invoices" (B), using the debit note's applied-bill
  numbers as candidates (C), diagnosing why the GRN write-back misses (D). GST %/amount needs no change:
  the issued PDF already prints GST%, CGST/SGST/IGST and line totals.
- **Shelved (discussed 2026-10-08):** GRN auto-triggering dispatch (and stopping at unpacked jobs). Blocked because
  not every client's GRN copy prints the *invoiced* qty per line. A dispatch must record invoiced qty, not
  received qty (the gap is what the debit note claims), and without it partial deliveries can't be split per
  GRN without closing the PO, which is unacceptable.

## Design

1. **Separate save, not part of Confirm.** Saving the number is its own action, done before Confirm. Confirm
   burns a CN number and can't be undone, so the number is stored and shown on the candidate first. The confirmer
   then sees `Confirm & issue credit note against MS0750` and confirms in a second, deliberate step.
2. **Only dispatches the screen offers.** The challan must be one of this row's `findCandidates` (same client
   GSTIN, on the PO), and the row must be `awaiting_confirmation`. This is no general-purpose invoice editor.
3. **Fill only, never overwrite.** The write is conditional on the current value still being blank or a placeholder.
   That is the same guard `writeBackInvoiceNo` uses: atomic `findOneAndUpdate` on the exact `from` value, `stale` → 409.
4. **Duplicate refusal, normalised.** Refuse if any other challan in the org already carries the number. Compare
   via `invoiceNoKeys`, not exact string, so `MS 0750` doesn't slip past `MS0750`. A duplicate would corrupt AR
   netting and the B2B Billing register.
5. **Audit.** Add `'credit_note'` to `Challan.invoiceNoSource` and set `invoiceNoSetBy = uid` and
   `invoiceNoFromGrnAt = now`. The timestamp field is misnamed for this source; it is reused rather than adding a field.
6. **Knock-on effects (intended):** later GRN uploads on that PO now match the dispatch by invoice number. If the typed
   number is wrong, the next GRN raises `grn_invoice_mismatch`, which is a useful backstop. The B2B Billing
   register shows the number; give it a "from credit note" tag next to the existing "from GRN" one.

## Tasks

### Backend
- [ ] `models/Challan.ts` — `invoiceNoSource` enum += `'credit_note'`; update the comment.
- [ ] `services/invoiceAttribution.ts` — `writeBackInvoiceNo` takes a `source: 'grn' | 'credit_note'` arg
  (default `'grn'`, existing caller unchanged) and switches its duplicate check to normalised keys
  (`invoiceNoKeys`) over org challans with a non-placeholder number.
- [ ] `routes/creditNotes.ts` — `POST /:id/invoice-no { challanId, invoiceNo }`:
  - roles: `canView` (same as confirm)
  - validate: id format, `invoiceNo` trimmed, 1–32 chars, not a placeholder (`isPlaceholderInvoiceNo`)
  - row `awaiting_confirmation` with a `clientGstin`, else 409 `not_awaiting`
  - challan ∈ `findCandidates(...)` for this row, else 400 `challan_not_candidate`
  - candidate already has a real number → 409 `invoice_no_already_set`
  - `writeBackInvoiceNo(..., 'credit_note')` → `duplicate` → 409 `duplicate_invoice_no`; `stale` → 409 `stale`
  - opaque error codes; log details server-side
- [ ] `services/billingRegister.ts` — pass `'credit_note'` through (type + mapping at :20/:155).

### Frontend
- [ ] `creditnotes/CreditNotesPage.tsx` — on a candidate without `invoiceNo`, replace the "can't cite" badge
  with a small input + **Save invoice no.** button. On success, re-fetch the detail (the candidate now carries the
  number and stays picked). Map the new error codes in `CONFIRM_ERR`-style text (duplicate → "MS0750 is already
  on another dispatch"; stale → "reload").
- [ ] `billing/B2bBillingPage.tsx` — `invoiceNoSource` type += `'credit_note'`; "from credit note" tag.

### Tests (`test-credit-note-confirm.ts`)
- [ ] Saves on a blank candidate, and on a `GRNDISP-*` one; then confirm succeeds and cites the number.
- [ ] Refuses: non-candidate challan, a challan that already has a real number, a duplicate (incl. spacing/case
  variant), a non-awaiting row, a placeholder-shaped input, a role outside `CREDIT_NOTE_ROLES`.
- [ ] Billing register reports `invoiceNoSource: 'credit_note'`.

### Verify
- [ ] Backend `npx tsc --noEmit` + the two credit-note test files + the invoice-attribution/billing tests.
- [ ] Frontend `npm run build`.
- [ ] `verifier-ui`: a debit note whose PO dispatch has no number → type it → confirm → PDF shows it.
