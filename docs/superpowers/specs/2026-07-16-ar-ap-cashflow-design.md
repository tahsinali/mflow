# Accounts Receivable / Payable + Cash-Flow — Design Spec

**Date:** 2026-07-16
**Status:** Approved design (brainstorm), pending implementation plan
**Owner:** Tahsin

## 1. Purpose & framing

An **operational cash-visibility + reminder layer** that sits *alongside* MillStory's real
accounting software — it is **not** a book of record. Its job is: *"what's coming in, what's going
out, who to chase, don't miss a payment."*

The sharpest daily pain is **cash position** (can I cover what I owe as it comes due), so the
centerpiece is a **forward cash-flow timeline**, with reminders and a Daily Review surface on top.

### Explicitly OUT of scope (YAGNI — "lightweight")
- Partial payments (an entry is a single toggle: open ↔ settled).
- GST liability / tax accounting, reconciliation against bank, multi-currency, interest/late fees.
- Live Alarms / SystemFlags for overdue money (the daily digest + Cash page overdue row cover it).
- Vendor-facing emails of any kind (see §5). Vendor `billingEmail` is kept for possible future
  payment-advice, but nothing emails vendors in this build.

## 2. Data model — `AccountEntry` (one unified, thin collection)

Chosen over "derive-on-the-fly" because mark-paid, the committed→due lifecycle, and reminder state
all need stored state anyway; a small collection is the lighter path and snapshots the amount at
event time (a later edit to the source challan/PO does not rewrite history).

| field | notes |
|---|---|
| `orgId` | tenant |
| `type` | `'receivable' \| 'payable'` |
| `party` | `{ gstin, name }` — client (AR) or vendor (AP) |
| `source` | `{ kind: 'challan' \| 'material_po', id: ObjectId, ref: string }` — ref = challanNo / PO number, for drill-back |
| `amount` | ₹ incl GST — `challanDispatchedValue(lines, gstMode)` (AR) / `computePoTotals(...).grandTotal` (AP) |
| `issuedAt` | dispatch date (AR) / receipt date once received (AP); PO-create date while committed |
| `termsDays` | snapshot of terms used (client/vendor specific, else org default) |
| `dueDate` | `issuedAt + termsDays`; **null** while an AP entry is `committed` |
| `status` | AR: `open → settled`. AP: `committed → open → settled`. Both: `+ cancelled` |
| `settledAt` / `settledBy` / `note` | set by the mark-paid/received action |
| `lastReminderAt` / `reminderCount` | anti-spam for external dunning |
| timestamps | createdAt/updatedAt |

Unique index `(orgId, source.kind, source.id)` → **idempotent upsert** (re-dispatch / partial
receipt never duplicates an entry).

### Lifecycle (this is where the "log at dispatch" / "log at PO creation" directives land)

- **Challan finalized/dispatched** → upsert AR entry, `status: open`,
  `dueDate = dispatchedAt + client terms`. Reminder-eligible immediately.
- **PO approved (all kinds)** → upsert AP entry, `status: committed`, amount from the *estimate*
  (`estUnitCost`), `dueDate: null`. Appears in the money-out **pipeline only — no reminders, not in
  dated weeks**. (Trigger is *approval*, not draft creation: a draft is work-in-progress that can be
  edited or rejected; approval is the real commitment to the vendor. Wiring the hook into the shared
  approve path — `materialPoLifecycle` — also covers all five PO kinds in one place, like the PO
  emails.)
- **PO fully received** (`status` reaches `received`) → same entry flips to `status: open`, amount
  updated to *actual* cost, `dueDate = receivedAt + vendor credit days`. Reminder-eligible.
- **Mark paid/received** → `settled`; drops off cash-flow + reminders. (An `unsettle` is allowed to
  correct mistakes.)
- **Source cancelled** (PO rejected/deleted, challan voided) → entry `cancelled`.

Notes:
- Amount source for a challan already exists: `challanDispatchedValue` (`services/grnReconcile.ts`).
- White-label POs may carry no cost → amount 0; they simply don't affect cash flow. Acceptable.
- Partial receipts: one entry per PO; it flips to `open` when the PO reaches full `received`. (We do
  not create per-receipt payables — lightweight.)

## 3. Cash-flow timeline (centerpiece)

A **forward weekly ledger** (weeks match the mill's rhythm; horizon ~8–12 weeks), answering "when does
money land / leave, and am I ever underwater?"

```
                  IN        OUT       NET        RUNNING
Overdue          ₹1.2L     ₹0.4L     +₹0.8L      —
This week        ₹3.0L     ₹4.5L     −₹1.5L     <projected balance>
Week of Jul 28   ₹2.1L     ₹1.0L     +₹1.1L     ...
Week of Aug 4    ₹4.0L     ₹6.2L     −₹2.2L     ...  ⚠️ negative
```

- **IN** = `open` receivables with `dueDate` in that week. **OUT** = `open` payables due that week.
- **NET** = in − out.
- **RUNNING = absolute projected balance.** Plant manager sets a **manual "cash on hand"** opening
  balance + as-of date (we cannot read the real bank balance — that's accounting). Running =
  `openingBalance + cumulative net from the as-of date`. A negative running balance flags a squeeze.
- **Overdue row** (top): past-due in and out — the collections / pay-now signal.
- **Committed payables** (PO raised, not received) are shown as a **separate "Committed — awaiting
  receipt: ₹X" figure** above the timeline, NOT slotted into dated weeks (no due date yet → no fake
  precision).
- **Drill-down:** click a week → the underlying entries (which clients owe, which vendors to pay),
  each linking back to its challan / PO.
- Below the timeline: **Receivables** and **Payables** lists, each with a **mark paid/received** button.

**Opening balance** stored on `Organization.settings` (`cashOnHand`, `cashOnHandAsOf`),
plant-manager-editable inline on the Cash page.

**Access:** the Cash Flow page is pure ₹ → **plant_manager only** (consistent with keeping money
gated to plant_manager across MFlow).

## 4. Configuration (Phase 1 — already shipped)

Already live from the AR/AP config phase:
- `ClientTerms` (per-GSTIN `paymentTermsDays`, `billingEmail`, `sendReminders`) — System Admin editor.
- `Vendor.paymentTermsDays` / `billingEmail` / `sendReminders` — Vendors page.
- Org `settings.financeNotifyEmails` (internal digest recipients),
  `defaultReceivableTermsDays`, `defaultPayableTermsDays` — System Admin.

Terms resolution: client/vendor-specific term if set, else the org default.

## 5. Reminders & surfaces

A **daily sweep** (Cloud Scheduler cron, mirroring compliance/watchtower `POST /sweep` +
`CRON_SECRET`) reads open entries and:

1. **Internal digest → `financeNotifyEmails`** (one email/day): cash snapshot (AR outstanding, AP due,
   committed pipeline, projected balance if opening balance set); money-in due next 7 days + overdue;
   money-out due next 7 days + overdue. This is the "don't miss anything" email.

2. **Daily Review "Cash" tile** (plant-manager-gated): "Next 7 days: ₹X in / ₹Y out · net ₹Z ·
   overdue AR ₹A," linking to the Cash Flow page.

3. **External client dunning (AR, opt-in only):** clients with `sendReminders` + `billingEmail` get a
   polite digest of their due/overdue invoices. Anti-spam via `lastReminderAt` (not re-dunned within
   ~5 days). **No vendor emails** — the "need to pay" reminder is internal (the digest); proactively
   emailing a vendor that we owe them is backwards.

Reuses the existing email service (`services/email.ts` — Resend via fetch, `resolveRecipients`,
escaping/₹ helpers). New content builders: internal finance digest, per-client dunning.

## 6. Surfaces & API (indicative)

- `GET /accounts/cashflow?weeks=N` → `{ openingBalance, asOf, weeks: [{ weekStart, in, out, net, running }], overdue: {in,out}, committed, totals: { arOutstanding, apDue } }`
- `GET /accounts/receivables` / `GET /accounts/payables` → lists (open + recently settled), plant-manager.
- `POST /accounts/:id/settle` / `POST /accounts/:id/unsettle` → mark paid/received.
- `PATCH /accounts/opening-balance` → set cash-on-hand + as-of date.
- `POST /accounts/sweep` → cron (CRON_SECRET) all-orgs digest+dunning; else manual single-org (plant_manager).
- Generation hooks wired into: challan finalize (AR); the shared PO approve path in
  `materialPoLifecycle` (AP committed, covers all kinds); each PO-kind receive (AP flip-to-due); PO
  reject + challan void (cancel).

## 7. Phasing

- **Phase 1 — Config** ✅ shipped (client terms, vendor terms, org finance settings).
- **Phase 2 — Ledger + Cash page:** `AccountEntry` model, generation hooks (dispatch, PO approve, PO
  receive, cancel), `GET /accounts/*` + settle/opening-balance routes, the Cash Flow page (timeline +
  lists + mark-paid + opening balance), plant-manager gating.
- **Phase 3 — Reminders & surfaces:** ✅ shipped. `services/financeDigest.ts` (pure `financeSnapshot`
  + internal-digest / client-dunning content builders + `financeSweep`/`financeSweepAllOrgs`);
  `POST /accounts/sweep` (CRON_SECRET all-orgs, else plant_manager single-org); Daily Review **Cash**
  tile (plant-manager-only, bundled under the value gate → `payload.cash`, `CashSummary` section
  linking to `/accounts`); shared `sendResendEmail`/`dedupeEmails` helpers in `services/email.ts`. Anti-spam
  via `AccountEntry.lastReminderAt`/`reminderCount` (`shouldRemind`, 5-day window). No vendor emails.

  **Cloud Scheduler wiring (deploy step):** create a daily job that POSTs `/api/accounts/sweep` with
  the `x-cron-secret` header (same `CRON_SECRET` as compliance/watchtower), morning IST so "collect
  today / pay today" lands before the workday:
  ```bash
  gcloud scheduler jobs create http finance-digest-daily \
    --location=asia-south1 --schedule="30 8 * * *" --time-zone="Asia/Kolkata" \
    --uri="https://<mflow-api-url>/api/accounts/sweep" --http-method=POST \
    --headers="x-cron-secret=$CRON_SECRET"
  ```
  A no-op until `RESEND_API_KEY` is set (sends silently skipped); the snapshot still returns.

## 8. Testing focus

- Entry generation idempotency + lifecycle transitions (dispatch→open, create→committed,
  receive→open with actual amount + due date, settle, cancel).
- Terms resolution (specific vs default) and due-date math.
- Cash-flow bucketing (weekly boundaries, overdue vs dated, committed excluded from weeks, running =
  opening + cumulative net).
- Digest/dunning content builders (pure functions) + anti-spam gating; sweep no-ops without
  RESEND_API_KEY.
- Role gating (plant_manager on cash/settle/opening-balance).
