# Credit notes from Moksh debit notes

**Status:** BUILT 2026-10-07 — all five slices. Slices 1–2 live in prod 2026-10-07; 3–5 merged after. See §Build notes.
**Raised by:** Shobhit, 2026-10-06 — "when we send an invoice to Noice (Moksh enterprises), if there is a
piece shortage or piece damage, they simply send back a debit note... if we do not create a credit note
against it, it will add to our outward GST liability."
**Decisions by:** Shobhit, 2026-10-06, in the brainstorm recorded below.
**Sample documents:** `MBF-DN787921` (20-08-2026), parsed in §3; five more (13-09 → 05-10-2026) in §3a, which
**overturn Finding 1** — the invoice number is usually blank.

## The problem

Moksh GRNs the quantity actually inwarded and raises a debit note for the shortage. **Their debit note does
not reduce our outward liability** — only *our* credit note, reported in GSTR-1 Table 9B (CDNR), does. Today
nothing in MFlow knows a debit note exists: it arrives in a mailbox, the deduction comes out of a payment, and
no credit note is raised. We pay output GST on pieces the customer never accepted.

MFlow already computes the shortage per invoice (B2B Billing register) and already books a rupee credit
(`grn_credit` AccountEntry). Neither is a GST document: no invoice reference, no HSN, no tax split, no number.

## Decisions

| # | Decision |
|---|---|
| D1 | **The debit note is the only trigger.** A GRN shortage on its own never creates a credit note — we never credit more than the customer has formally claimed. |
| D2 | **Interface-first: every credit note is confirmed by a human.** Auto-detection pre-fills the fields; it never issues on its own. A debit note confidently matched to the *wrong* invoice is the dangerous failure — it produces a credit note with a wrong GST reference that nobody looks at. A confirmation step on every one is cheap against an irreversible mistake. |
| D3 | **MFlow numbers and dates the credit note, at confirmation.** `CN/FY/n` through the existing `Counter` (sibling of `assignInvoiceNo`). "Awaiting confirmation" burns no number, so a debit note can sit, be re-parsed, or be rejected at zero cost. |
| D4 | **Revisit D3 if turnover reaches ₹10 crore.** Confirmed below ₹10cr AATO (Shobhit, 2026-10-06). Since 1 Apr 2025, an AATO of ₹10cr+ cannot report a document to the IRP **more than 30 days after its document date**, credit notes included — and dating at confirmation plus a monthly batch to the CA would breach that for anything dated early in the month. Above the threshold, the number and date must move to export time, and the post-confirmation download becomes an unnumbered preview. |
| D5 | **One debit note = one invoice, many lines.** No fan-out across invoices; none of `decideAttribution`'s multi-challan machinery is needed. A debit note can carry several SKU lines (§3a), including **zero-quantity lines** that must be dropped, not credited at ₹0. |
| D6 | **The credit note's value equals the debit note's value.** Taxable amount, units and the GST split are taken from the debit note; **HSN comes from our challan line** (their document carries none). Deliberately NOT recomputed from our own rate: they have already deducted that exact figure from a payment, so crediting a different one would make our AR and their AP diverge permanently. Our GRN shortage is shown as a sanity check (D8), never used to compute. |
| D7 | **Two references, not one.** The GST reference is the *original* invoice (`MS0750`); AR nets against the bill the credit was actually set off against (`MS0826`). Both stored. See §3, Finding 2. |
| D8 | **Verify, but show rather than gate.** Their claimed shortage is displayed beside ours (`dispatched − accepted`) with a ₹1 tolerance — the threshold the GRN overview already uses for a material variance. The human decides; the system does not block. |
| D9 | **The reason for the credit is irrelevant** (Shobhit, 2026-10-06: "in credit note i dont care what is the reason for credit, and neither should anyone, if its a debit note, we have to give a credit note against it"). `Discrepancy Type` is recorded and displayed, never acted on; no value parks a row. This follows from D6 — once the amount comes from the debit note instead of being recomputed, the reason cannot change the arithmetic. **The one check that survives is not a classification:** if the debit note's GST rate differs from the rate on the original invoice, surface it, because a credit note must carry the rate of the supply it reverses. |
| D10 | **Shortage and damage at receipt only.** "GRN & Purchase Return" covers physical returns, which also need stock back in (`FinishedGoodsLedger` / `StockAdjustment`) and can cite a different invoice. Out of v1 — a return raises a flag saying a credit note must be raised by hand. Never silently nothing. |
| D11 | **The email subject is the pipeline discriminator, matched positively in both directions.** Matching neither pattern parks the mail and notifies; it must never fall through to the GRN catch-all. |
| D12 | **Parse with the existing Claude PDF path**, not a bespoke regex. The template is regular enough for regex, but this PDF's font maps every character 29 code points down — exactly the quirk that silently breaks text extraction and doesn't trouble a renderer. |
| D13 | **Snapshot at confirmation.** The PDF renders from stored figures, never from live data, so a re-download in six months is byte-identical. House pattern already — `Challan.ts`: "Price/tax are snapshotted onto lines at dispatch so issued invoices are immutable." |
| D14 | **Export is a date range over the CREDIT NOTE date**, with per-row include/exclude, producing a zip of PDFs plus a schedule CSV covering exactly the selected set. Credit-note date because that is the GST period it is reported in; ranging on invoice or debit-note date would scatter credit notes across periods and the CA would file the wrong set. |
| D15 | **The FIRST export freezes the rows it contains**; re-export is unlimited and byte-identical. Export is repeatable over arbitrary ranges, so freezing on every export is wrong — but a numbered document that has left the building cannot be edited. The dialog names how many rows will lock. A single-row on-screen preview never freezes. |
| D16 | **A "Confirmed, never exported" view with a count.** The ability to exclude a row creates the risk of permanent omission — exclude a disputed one, move on, and nobody notices it was never sent, which is the original exposure reintroduced by a convenience feature. Without this guard, don't ship the exclude. |
| D17 | **No IRN is recorded back.** MFlow's job ends at the export; the IRP record lives with the CA. **Consequence, accepted:** MFlow can never confirm a credit note was actually filed, which makes D16 the *only* completeness check the system has. |
| D18 | **Access: `plant_manager` + `ops_manager` + `accountant`.** Deliberately wider than the B2B Billing register (`plant_manager` only) and wider than the app-wide money gate (`hasMoneyAccess` = plant_manager + accountant, `middleware/auth.ts:22`) — because the person running this workflow is seeded as `ops_manager` and would otherwise be locked out of their own screen. |
| D19 | **Client address: parse once, then store.** Take Moksh's registered address off the first debit note, write it to `ClientTerms`, and let a human correct it. A credit note must print the recipient's name, address and GSTIN; `ClientTerms` has no address field today. |
| D20 | **Aging deadline: 30 November following the end of the FY of the supply** (or the annual return, whichever is earlier). After that a credit note is a commercial credit only and cannot reduce tax. |

| D21 | **The debit note's unit rate always equals our invoice's ex-GST unit price** (Shobhit, 2026-10-06). Prices change often and without notice, so the rate is a *fingerprint of which invoice* the debit note is about. Two uses: (a) **ranking** — among the PO's candidate challans, prefer the one whose line `unitSellPrice` matches each credited line's rate; (b) **verification** — on the suggested invoice, a per-line rate mismatch means *wrong invoice*, not a pricing dispute, and is shown loudly beside the variance. Compare within ±0.005/unit (their print truncates: `23.8095` vs `23.80952` on different notes). Still show, don't gate (D8). |
| D22 | **MFlow is the only credit-note issuer** (Shobhit, 2026-10-06). `CN/<yy-yy>/<nnnn>` (13 chars, under GST's 16) from MFlow's own counter. If a credit-note issuing portal is ever adopted, MFlow's numbering is discontinued rather than run in parallel — never two series at once. |
| D23 | **A credit note cannot be confirmed without an original invoice**, and that invoice number + date print on it (Shobhit, 2026-10-06). No suggestion ⇒ Confirm stays blocked until a human picks one. |
| D24 | **Dismissing a debit note (no credit note will be raised) is `plant_manager` only** (Shobhit, 2026-10-06). Everyone in D18 can confirm, change invoice, re-read or upload; only the plant manager can say "no credit note". |
| D25 | **PDF is plain**: our name/address/GSTIN (Company Profile), recipient from the debit note / `ClientTerms`, original invoice ref, lines, tax split, amount in words, authorised-signatory line. No logo, bank details or declaration. |
| D26 | **No backfill** of debit notes received before go-live (Shobhit, 2026-10-06). |

## What exists (verified 2026-10-06)

- **Intake.** `routes/webhooks.ts` → Resend inbound; pipelines ordered sales → PO → **GRN (catch-all)**. A stage
  that matches does *not* fall through. `evt.subject` is carried through; `inboundGrn.ts:161-164` already mines a
  PO ref from subject + body (`parenPoRef`, `grnMatch.ts:36`). Per-pipeline settings are
  `{ address, allowedSenders, enabled }`.
  **Critical:** `evt.from` is always *our own forwarding address* — clients auto-forward and never mail the
  inbound address directly (`inboundGrn.ts`, the xlsx-routing comment). So `sw@aorborc.com` never appears as the
  sender and `allowedSenders` **cannot** separate debit notes from GRNs. The subject carries all of it, which is
  why D11 is structural rather than a convenience.
- **The shortage figure.** `GrnReceipt.grns[].parsedLines` (`receivedQty` / `damagedQty` / `rejectedQty`), with
  **accepted = received − damaged − rejected** (`routes/challans.ts:239`). `services/grnReconcile.ts` and
  `billingRegister.ts` already compute invoiced vs received value per invoice; `invoiceAttribution.ts` already
  pins each GRN upload to the challan(s) it receipts.
- **Everything a credit note legally needs is already on the challan.** `Challan.lines` carries `hsn`, `gstRate`
  and `unitSellPrice` (ex-GST), and **`challans.ts:472` refuses to dispatch a line missing any of them** — so
  every dispatched line is credit-note-ready. `externalInvoiceNo` + `dispatchedAt` give the reference.
- **Tax maths.** `services/gst.ts` `gstMode()` + `taxSplit()` reproduce the sample document to the paisa (§3).
  `services/amountInWords.ts` exists for the document.
- **Numbering.** `services/challanNumber.ts` — `financialYear()` + an atomic per-(org, FY, series) `Counter`.
  `assignCreditNoteNo()` is a direct sibling of `assignInvoiceNo()`.
- **Document rendering.** `pdfkit` + `pdf-lib` are in `backend/package.json`; `services/poPdf.ts` and
  `tracePdf.ts` are the house pattern, `pdfPrimitives.ts` the shared helpers, `tracePdfMerge.ts` the pdf-lib
  precedent. CSV is hand-rolled in `bankStatementExport.ts` (`csvCell` / `csvRow`) — reuse, don't add an idiom.
  **`archiver` is a new dependency** (D14); Node's `zlib` does deflate but not the zip container.
- **Nav badges.** `navItems.ts` supports `badgeKey` (Incidents uses `toTriage`), so the awaiting-confirmation
  count is existing machinery — and it is what stops this becoming a page nobody opens.
- **The rupee credit that exists today.** `accountEntries.ts reconcileReceivableCreditForPo()` → one PO-level,
  GST-inclusive negative receivable (`source.kind: 'grn_credit'`), created at PO close, no invoice linkage, no
  tax split, no document. Tests: `test-ar-grn-credit.ts`.
- **No e-invoicing, IRN or GSTR integration anywhere.** The challan + tax-invoice PDFs were deliberately removed
  (`ab987bcd`, `5b03dbf6`) because invoicing is external. D17 keeps MFlow out of the IRP entirely.
- **The SKU shape is already parsed.** `test-sku.ts` carries this exact description, including its mangled
  PDF-extraction variant, resolving to 400g.
- **`ClientTerms` has no address** — only `clientGstin`, `clientName`, `shortName`, `paymentTermsDays`,
  `billingEmail`, `sendReminders`, `channel`. Hence D19.

## The sample document — `MBF-DN787921`

Subject: `The Debit Note <number> has been created in Moksh Enterprises Private Limited for RAINIER FOODS AND
HEALTH PRIVATE LIMITED`. **PDF attached** (confirmed, Shobhit 2026-10-06). Their system calls it a *Vendor
Credit*; system generated, no signature.

| Field | Value |
|---|---|
| Note # | `MBF-DN787921` |
| Date | 20-08-2026 |
| Reference number | `MBF000219365` — **equal to GRN No** |
| Discrepancy Type | `QDN` |
| GRN No | `MBF000219365` |
| Po No | `MBFPO159435` |
| Invoice No | **`MS0750`** |
| Item | NOICE Freshly Ground Sharbati Atta (Whole Wheat Flour) 400.0 g |
| Qty × Rate = Amount | 11.00 × 28.857 = 317.43 |
| SGST 2.5% / CGST 2.5% | 7.94 / 7.94 |
| Total | ₹333.31 |
| Credits Applied Bills | Bill `MS0826`, 23-08-2026, bill amount 23,713.50, payment amount 333.31 |

**Finding 1 — the invoice number is printed on the document** *(true for this sample only — see §3a: blank on
all five later ones)*, in a fixed `Notes` block with the GRN and PO
numbers. And because `Reference number == GRN No`, there are **two independent routes** to the invoice: the
printed number, and GRN ID → the `GrnReceipt` upload → its already-pinned `challanIds`. Cross-check them against
each other and against our computed shortage: three-way agreement is available before anything is confirmed.

**Finding 2 — the GST reference and the AR application are different invoices (D7).** The debit note is *about*
`MS0750` but the credit is set off against bill `MS0826`, three days later. The credit note must reference
`MS0750` or it is wrong for GST; the cash deduction lands on `MS0826` or AR never reconciles — net them in the
same place and `MS0826` stays short by ₹333.31 forever while `MS0750` looks overpaid. Today's `grn_credit` has
neither link, so this is currently invisible.

**Validation.** `taxSplit(317.43, 5, 'intra')` → 7.93575 → 7.94 each → 333.31, exactly their total. Both GSTINs
are `29` (Karnataka) so `gstMode()` correctly returns `intra`, matching the 2.5 + 2.5 on the document. Quantity
is in **pieces** (11), directly comparable to `Challan.lines.dispatchedUnits` — no kg conversion anywhere.

**Rounding.** Their rate carries three decimals and they round the subtotal *before* adding tax; `lineValue()`
rounds only at the end. Identical here, divergent by a paisa in principle — hence D8's ₹1 tolerance rather than
an equality test.

## §3a. Five more debit notes (13-09 → 05-10-2026) — what changed

| Note # | Date | Type | Lines (qty × rate) | Sub / Total | GRN No | Po No | Invoice No | Applied bill |
|---|---|---|---|---|---|---|---|---|
| BLR-DN833226 | 13-09 | QDN | 1kg 42 × 52.381 | 2,200.00 / 2,310.00 | BLR000175244 | BLRPO144173 | *blank* | MS1011, 13-09 |
| MBF-DN847694 | 23-09 | *absent* | 5kg 0 · **1kg 3 × 52.38095** · 400g 0 | 157.14 / 165.00 | MBF000236209 | MBFPO166957 | *blank* | MS1094, 23-09 |
| MBF-DN850694 | 25-09 | *absent* | **5kg 1 × 253.37143 · 1kg 1 × 52.38095** · 400g 0 | 305.75 / 321.03 | MBF000236544 | MBFPO167513 | *blank* | MS1104, 25-09 |
| BLR-DN853731 | 27-09 | QDN | 400g 36 × 23.8095 | 857.14 / 900.00 | BLR000181517 | BLRPO148708 | *blank* | MS1119, 27-09 |
| BLR-DN862517 | 05-10 | *absent* | **5kg 4 × 253.37143 · 1kg 8 × 52.38095** | 1,432.54 / 1,504.16 | BLR000184476 | BLRPO150917 | *blank* | MS1165, **03-10** |

**Finding 3 — `Invoice No` is blank on 5 of 6.** The printed number (§2 rank 1) is the exception, not the
rule. **The Po No is the primary route**: `Challan.poNumbers` (indexed) and `GrnReceipt.poNumber` both key on it,
and `GrnReceipt` has **no GRN-number field at all**, so the "GRN No → upload" route in Finding 1 does not exist
as written — GRN No is only an audit field. Revised ranking in §2.

**Finding 4 — multi-line, with zero-quantity padding.** Two documents list the whole SKU family and put `0.00` on
the lines not short. Parse every line, drop `qty == 0`, credit the rest. `lines[]` was already an array in §4;
D5 now says so.

**Finding 5 — `Discrepancy Type` is optional.** Absent on 3 of 5. D9 already makes it info-only; the parser
must treat it as nullable, never as a required field whose absence parks the row.

**Finding 6 — the tax block has noise rows.** `CGST0-Reform (0%) 0.00` / `SGST0-Reform (0%) 0.00` appear beside
the real 2.5% rows, in no fixed order. Parse tax rows as `{kind, rate, amount}`, drop zero-rate zero-amount rows,
then assert `taxable + Σtax == total` within ₹0.01. The `-Reform` suffix is a label, not a rate.

**Finding 7 — rounding: per line, then tax on the subtotal.** Each line amount is rounded (253.37143 → 253.37),
tax is computed once on the subtotal (305.75 × 2.5% = 7.64375 → 7.64). All six reproduce to the paisa this way.
Confirms D6: take their figures, don't recompute.

**Finding 8 — two warehouse prefixes, `BLR-` and `MBF-`,** carried consistently through note #, GRN and PO
(`BLR-DN…` / `BLR000…` / `BLRPO…`). Same Moksh GSTIN on both. The note-number dedupe key must include the prefix
(it does, as a whole string); nothing else changes.

**Finding 9 — the applied bill can predate the debit note** (BLR-DN862517: DN 05-10, bill MS1165 03-10). Every
document still lists exactly one applied bill; open item 2 stays open with six-for-six singletons.

**Finding 10 — the rates look like a GST-inclusive price ÷ 1.05**: 52.38095 = 55/1.05, 23.80952 = 25/1.05,
253.37143 = 266.04/1.05. The August 400g line was 28.857 (≈ 30.30/1.05) against 23.80952 in September — the same
SKU at two prices. Either our price changed between the two invoices, or theirs is not our invoice price. This
was open item 1 — **resolved (Shobhit, 2026-10-06): our price changed.** Prices change often and without
notice, but **the debit note's unit rate (ex-GST) always equals our invoice's `unitSellPrice` (ex-GST)** —
e.g. 400g at 23.8095. See D21.

## Design

### 1. Intake — `services/inboundDebitNote.ts`

A pipeline inserted **before** GRN in `webhooks.ts` (GRN is the catch-all and must stay last). Settings gain
`inboundDebitNote: { address, allowedSenders, enabled }` alongside the other three.

Subject patterns, tolerant of `Re:` / `Fwd:` prefixes:

```
debit note:  The Debit Note (\S+) has been created in (.+) for (.+)
GRN:         GRN & Purchase Return (\S+) \|\| (.+) \|\| (\w+)_(\S+)
```

The debit-note pattern **asserts both parties** — customer against `ClientTerms.clientName`, the "for" party
against `Organization.company.legalName` — so a notification raised for a different vendor can never be misfiled
as ours. Matching neither: park + notify, non-retrying status, a human uploads it manually. Reuses
`inboundGrn`'s existing handoff for an un-allowlisted sender and for a missing attachment.

**Second safety net:** after parsing, cross-check the document against the route it took. A document calling
itself a debit note that arrived through the GRN parser must bail, not file — a debit note parsed as a GRN writes
phantom received quantities into `GrnReceipt`, corrupting the very shortage figure the screen shows for
confirmation. The confirmer would be validating against poisoned data.

**Dedupe** on debit-note number *and* `fileHash` (`grnContentSig`'s precedent), so a re-forwarded notification
cannot double-credit.

### 2. Suggestion ranking (not auto-attribution)

The screen pre-selects a best guess and **shows where it came from**, because that is what tells the confirmer
how hard to look:

1. `Invoice No` printed on the PDF → the challan whose `externalInvoiceNo` matches (`invoiceNoKeys` / `normInvoiceNo`).
   Rare (1 of 6) but decisive when present.
2. `Po No` → challans with that PO in `poNumbers` (same client GSTIN). **One challan → that's the suggestion.**
   Several → narrow by the `GrnReceipt` (keyed on `poNumber`) uploads' pinned `challanIds`, then by
   **per-line rate match (D21)** — the challan whose `unitSellPrice` equals each credited line's rate — then
   per-SKU fit: dispatched-minus-accepted units that cover every credited line.
3. Amount fit against the per-invoice shortfall MFlow already computes for that customer in the window
4. Nothing — the confirmer picks from candidates

Where 1 and 2 disagree, **show both**. `GRN No` is stored for audit only — nothing in MFlow is keyed on it. No flag type, no `attributionNote` enum: the human is already looking.

### 3. The section — `/credit-notes`

Nav entry under Dashboards beside B2B Billing, roles per D18, `badgeKey` carrying the awaiting-confirmation count.

**Awaiting confirmation** — one row per parsed debit note:

| DN / date | Type *(info only)* | They credit | Suggested invoice | Our shortage | Variance | Applied to |
|---|---|---|---|---|---|---|
| MBF-DN787921 · 20-08 | QDN | 11 pcs · ₹333.31 | **MS0750** *(printed on PDF)* | 11 pcs · ₹333.31 | ✓ | MS0826 |

Actions: **Confirm** (assigns `CN/FY/n`, dates it, snapshots the figures, renders the PDF), **Change invoice**
(candidate picker), **Reject** with a reason.

**Credit notes** — the archive: CN number, date, original invoice, DN reference, customer, taxable / tax / total,
export state, Download. Date-range and customer filters with a totals strip, same idiom as the billing register.
Plus the **Confirmed, never exported** view (D16) and an **upload a debit note** entry point mirroring
`GrnUploadFormPage.tsx`, so a missed email or portal-only document is recoverable without an engineer.

### 4. `CreditNote` model

```
orgId, clientGstin, clientName, isTest                  // isTest explicit — see CLAUDE.md footgun
debitNote:  { number, date, referenceNumber, discrepancyType /*nullable*/, grnNo, poNo,
              claimedInvoiceNo, fileHash, fileUrl, source, emailId }
challanId, invoiceNo, invoiceDate                       // D7: the GST reference (MS0750)
appliedTo:  [{ invoiceNo, challanId, amount, billDate }] // D7: the AR application (MS0826); array per §Open
suggestedBy: 'invoice_no' | 'grn_no' | 'amount_fit' | null
lines:      [{ clientSku, productLabel, hsn, units, rate, gstRate,
               taxable, cgst, sgst, igst }]              // money from THEIR debit note; hsn + clientSku
                                                         // from OUR challan line (D6). qty-0 lines dropped.
totals:     { taxable, cgst, sgst, igst, total }
claimed:    { units, taxable, total }, variance          // their figures, kept for audit
status:     'parked' | 'awaiting_confirmation' | 'confirmed' | 'exported' | 'rejected'
creditNoteNo, creditNoteDate, confirmedBy, confirmedAt
firstExportedAt, firstExportedBy, exportCount            // D15 — freeze is firstExportedAt != null
```

### 5. Export

Date range over `creditNoteDate` (D14) + per-row include/exclude → `archiver` zip of `CN-<number>.pdf` plus a
schedule CSV (original invoice reference, both dates, taxable, CGST/SGST/IGST, total, debit note reference)
covering **exactly** the selected set — the schedule must match the zip contents or the CA reconciles against
the wrong list. First export stamps `firstExportedAt`, which is the freeze (D15).

### 6. AR

An `AccountEntry` keyed to the `CreditNote` (`source.kind: 'credit_note'`), amount `-total`, netting against the
**applied** bill (D7), no `dueDate` — it reduces outstanding without entering the collection timeline, the
existing `grn_credit` rule. Books at confirmation: cash reality doesn't wait for the CA.

**Double-counting risk, must be resolved in the build.** `grn_credit` already nets the same shortfall at PO
level. Recommendation: treat `grn_credit` as the *provisional* estimate and cancel it once a credit note is
confirmed for the same shortfall, so there is exactly one live credit per gap. The alternative — excluding
CN-covered shortfalls from the `grn_credit` computation — spreads the rule across two services.

### 7. Flags and aging

- Debit note sitting unconfirmed → flag after N days (proposed 7).
- **Confirmed but never exported** → the completeness guard (D16), and the only one MFlow has (D17).
- **30 November deadline** (D20) → escalating flag as the date approaches. For the sample (Aug 2026 supply) that
  is 30 Nov 2027.
- Purchase return received → flag for manual handling (D10).
- All of it rides existing `services/flags.ts` + `flagEmail.ts` + the digests.

## Open items (none block the build)

1. ~~Does the debit note's rate ever differ from the rate on the original invoice?~~ **Resolved → D21:** never;
   it always equals our ex-GST unit price. Prices themselves change often (400g: 28.857 Aug → 23.8095 Sept). Per D9 a difference is surfaced rather than classified — but it
   is worth knowing whether it ever actually happens before deciding how loudly.
2. **Can `Credits Applied Bills` list more than one bill?** Six-for-six singletons so far. Fine for GST either way (the reference stays the
   original invoice), but the AR netting has to split — hence the array in §4.
3. ~~`grn_credit` supersession~~ **Resolved in the build (see §Build notes): remainder, not cancel.**
4. **Separately tracked, not part of this build:** `Bangalore_<PO>` in the GRN subject is a PO reference nothing
   currently reads — `parenPoRef`'s regex is `/\((\d{5,})\)/` and needs parentheses, so it only ever fires on
   the FirstClub `Po(139015)` shape. A free, more authoritative PO signal. `Bangalore_` is probably also a
   warehouse token, which would be a tiebreaker for the "one GSTIN, two POs the same day" Noice case already in
   `test-po-run-routes.ts`.

## Build slices

1. **Intake only.** Subject discriminator both ways, attachment fetch, parse, dedupe, park + notify. Rows land
   in `awaiting_confirmation`. No numbering, no documents. Delivers what you have nothing for today: you know a
   debit note arrived and is unanswered.
2. **The section + confirm.** Suggestion ranking, the comparison against our shortage, `CN/FY/n` + date +
   snapshot, the PDF, `ClientTerms` address capture (D19).
3. **Export.** Date range, include/exclude, `archiver` zip + schedule, first-export freeze, the
   confirmed-never-exported view.
4. **AR rework.** CN-level entry against the applied bill; supersede `grn_credit`.
5. **Flags + aging**, including the 30-November escalation.

Slice 1 is independently valuable and carries none of the GST risk, so it can ship on its own.

## Build notes (2026-10-07) — choices made while building, beyond D1–D26

- **`grn_credit` keeps the remainder, it isn't cancelled (open item 3).** `reconcileReceivableCreditForPo` now
  subtracts the totals of credit notes issued against the same PO (`debitNote.poNo`) and keeps only what is left;
  under ₹1 it cancels (rounding between our reconciliation prices and their figures, not a gap). Cancelling
  outright would have dropped the uncovered part of a partly-claimed shortfall. The rule lives in ONE place —
  the grn_credit computation — and confirm re-derives it, so one shortfall is never credited twice.
- **One AR entry per credit note** (`source.kind: 'credit_note'`, `appliesTo` = the first applied bill; any
  further bills are named in the entry's note). Every debit note seen so far applies to exactly one bill, and
  the ledger's unique (kind, id) key allows one entry per source. Split it if a multi-bill note ever appears.
- **AR is booked best-effort at confirm and self-healed daily** by the sweep — a credit note, once numbered,
  must stay issued even if the AR write fails.
- **The aging sweep rides the finance digest's 07:00 cron** (`/accounts/sweep`) — no new Scheduler job. Flags:
  `debit_note_unconfirmed` (≥ 7 days, warning), `credit_note_unexported` (its month is over → warning; past the
  11th of the next month, the GSTR-1 due date → critical), `credit_note_deadline` (D20: ≤ 60 days warning,
  ≤ 14 critical). One open flag per (type, credit note), escalated in place; critical pages the D18 roles.
- **Deadline supply date:** the original invoice once confirmed; while waiting, the PO's EARLIEST dispatch to
  that client (the conservative choice — an April debit note for a March supply belongs to the earlier FY).
- **Export schedule CSV is in GSTR-1 Table 9B column order** (recipient GSTIN, name, note no/date, type C, place
  of supply, reverse charge N, Regular B2B, value, rate, taxable, IGST/CGST/SGST, cess) plus the original invoice
  and debit-note trail. Dates DD-MM-YYYY, credit-note dates in IST.
- **`archiver@5.3.2`**, the copy `exceljs` already installed — declared directly with a one-line lockfile edit
  and a local type shim, so no package changed.
- **D10 purchase returns:** a debit note whose Discrepancy Type reads as a return (`return` / `RTV` / `PRN`) is
  parked with reason `purchase_return` ("raise by hand, book the stock back in"). No return sample has been seen
  — revisit the pattern when one arrives.
