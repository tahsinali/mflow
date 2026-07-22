# Operating Expense Capture — Design

**Date:** 2026-07-22
**Status:** Approved (brainstorm complete), awaiting implementation plan
**Sub-project:** 1 of 3 in the Accounting initiative

## Context: the Accounting initiative

MFlow already has a thin, operational AR/AP layer — an `AccountEntry` ledger
(dispatch→receivable, PO/repair/reimbursement→payable), a Cash Flow projection
page (manual opening balance), due-reminder emails, and a daily cash digest.
It is explicitly **not a book of record** and we are keeping it that way.

Tahsin wants to "run the business on a daily basis with real numbers" and
"create accurate monthly statements using bank statements." After brainstorming,
the work decomposes into three independent sub-projects, each shipping on its own:

1. **Operating Expense Capture** *(this spec)* — record the money-out that
   doesn't flow through a PO/repair/reimbursement (rent, salaries, utilities,
   freight, bank charges, GST payments, misc). Establishes the shared
   expense-category chart the other two reuse.
2. **Monthly Bank Statement → Statement** *(future spec)* — upload the month's
   bank statement, tag lines into categories, produce the accurate money-in/out
   statement + real closing balance. A **thin handshake** to the daily system:
   one-click re-zero of `cashOnHand` to the bank's closing balance, plus a single
   "MFlow net vs bank net — approximately matches?" sanity line. **No line-by-line
   reconciliation** — the two systems run in parallel on different rhythms and are
   only expected to match *approximately* (posting delays make exact matching a
   trap).
3. **Client-wise Profitability** *(future spec)* — join dispatch revenue per
   client against attributed cost (packing traced via BOM; raw material by
   standard cost × dispatched qty ÷ yield; shared overhead allocated by relative
   revenue). SP1 captures two forward-compatible hooks so SP3 needs no backfill.

### Design philosophy (agreed)

- **Operational layer, not a general ledger.** No double-entry, no
  chart-of-accounts, no journals, no trial balance. The CA keeps the statutory
  books; MFlow gives the daily operational money picture that feeds them.
- **Parallel systems, thin handshake.** The bank statement (SP2) is the accurate
  monthly truth; MFlow is the approximate live truth. They shake hands once a
  month on the one number MFlow can't otherwise know (closing balance) and one
  sanity comparison — nothing more.
- **Reuse existing machinery.** An expense that is *owed later* posts an
  `AccountEntry` payable exactly the way a reimbursement or repair does, so it
  flows into Payables, Cash Flow, and due reminders for free.

## Sub-project 1 scope

**In:**
- A generic `Expense` record: category, amount (incl. tax), date, optional payee,
  optional receipt photos, optional payment method, optional client tag.
- Three-state lifecycle (`expected` → `paid`/`due`; `due` → `paid`) that reuses
  the `AccountEntry` payable path for owed bills.
- `RecurringExpense` templates that pre-populate one **editable** `expected`
  draft per month, seeding the cash-flow projection without auto-posting.
- A **shared, tagged expense-category chart** replacing the reimbursement-only
  category list.
- A new money-capable **`accountant` role** and consolidation of ₹-gating into a
  single `hasMoneyAccess` helper. Seed `accounting@millstory.in` with that role.
- An `/expenses` page (money roles) + category/template config in System Admin
  (plant-manager only).
- Two forward-compatible hooks for SP3 (data capture only, no report logic):
  optional `clientGstin`/`clientName` on an expense, and a `costType` flag per
  category.

**Out (deferred):**
- Bank statement import (SP2) and client profitability *reports* (SP3).
- GST input-credit / GSTIN / taxable-value breakdown on expenses. An expense is a
  single incl.-tax amount; the CA claims input credit from real invoices. Not
  MFlow's job.
- Any general ledger / double-entry / chart-of-accounts.
- Auto-posting of recurring expenses. A human always confirms the editable draft;
  nothing posts to actuals on its own.
- A recurring *scheduler* with skip/pause-per-month semantics beyond an
  `active` toggle — templates just emit an editable monthly draft.

## Data model

### New model: `Expense` (`backend/src/models/Expense.ts`)

| Field | Type | Notes |
|---|---|---|
| `orgId` | String, indexed | Always from `res.locals.orgId`, never body |
| `categoryKey` | String | FK into `settings.expenseCategories[].key` |
| `categoryLabel` | String | **Snapshot** at write time (survives a later rename) |
| `amount` | Number | ₹ incl. tax |
| `expenseDate` | Date | The date the expense is *for* / was paid |
| `payee` | String, optional | Free-text vendor/payee name (no GSTIN) |
| `note` | String, optional | |
| `receipts` | [String], optional | Firebase Storage URLs; reuse `MAX_PHOTOS=5` multi-photo pattern |
| `paymentMethod` | enum `['cash','bank','upi','']`, optional | No enforcement; helps SP2 sanity check |
| `clientGstin` | String, optional | **SP3 hook** — direct client-tagged expense (e.g. freight) |
| `clientName` | String, optional | **SP3 hook** — snapshot alongside `clientGstin` |
| `status` | enum `['expected','due','paid']` | See lifecycle below |
| `dueDate` | Date, when `due` | Drives the payable + projection |
| `paidDate` | Date, when `paid` | Cash-basis date for money-out actuals |
| `source` | enum `['manual','recurring']` | Provenance |
| `recurringId` | ObjectId, optional | Links back to the `RecurringExpense` template |
| `createdBy` / `createdByName` | String | From `res.locals.uid` |
| `isTest` | Boolean | Mirrors reimbursement: `= org.settings.mode === 'pilot'`. See test-data note. |
| timestamps | | `createdAt`/`updatedAt` |

**Status lifecycle (the spine):**

- `expected` — a recurring-generated **editable draft**. Seeds the cash-flow
  *projection*, not the actuals. No `AccountEntry`. → on **Record**, the user
  confirms/edits the amount and it becomes `paid` (cash already out) or `due`
  (bill owed).
- `due` — a bill owed. On entering this state, **post an `AccountEntry` payable**
  (`source.kind: 'expense'`, `party.name = payee`, `amount`, `dueDate`, terms =
  org default payable). Appears in Payables + projection like a reimbursement. →
  on **Mark paid**, becomes `paid`, stamps `paidDate`, and **settles** the
  matching `AccountEntry`.
- `paid` — cash is out. Terminal. Counts toward money-out actuals by `paidDate`.

Manual one-off expenses skip `expected` entirely: the user picks `paid`
(default) or `due` directly on the form.

**Delete/void:** deleting a `due`/`paid` expense that has an `AccountEntry`
cancels the entry via `cancelEntryForSource` (kept for history). Beta stance
allows hard deletes, but always scope by `orgId` and never touch a settled
payable without an explicit unsettle first.

### New model: `RecurringExpense` (`backend/src/models/RecurringExpense.ts`)

| Field | Type | Notes |
|---|---|---|
| `orgId` | String, indexed | |
| `label` | String | e.g. "Office rent", "Milling staff salaries" |
| `categoryKey` | String | FK into the category chart |
| `defaultAmount` | Number | Starting number for each month's draft (editable) |
| `dayOfMonth` | Number 1–28 | Expected date within the month |
| `defaultStatus` | enum `['paid','due']` | What the draft becomes on confirm by default |
| `active` | Boolean | Inactive templates stop emitting drafts |
| `createdBy` | String | |
| timestamps | | |

**Draft generation.** For each active template, MFlow ensures one `expected`
`Expense` exists per `(orgId, recurringId, month)`. Generation is **lazy +
idempotent**: computed on read of the Expenses page / cash-flow build for the
current month (and the next month within the projection horizon), keyed on
`(recurringId, YYYY-MM)` so it never double-creates. No cron required for SP1.
(A monthly cron can be added later if we want drafts to exist before anyone opens
the page, but the projection reads them lazily regardless.)

### Category chart change: `settings.expenseCategories[]`

Today each item is `{ key, label, active }` and feeds only the reimbursement
picker. Extend to:

```
{ key, label, active,
  usableFor: string[],        // ['expense'] | ['reimbursement'] | both
  costType: 'direct' | 'overhead' | 'excluded' }   // SP3 hook
```

- `usableFor` — reimbursement picker filters to items including `'reimbursement'`;
  the expense form filters to items including `'expense'`; SP2/SP3 see the whole
  chart. Keeps "Rent"/"Salaries" out of an employee claim and "Food" out of opex.
- `costType` — **SP3 hook, stored as config only in SP1.** `direct` =
  client-attributable (packing, freight), `overhead` = allocate by revenue (rent,
  salary, utilities), `excluded` = keep out of margin (e.g. capital purchases).
  SP1 writes/reads it in config; no report consumes it yet.

**Migration** (one-off, scoped by `orgId`): tag the five existing reimbursement
categories with `usableFor: ['reimbursement']` (fuel/travel/misc also
`'expense'`), default `costType` sensibly (fuel/travel → `direct` is wrong for
opex; default all existing to `overhead` and let the plant manager re-tag). Seed
a starter set of opex categories: Rent (`overhead`), Salaries (`overhead`),
Utilities (`overhead`), Freight (`direct`), Bank charges (`overhead`),
Repairs & maintenance (`overhead`), GST/Taxes (`excluded`), Misc (`overhead`) —
all `usableFor: ['expense']`.

### `AccountEntry` change

Add `'expense'` to the `source.kind` enum
(`['challan','material_po','repair','reimbursement','expense']`). New service
functions in `backend/src/services/accountEntries.ts`, mirroring the
reimbursement pair:

- `upsertPayableForExpense(expense)` — status `open`, `party.name = payee`,
  due = `dueDate`, terms = org default payable. Idempotent on
  `(orgId, 'expense', expense._id)`.
- Reuse existing `settleEntry` / `unsettleEntry` / `cancelEntryForSource`.

### `Organization.settings` — new field

Add `mode` to the schema explicitly (`enum ['pilot','live']`, default `'live'`)
— it is currently a loose/undocumented field read in `reimbursements.ts`.
Formalizing it here makes the `isTest` derivation legible for the new `Expense`
model. (Small cleanup that removes a footgun; scoped to adding the field +
default, no behavior change for existing orgs where it's unset → treated as
`live`.)

## Integration (what makes it "run the business daily")

- **Cash-flow projection** (`services/cashflow.ts`) gains two outflow sources:
  1. `due` expenses — free, they're already `AccountEntry` payables the builder
     reads.
  2. `expected` recurring drafts — a **new synthetic projected-out** bucketed by
     expected date (dayOfMonth in the current/next month within the horizon).
     These are *not* `AccountEntry` rows; the builder takes them as an extra input
     list. Settled/recorded drafts drop out.
  Result: the daily projection finally knows rent/salary/bills are coming.
- **Payables list** (`GET /accounts/payables`) automatically includes
  expense-sourced payables — no new plumbing, they're `AccountEntry` rows. Add a
  small drill-back label using `source.ref` (payee/category).
- **Money-out actuals** — a new "This month" summary on the Expenses page:
  `paid` expenses grouped by category + total, filterable by month. This is the
  seed SP2 (statement) and SP3 (profitability) consume; SP1 only needs the
  monthly summary view.

## Access control

- **New `accountant` role.** Add to the roles enum in
  `frontend/src/auth/roles.ts`, `AuthContext.tsx`, the backend role types, and
  the custom-claims flow. It is money-capable but operationally limited.
- **`hasMoneyAccess(res)` helper** (`backend/src/middleware/auth.ts`) =
  `hasRole(res,'plant_manager') || hasRole(res,'accountant')`. Flip the
  hardcoded `plant_manager` money gates in `routes/accounts.ts` (cashflow /
  receivables / payables / settle / opening-balance / sweep) to this helper, and
  use it for all new expense read/record/settle routes. This is the
  ₹-gating consolidation already on the roadmap — scope it to the money surface
  touched by this feature (accounts + expenses); do not sweep unrelated views in
  SP1.
- **Accountant CAN:** view + record + edit + delete expenses; view cash flow /
  AR / AP and **settle** them (mark received/paid); see ₹ everywhere the plant
  manager can on the money surface touched here.
- **Accountant CANNOT:** approve reimbursements/spend (stays `plant_manager`);
  edit the category chart or recurring templates (config stays `plant_manager`);
  run production/tasks or manage users.
- **Config gating:** category-chart and recurring-template write endpoints are
  `plant_manager`-only; the expense form reads the chart (both money roles).
- **Seed** `accounting@millstory.in` via a new script
  (`backend/src/seed-accountant.ts`) — Firebase user + custom claims
  (`roles` including `accountant`) + Mongo membership, mirroring
  `seed-users.ts`. Password printed at seed time.

## API surface (routes)

New `backend/src/routes/expenses.ts` (mounted `/api/expenses`), all gated by
`hasMoneyAccess` except config which is `plant_manager`:

- `GET /expenses?month=YYYY-MM` — list expenses for a month + per-category totals
  + the month's `expected` recurring drafts (lazily ensured).
- `POST /expenses` — create (`paid` or `due`). Allowlisted fields only; `orgId`
  and `createdBy` from token. If `due`, post the payable.
- `PATCH /expenses/:id` — edit an expense (amount/category/date/payee/etc.). If
  it toggles `due`↔`paid`, post/settle the payable accordingly.
- `POST /expenses/:id/record` — confirm an `expected` draft → `paid`/`due` with
  the (possibly edited) amount.
- `POST /expenses/:id/mark-paid` — `due` → `paid`, settle the payable.
- `DELETE /expenses/:id` — void; cancels any `AccountEntry`.
- `GET /expenses/categories` — the expense-scoped category chart (for the form).

Config (in `routes/admin.ts`, `plant_manager`-only, alongside existing settings):

- Category-chart CRUD (add/edit/deactivate categories with `usableFor` +
  `costType`).
- `RecurringExpense` CRUD.

**Security rules honored:** `orgId` from `res.locals.orgId`; `createdBy` from
`res.locals.uid`; explicit field allowlists on `create`/`update` (no `...req.body`
spread); opaque error codes to client (`expense_create_failed`, etc.); role
checks on every route.

## UI surfaces

- **`/expenses` page** (`frontend/src/accounts/ExpensesPage.tsx`), money roles:
  - Add-expense form: category (expense-scoped), amount, date, payee, payment
    method, optional client tag, receipt photos, and a paid/due toggle (due
    reveals a due-date field).
  - "Expected this month" section: recurring drafts as **editable rows**
    (amount pre-filled, editable) with a **Record** action. Past-date unconfirmed
    drafts show an "unconfirmed" nudge; they never auto-post.
  - "This month" list: `paid`/`due` expenses with per-category totals and a
    month/category filter.
- **System Admin** (plant-manager only): manage the category chart (label,
  active, `usableFor`, `costType`) and recurring templates.
- **Nav:** an "Expenses" link for money roles under the finance area; the
  existing Cash Flow page's gate widens to `hasMoneyAccess` and its projection now
  reflects `due` + `expected` expenses.

## Test-data note (`isTest`)

`Expense` and `RecurringExpense` are **not** job-linked, so they fall outside the
`services/testData.ts` purge scope (which only touches test *jobs* + operational
children). Following the reimbursement precedent, `Expense.isTest` derives from
`org.settings.mode === 'pilot'`. Throwaway test expenses created in a live-mode
org are real and must be cleaned up by hand. Document this in the model comment.

## Testing

Route-contract (L2) tests per the repo strategy (`backend/src/test-*.ts`,
supertest + firebase-auth mock + factories):

- Expense create as `paid` — persists, no `AccountEntry`.
- Expense create as `due` — posts an `open` payable; appears in
  `GET /accounts/payables`.
- Mark-paid a `due` expense — settles the payable, stamps `paidDate`.
- Recurring template → lazy `expected` draft; Record → `paid`/`due`; idempotent
  per month (no duplicate drafts).
- Category `usableFor` filtering — expense form excludes reimbursement-only
  categories and vice-versa.
- Gating: `accountant` can record + settle (200); `supervisor`/`miller` get 403;
  category/template config returns 403 for `accountant`, 200 for `plant_manager`.
- Cash-flow projection includes `due` + `expected` expenses as outflows;
  excludes `paid` and Recorded drafts.
- Delete cancels the `AccountEntry`.

Plus `npx tsc --noEmit` (backend) and `npm run build` (frontend, `tsc -b && vite
build`) before commit.

## Forward compatibility with SP2 / SP3

- **SP2 (bank statement):** reuses the same category chart for line tagging; the
  `paid` money-out actuals give the MFlow-side monthly net for the sanity
  comparison; `paymentMethod` helps that comparison.
- **SP3 (profitability):** `Expense.clientGstin` traces direct client expenses
  exactly; `category.costType` drives trace (`direct`) vs allocate-by-revenue
  (`overhead`) vs exclude. No migration or backfill needed later because both are
  captured from day one.

## Open questions / assumptions

- Assumed org default payable terms apply to `due` expenses (same as
  reimbursement). If a specific expense should have its own due date only (no
  "terms"), the form's due-date field already covers it — `termsDays` is
  cosmetic for expenses.
- Recurring generation is lazy-on-read for SP1. If Tahsin later wants drafts to
  exist before the page is opened (so the daily digest sees them), add a monthly
  cron — out of scope here.
