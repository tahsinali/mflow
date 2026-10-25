# B2B payments: what each client actually paid, invoice by invoice

**Status:** BUILT 2026-10-26 — all three slices, approved by Shobhit 2026-10-25. See §8 Build notes.
**Raised by:** Shobhit, 2026-10-24 — "to finally complete b2b billing — 1 scope is due which is if the invoice is
paid or not, if paid how much was paid (likely gap because GRN amount is less than invoice amount, and secondly,
TDS 0.1% is deducted by all clients…). Firstclub does not send payment emails, but Blinkit and Noice do… sometimes
invoice number can have typos."
**Decisions by:** Shobhit, 2026-10-24/25, in the conversation recorded below.
**Sample documents:** 6 Zoho "Payments Made" PDFs from Moksh/Noice (payments 347531, 348227 ×2, 348951, 350197,
350316), 5 Eternal advices (Hyperpure, 1–15 Oct 2026), and the Kotak current-account statement 1–25 Oct 2026
(31 Firstclub credits). Findings in §2 were checked against prod data on 2026-10-25.

## 1. The problem

B2B Billing shows, per invoice, what was invoiced and what the client's GRN accepted. It does not show what was
**paid**. Payments arrive three different ways, none of them in MFlow:

- Noice and Eternal (Hyperpure + Blinkit) email a payment advice — one UTR covering many invoices, with a
  per-invoice split.
- Firstclub sends nothing; each payment is a bare bank credit.

And no client pays the invoice value. Each pays a *different* base, net of TDS, sometimes net of debit notes,
sometimes in parts. Without knowing what each client's arithmetic is, "short by ₹X" is noise. With it, the only
number that needs a human is the gap nobody can explain.

## 2. What the samples show (verified against prod, 2026-10-25)

### Noice (Moksh Enterprises) — Zoho "Payments Made", `message-service@sender.zoho-books.in`

Page 1: Payment#, Payment Date, UTR, Amount Paid. Page 2: `Bill Number | Bill Date | Bill Amount | Payment Amount`.

- **"Bill Amount" is our invoice minus 0.1% TDS** — TDS never appears as a column.
  MS001271: invoice ₹48,163.75, Bill Amount ₹48,117.90, difference ₹45.85 = 0.1% of taxable (₹45.87).
  MS1208: ₹34,692.44 vs ₹34,659.36. MS001236: ₹12,418.29 vs ₹12,406.44.
- **Payment Amount = Bill Amount − their debit notes**, to the paisa:

  | Bill | Deducted | Debit note (confirmed CN) |
  |---|---|---|
  | MS1218 | 25,007.62 | BLR-DN877941 |
  | MS1219 | 8,031.19 | BLR-DN877936 |
  | MS1212 | 3,228.11 | BLR-DN876482 |
  | MS1224 | 1,330.20 | MBF-DN879247 |
  | MS1217 | 421.03 | MBF-DN877639 |
  | MS001270 | 575.00 | BLR-DN886928 |
  | MS001267 | 110.00 | MBF-DN885918 |
  | MS001271 | 75.01 | MBF-DN887089 |

- **Part payments are normal.** MS1199: ₹2,801.61 (15 Oct) + ₹688.18 (16 Oct) = the full bill. MS1208 in two
  parts. MS001235: ₹2,886.76 of ₹28,303.93 so far; MS001248: ₹9,064 of ₹89,645.17.
- **A deduction can land on a different bill than its debit note cites.** MS1208 is ₹25.01 short after both
  parts — exactly MBF-DN891232, whose `appliedBills` names MS001291.
- **Some deductions match no debit note.** MS1227: ₹445.89, nothing on file.
- **Bill Date is their booking date, not our invoice date** (MS001235 "20-10-2026"). Never used for matching.
- Old-sheet numbers (`MS1208`) and MFlow numbers (`MS001236`) appear side by side.
- The same advice can arrive twice (`Payment-348227.pdf` and `Payment-348227 (1).pdf`).

### Eternal (Hyperpure and Blinkit) — `sap@zomato.com`

`Invoice Reference | Invoice Date | Base Value | GST | Total Amount | TDS Deducted | Net Payable`, one UTR + amount.

- **TDS is explicit and always `round(Base Value × 0.001, 2)`** (MS1155: 3,719.07 → 3.72).
- **"Total Amount" is the GRN value, not our invoice.** MS1155: our invoice ₹4,256.61, their total ₹3,905.03;
  MS1075: ₹1,557.28 vs ₹1,468.01. The GRN shortfall is simply not paid — no debit note.
- The advice does not say which Eternal entity paid. MFlow has three: Hyperpure Karnataka (`29AAACZ8867B1ZW`),
  Hyperpure Telangana (`36AAACZ8867B1Z1`), Blinkit (`36AAFCG9846E2ZB`).

### Firstclub — bank credits only

`NEFT IN4262… FIRSTCLUB TECHNOLOGY PRIVAT` on the Kotak current account (`2449320350`). One UTR per invoice, mostly.

- **Firstclub pays GRN value − 0.1% TDS**, checked against the 21 sheet rows that carry a UTR:
  MS1137 GRN ₹1,16,207.50 → paid ₹1,16,093.27; MS1177 GRN ₹13,701.10 → ₹13,687.71; MS1136 ₹7,401.24 → ₹7,394.12.
- Matching the 31 credits (1–24 Oct) on that basis: **13 hit exactly one invoice** (all five checkable against the
  sheet were right), **9 hit several** (almost all ₹7,468.88 — a ₹7,476 repeat order with dozens of identical
  invoices; the sheet shows they are paid oldest-first), **9 hit none** (large credits whose GRN value in MFlow
  differs from Firstclub's, e.g. MS1144, MS1137 — or credits covering several invoices).
- One credit (₹7,394.12) matched the *wrong* invoices on amount alone; the sheet says MS1136. Amount is evidence,
  not proof.

## 3. Decisions

| # | Decision |
|---|---|
| D1 | **Every payment is confirmed by a human; nothing is marked paid automatically** (Shobhit: "you can always let the user confirm if the payment is indeed for the txn you have identified"). MFlow pre-fills the match; a person accepts or corrects it. |
| D2 | **Only `plant_manager` and `accountant` can confirm** (Shobhit, 2026-10-25). This is the existing money gate (`hasMoneyAccess`). Ops manager does not confirm payments — unlike credit notes (D18 there). |
| D3 | **One `Payment` per UTR**, with one allocation line per invoice it pays. An invoice's *paid* is the sum of its confirmed allocations across all payments — part payments add up (MS1199). |
| D4 | **Each client has a basis — the value it pays on:** Noice = invoice value; Eternal (Hyperpure, Blinkit) and Firstclub = GRN value. Stored per client (`ClientTerms.paymentBasis: 'invoice' \| 'grn'`), set once, editable. |
| D5 | **TDS is 0.1% of the taxable value of the basis** (Shobhit, 2026-10-25), i.e. `basis / (1 + gstRate) × 0.001`. Where the advice states TDS (Eternal), the stated figure is used and ours is only a check. |
| D6 | **Expected payment = basis − TDS − credit notes landed on this bill.** The gap (invoice − paid) is shown split into **TDS · credit note · GRN short · unexplained**. *Unexplained* is the only figure that needs a person; it is what the filter and the status key on. Tolerance for "fully explained": max(₹2, 0.02% of the payment). |
| D7 | **Status per invoice:** Unpaid · Part-paid (paid > 0, expected not reached, nothing unexplained yet) · Paid · Paid, gap unexplained · Overdue (unpaid past due date, using existing terms). |
| D8 | **Matching an advice line to an invoice:** client set (Noice → Moksh GSTIN; Eternal → the three Eternal GSTINs), then invoice number with the GRN matcher's loose key (zero padding, `_X` suffixes, spacing), then **amount as the tie-breaker** — the advice's Bill Amount / Total Amount against our invoice net of TDS / GRN value. This tells apart the old sheet's MS1236 from MFlow's MS001236. The advice's date is ignored. A line that matches nothing, or more than one, is left unticked for the confirmer to pick. |
| D9 | **Eternal's entity is found by the match**, not the document: the line's client is whichever of the three Eternal GSTINs owns the matched invoice. |
| D10 | **A deduction can be pointed at a credit note at confirm time.** When a bill is short by an amount equal to an open credit note of that client (MS1208 ₹25.01 = MBF-DN891232), the confirm screen suggests it; accepting moves that credit note's `appliesTo` to this bill (the "landed on" bill — the same D7 split the credit-note design already makes). Never automatic. |
| D11 | **Firstclub: match bank credits from the bank statement MFlow already reads.** Lines with direction `in` whose description names Firstclub become *payments to match*. Suggest the unpaid Firstclub invoice whose expected payment equals the credit within tolerance; on a tie, the oldest. No fit → "match by hand", where one credit may be split across several invoices. Shobhit chose (b) best-fit with (c) manual fallback, 2026-10-24. |
| D12 | **Bank statements are cross-checks for advices, not gates.** If a committed statement has a credit with the advice's UTR or amount on the payment date (±3 days), the payment shows "seen in bank ✓". Statements are uploaded monthly, so the absence of one never blocks a confirm. |
| D13 | **Intake is by email forward from `shobhit@millstory.in` to the GRN inbox** (`grn-millstory@nexaawiot.resend.app`, already trusting that sender). The pipeline recognises a payment advice by the **original sender inside the forwarded message** (`message-service@sender.zoho-books.in`, `sap@zomato.com`) plus document shape, and runs **before the debit-note and GRN stages**. A mail recognised as a payment advice never falls through to the GRN catch-all; one it cannot read is parked, not dropped. Forwarding is switched on only when slice 1 is live — until then an advice would land in the GRN review queue. |
| D14 | **An advice can also be uploaded by hand** on the Payments screen (same parse), for older advices and anything forwarding missed. |
| D15 | **Duplicates are skipped by UTR + client** (and by file hash before paying for a parse). A re-forward of the same advice is a no-op. |
| D16 | **Receivables follow confirmed payments.** On confirm, each invoice's receivable is settled when expected is reached and the unexplained gap is within tolerance; otherwise it stays open showing what is still owed. Un-confirming a payment re-opens it. |
| D17 | **Sheet payments become `Payment` rows once (source `sheet`).** The September–October sheet already carries received amount, date and UTR for 242 invoices. They are backfilled as confirmed payments so every invoice reads from one place; a later advice or bank credit with the same UTR is recognised as already recorded. |
| D18 | **Scope: invoices dated 2026-09-01 onwards** — the same cutoff as the sheet import. |
| D19 | **Parse with the existing Claude PDF path**, like debit notes and GRNs. Both templates are regular; the parse returns header (payer, payment no., date, UTR, amount) + lines (invoice ref, bill amount, base, GST, TDS, paid). The parse is checked: lines must sum to the UTR amount (±₹1) or the advice is parked as `sum_mismatch`. |
| D20 | **Unexplained deductions are surfaced, not chased by MFlow.** MS1227's ₹445.89 shows as unexplained with a filter on B2B Billing; following it up with the client is a person's job. |

## 4. Data

**`Payment`** (new) — `orgId`, `source: 'zoho_advice' | 'eternal_advice' | 'bank' | 'manual' | 'sheet'`,
`payerName`, `clientGstins[]` (resolved), `utr`, `paymentNo` (Zoho Payment#), `paidOn`, `amount`,
`fileUrl`, `fileHash`, `emailId`, `bankLine: { statementId, lineIndex } | null`,
`status: 'awaiting' | 'confirmed' | 'parked' | 'dismissed'`, `parkReason`,
`lines: [{ rawInvoiceNo, rawBillAmount, rawBase, rawGst, rawTds, amount, invoice: { kind: 'challan' | 'imported', id } | null,
suggestedBy: 'number+amount' | 'number' | 'amount' | null, creditNoteId | null }]`,
`confirmedBy`, `confirmedByName`, `confirmedAt`. Unique on `(orgId, utr)` where `utr` is set.

**`ClientTerms.paymentBasis`** — `'invoice' | 'grn'` (D4). Seeded: Moksh = invoice; Hyperpure ×2, Blinkit,
Firstclub ×2 = grn.

Nothing else changes shape. The register reads allocations; receivables are settled through the existing
`AccountEntry` statuses.

## 5. Screens

**B2B Billing** — new columns **Paid** (sum, with the UTR list on hover), **Paid on** (latest), **Gap**
(invoice − paid; hover shows TDS · CN · GRN short · unexplained), and a payment status chip (D7). Filters:
*Unpaid*, *Part-paid*, *Gap unexplained*. Period totals gain Paid and Unexplained.

**Payments** (new, plant manager + accountant):
- *To confirm* — each advice/credit with its lines: invoice suggested, amount, expected, gap split, ticks.
  Change invoice, split a credit across invoices, point a deduction at a credit note (D10), confirm, dismiss.
- *Bank credits to match* — Firstclub credits from committed statements without a payment yet.
- *Confirmed* — searchable by UTR / invoice; un-confirm (D16).
- Upload an advice (D14).

## 6. Slices

1. **Advices in, confirmed by hand.** `Payment` model, Noice + Eternal parse, email stage + upload, matching
   (D8–D10), Payments screen, B2B Billing columns, receivable settle, sheet backfill (D17). Tests use the sample
   advices' parsed lines as fixtures (not the PDFs). Ships with the Gmail filters switched on afterwards.
2. **Firstclub from bank statements.** Credits from committed statements, suggestion (D11), manual split,
   "seen in bank" cross-check on advices (D12).
3. **TDS by client and quarter**, for checking against Form 26AS.

## 7. Open before building

- **The forwarded message format.** Debit notes established that `evt.from` is always our own forwarding
  address; the original sender must be read from the forwarded body/headers. One real forward of each advice
  (to a test address, or with the stage in log-only mode) settles where it appears.
- **Bank statements.** The last committed statement was August; Shobhit is uploading through 15 Oct and will
  then upload **every Sunday** (2026-10-25), so Firstclub credits are at most a week behind. Constraint of the
  existing flow: a commit **replaces** that account's lines for every month the file touches
  (`routes/bank-statements.ts`, unique `{orgId, month, accountLabel}`); tags survive by reference number. So each
  weekly file must run from the **1st of the earliest month it covers** — a file for 26 Oct–2 Nov would leave
  October holding only 26–31 Oct. Slice 2 should warn on a commit that would drop lines a month already had.
- **The 9 unmatched Firstclub credits** include large ones (₹3,99,564.60, ₹2,13,180.03, ₹2,07,943.89, ₹1,16,093.27). Whether
  they each pay one invoice whose GRN value MFlow has wrong, or several invoices, decides how often manual split
  will be used.

## 8. Build notes (2026-10-26)

- **Code.** `models/Payment.ts`; `services/paymentAdviceParse.ts` (Claude read + arithmetic + trust), `paymentMatch.ts`
  (pure: expected, matching, status), `payments.ts` (targets from the B2B Billing register, ingest, confirm/undo,
  receivables, bank credits, sheet backfill, TDS), `inboundPayment.ts` (email stage); `routes/payments.ts`;
  frontend `payments/PaymentsPage.tsx`, B2B Billing columns, System Admin switch. Tests: `test-payments.ts`.
- **Trial on the real samples (read-only, prod data):** all 10 advices read with no park; all 47 lines matched the
  right invoice (MS001242 → the renamed MS1242_N). Noice deductions reconcile to the paisa with confirmed credit notes.
- **Additions found while building:**
  - Hyperpure's September invoices have no GRN in MFlow, so a GRN shortfall would read as "short". A confirmed
    Eternal line's printed "Total Amount" stands in as the GRN value where MFlow has none.
  - D7 "paid short" vs "part-paid": paid ≥ 90% of expected with the rest unexplained = short; below = part-paid.
    MS1227 (₹800 of ₹1,245.89) therefore reads part-paid; its remaining ₹445.89 shows either way.
  - A bank credit is never suggested for an invoice dated after it (a 28 Sep credit fitted a mid-October invoice).
  - Bank statement lines have no id and a re-upload replaces them, so a bank credit is identified by its UTR.
  - Moksh's debit notes leave the same Zoho account as its payment advices: the payment stage ignores any mail whose
    subject classifies as a debit note or GRN.
  - Statement commit returns `would_drop_lines` (409) when the file doesn't cover transactions a month already holds;
    the page asks before re-sending with `confirmDrop`.
- **Go-live steps:** deploy; run `src/backfill-sheet-payments.ts` (dry run, then `--apply`); switch on "Also read
  client payment advices" (System Admin → Inbound GRN by email); then set up the two Gmail forwards.
