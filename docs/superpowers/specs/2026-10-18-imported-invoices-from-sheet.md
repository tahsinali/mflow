# Imported invoices: pre-MFlow invoices from the Google Sheet into B2B Billing + receivables

Date: 2026-10-18 · Builds on `2026-10-18-b2b-billing-upload-grn-flat-rows.md`.

## Why

MFlow started issuing invoices on 2026-10-13 (MS001233). Every earlier invoice was made in the Google Sheet
"Invoice-Oct'26 onwards" and sent to clients as PDF and paper. Dispatches were not recorded in MFlow from
2026-09-15 to 2026-10-12. So B2B Billing shows those GRNs as "no dispatch recorded", with no Invoice ₹ or
variance, and the money owed on them is not in receivables. The goods definitely shipped (a GRN exists), so
what's missing is MFlow's record of the invoice.

## Source: the sheet's "B2B Summary" tab

One row per invoice. Columns: Invoice Number, Invoice Date, PO, Invoice total, GRN, Received on, UTR, Txn ID,
Received from vendor, GRN Date, # days to payout, flag/Vendor, Pending, % DAMAGE, COGS. There is no client
column and there are no item lines; the other tabs are printed invoices. Comparison is at **total** level.

## Decisions (user, 2026-10-18)

- **Scope: invoices dated 2026-09-01 onwards only.** Older rows are too old to reconcile and are ignored
  (324 rows in scope today, no duplicates, no placeholder rows).
- **Payment.** Paid or part-paid only where the summary records a received date or amount; otherwise unpaid.
  Still owed = the sheet's Pending (GRN − received) when paid, else the invoice total. ≤ ₹10 still owed
  (rounding) = settled. Reminders follow the normal receivables flow ("let the mails go").
- **Number clashes get a client suffix, so every invoice is a unique row.** MFlow's numbering restarted at
  MS001233, which the sheet had already used for FirstClub. The sheet's invoice is imported as `MS1233_F` and
  MFlow's own MS001233 (Moksh) is renamed `MS1233_M`; likewise MS1234. The rule is general: when a sheet
  number, ignoring zero padding, equals an MFlow invoice for a different client, both get the client's
  initial as a suffix. Matching treats `MS1233_F` ≡ `MS1233` ≡ `MS001233`, but only **within one client**.
- **Dispatch date is kept (user: "an important field").** Neither the summary nor the printed invoices record
  one. It is read from a "Dispatch date" (or "Dispatched on") column when the sheet has one. Otherwise it is the
  invoice date, flagged as assumed ("dispatched 01 Sept?"). Adding the column and re-importing corrects it.
  Shown on billing rows (MFlow dispatches too), in the import preview and on receivables.
- **~0.1% short = paid.** 225 of 242 paid invoices are short by ≤ 0.12% (TDS u/s 194Q); nothing falls between
  that and 2.9%. Still owing ≤ max(₹10, 0.5%) is settled, with the shortfall in the receivable's note.
- **Billing and receivables only.** An imported invoice is not a dispatch: no job, stock, closeout or
  traceability effects. Rows it resolves keep a "dispatch not in MFlow" tag.

## Build

1. **`ImportedInvoice` model**: invoice no. as stored (with any suffix), loose key, client GSTIN + name,
   invoice date, PO, total, the sheet's GRN value, payment (received on / amount / pending / UTR / txn / flag),
   sheet row, file hash, importedBy. Unique on (org, client, loose key).
2. **Import service + routes** (`plant_manager`):
   - `POST /billing/invoice-import/preview {fileName, dataBase64}`: parses the summary tab (found by its
     "Invoice Number" header) and returns every in-scope row with its resolved client, payment, the planned
     invoice no., a default decision, and issues: `client_unresolved` (with a suggestion learned from this
     file's resolved PO shapes), `number_clash`, `in_mflow` (same client, same number → skip by default),
     `already_imported` (re-import updates payment), `duplicate_in_sheet` (skipped until decided),
     `grn_po_differs` (info only).
   - `POST /billing/invoice-import/commit {dataBase64, decisions: {[sheetRow]: {skip?, clientGstin?}}}`:
     re-parses server-side (amounts never come from the body), applies decisions (a client must be a known
     ClientTerms GSTIN), upserts invoices and receivables, and renames clashing MFlow invoices (Invoice +
     Challan.externalInvoiceNo, conditional on the old number). Idempotent: re-running updates payment.
3. **Receivables**: new `AccountEntry.source.kind = 'imported_invoice'`, ref = invoice no., issued = invoice
   date, terms from ClientTerms. Never reopens or overrides an entry a person settled in MFlow.
4. **B2B Billing register**:
   - Imported invoices join GRN groups on (client, loose key), the same as dispatches.
   - Dispatch matching also moves to the loose key within a client, so zero padding and suffixes stop
     splitting rows.
   - A GRN + imported invoice row is received / short / excess by value (±₹1).
   - An imported invoice with no GRN is "awaiting GRN".
   - Rows carry `importedInvoiceIds` and `dispatchInMflow`.
5. **Page**: "Import invoices" on B2B Billing.
   - Pick the .xlsx, review the preview (summary counts, issue rows with client picker and import/skip),
     then commit.
   - Rows from imported invoices show a "from sheet" tag and "dispatch not in MFlow".

## Upload GRN on every invoice row (user, 2026-10-18: "I will be doing the GRN upload for all")

- **Upload GRN** shows on every awaiting row, whether it's an MFlow dispatch or an imported invoice.
- `/billing/attach-grn` takes `importedInvoiceIds` instead of `challanIds`. A GrnDocument gains
  `importedInvoiceIds`, which the register joins on whatever number the GRN prints. Same warn-and-confirm
  checks; invoice numbers are compared loosely within the client.
- Sheet invoices file billing-only: no GrnReceipt, since their POs predate MFlow dispatches.
- **Add GRN file** shows on rows whose GRN came by email (no viewable copy). Uploading the same GRN (same file
  or same GRN number) attaches the file to the existing record, so there's no duplicate.

## Not in scope

- Item-level short/excess for imported invoices (the summary has no lines).
- Rows before 2026-09-01.

## Verify

- Backend `npx tsc --noEmit` and frontend `npm run build`.
- Tests:
  - parse (header detection, dates, ₹ strings);
  - preview issues and the cutoff;
  - clash suffix and rename;
  - payment → receivable status;
  - register joins imported invoices to GRNs by loose key within a client only.
- Dry-run the preview against the real sheet on prod (read-only) before the user commits.
