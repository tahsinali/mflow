# Operating Expense Capture — Design

**Date:** 2026-07-22
**Status:** Approved (brainstorm complete), awaiting implementation plan
**Sub-project:** 1 of 3 in the Accounting initiative

## Context: the Accounting initiative

MFlow already has a thin, operational AR/AP layer — an `AccountEntry` ledger
(dispatch→receivable, PO/repair/reimbursement→payable, **and a freshly-added
already-paid expense cash-out**), a Cash Flow projection page (manual opening
balance, which now also **decrements a "current cash on hand" figure** as
expenses are logged), due-reminder emails, and a daily cash digest. It is
explicitly **not a book of record** and we are keeping it that way.

Tahsin wants to "run the business on a daily basis with real numbers" and
"create accurate monthly statements using bank statements." After brainstorming,
the work decomposes into three independent sub-projects, each shipping on its own:

1. **Operating Expense Capture** *(this spec)* — capture *all* operational
   money-out (rent, salaries, utilities, freight, bank charges, GST payments,
   field petty cash, misc), whether already-paid or owed-later. Establishes the
   single money-out spine + shared expense-category chart the other two reuse.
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
- **One money-out spine.** Every expense — field petty cash or back-office
  overhead, paid or owed — lands in one collection and one AR/AP ledger, so SP2
  and SP3 read a single source.

## IMPORTANT — build on the existing `PrepaidExpense` feature, don't duplicate it

A **`PrepaidExpense` feature already exists on `main`** (commits `6e00351`,
`11b03e2`, `abe296c`), **built in a prior Claude session, merged to `main`, NOT
yet deployed to prod** (prod tip is `c09cc3d`/00190). No third party is involved
— it is our own work, free to refactor and rename.

What it already does — this is the "already-paid" branch of this sub-project:
- `models/PrepaidExpense.ts` — one evolving record per expense: multi-line
  (`categoryKey/Label`, `description`, `amount`, `expenseDate`, receipts +
  `noReceipt` escape hatch), `payee`, `purpose`, `paidVia`
  (cash/bank/upi/card/other), `history[]` audit, server-recomputed `total`.
- `routes/prepaid-expenses.ts` — supervisors + managers **log**; plant_manager
  **verifies** (send-back / reject / withdraw). Status
  `draft→logged→verified` (+ `needs_info`, `rejected`, `withdrawn`). On submit it
  posts an already-**settled** cash-out to `AccountEntry`
  (`source.kind: 'prepaid_expense'`) via
  `upsertSettledCashOutForPrepaidExpense`; reject/withdraw cancels it.
- `services/cashflow.ts` — settled `prepaid_expense` entries dated after the
  balance anchor **decrement `currentBalance`** (`openingBalance −
  prepaidSpentSinceAnchor`). A real self-correcting-balance mechanism.
- `services/prepaidExpenseNotify.ts` — emails `accountingEmail` + plant_manager
  on log/verify/send-back/reject.
- Nav: **My Work → "Prepaid Expenses"** (`/prepaid-expenses`), roles
  plant_manager / ops_manager / quality_manager / inventory_manager / supervisor.
- `test-prepaid-expenses.ts`, `test-cashflow.ts` cover it.

**This sub-project generalizes that feature into one "Expenses" feature** rather
than adding a parallel model. The naming "prepaid expense" is a misnomer (a
prepaid expense is really a balance-sheet asset); it becomes plain **Expenses**.

## Sub-project 1 scope

**In — extend the existing feature to add:**
1. **Owed-later (payable) expenses.** Today every expense is already-paid
   (settled). Add a `paymentTiming: 'paid' | 'due'`. A `due` expense posts an
   **open** `AccountEntry` payable (with a due date) — so it shows in Payables +
   the forward cash-flow projection — and a **Mark paid** action later settles it
   (and decrements current balance like a paid one). Only money roles
   (plant_manager / accountant) may create `due` expenses; field loggers are
   always `paid`.
2. **Recurring templates → editable "expected" monthly drafts** that seed the
   projection without auto-posting. New `RecurringExpense` model.
3. **Verification branches by entry role.** Field cash logged by non-money roles
   keeps `logged → verify` (accountability). Expenses entered by a **money role
   (plant_manager / accountant) are trusted at entry → straight to `verified`**,
   no verify queue. Back-office rent/salary shouldn't need someone to double-check
   the books person.
4. **A money-capable `accountant` role** + a single `hasMoneyAccess` gate helper.
   Seed `accounting@millstory.in` with it.
5. **A shared, tagged expense-category chart** (`usableFor`) replacing the
   reimbursement-only list, written into `settings` for the first time.
6. **Money-out actuals** view: per-category monthly totals on the Expenses page —
   the seed SP2/SP3 consume.
7. **Rename** `PrepaidExpense`→`Expense` end-to-end (model, route, page, nav,
   `source.kind`), fixing the misnomer.
8. Two forward-compatible SP3 hooks (data capture only): optional
   `clientGstin`/`clientName` on an expense, and a `costType` flag per category.

**Out (deferred):**
- Bank statement import (SP2) and client profitability *reports* (SP3).
- GST input-credit / GSTIN / taxable-value breakdown. An expense is a single
  incl.-tax amount; the CA claims input credit from real invoices.
- Any general ledger / double-entry / chart-of-accounts.
- Auto-posting of recurring expenses — a human always confirms the editable draft.
- A recurring scheduler beyond an `active` toggle emitting an editable monthly
  draft.

## Data model

### Rename `PrepaidExpense` → `Expense`, then extend

Model file `models/Expense.ts` (mongoose model `Expense`, collection `expenses`).
Since the feature is undeployed, there is **no prod data to migrate**; local/demo
`prepaidexpenses` collections can be dropped/reseeded. Keep all existing fields;
add:

| New field | Type | Notes |
|---|---|---|
| `paymentTiming` | enum `['paid','due']`, default `'paid'` | `due` → posts an open payable |
| `dueDate` | Date, when `due` | Drives the payable + projection bucket |
| `paidDate` | Date | Stamped when a `due` expense is marked paid |
| `source` | enum `['manual','recurring']`, default `'manual'` | Provenance |
| `recurringId` | ObjectId, optional | Links back to the `RecurringExpense` template |
| `clientGstin` | String, optional | **SP3 hook** — direct client-tagged expense (e.g. freight) |
| `clientName` | String, optional | **SP3 hook** — snapshot alongside `clientGstin` |

Existing fields kept as-is: `orgId`, `loggedBy/Name`, `payee`, `purpose`,
`paidVia`, `status`, `lines[]`, `total`, `history[]`, `sendBackReason`,
`rejectReason`, `decided*`, `isTest` (already `= settings.mode === 'pilot'`),
`createdBy`, timestamps.

**Status model (extended):**
- `draft` — being entered, **or** a recurring-generated **editable "expected"
  draft** (`source: 'recurring'`). Seeds the projection when recurring; not
  posted to the ledger. → on submit/record, advances.
- `logged` — field cash submitted by a **non-money** role, awaiting PM verify
  (existing). Ledger entry posted on submit (existing behaviour).
- `verified` — confirmed. **Money-role entries land here directly on submit**
  (new: trusted at entry, skip the verify queue).
- `needs_info`, `rejected`, `withdrawn` — existing.

`paymentTiming` is orthogonal to `status`: a `verified` + `due` expense with no
`paidDate` is "owed, unpaid" (open payable); **Mark paid** stamps `paidDate` and
settles the ledger entry. A `paid` expense posts the settled cash-out exactly as
today.

### New model: `RecurringExpense` (`models/RecurringExpense.ts`)

| Field | Type | Notes |
|---|---|---|
| `orgId` | String, indexed | |
| `label` | String | e.g. "Office rent", "Milling staff salaries" |
| `categoryKey` | String | FK into the category chart |
| `defaultAmount` | Number | Starting number for each month's draft (editable) |
| `dayOfMonth` | Number 1–28 | Expected date within the month |
| `defaultTiming` | enum `['paid','due']` | What the draft becomes on Record by default |
| `active` | Boolean | Inactive templates stop emitting drafts |
| `createdBy` | String | |
| timestamps | | |

**Draft generation** — for each active template, ensure one `draft` `Expense`
(`source: 'recurring'`, `recurringId`, prefilled `defaultAmount`,
single line in the template's category) exists per `(orgId, recurringId,
YYYY-MM)`. **Lazy + idempotent**: computed on read of the Expenses page and the
cash-flow build for the current month (and next month within the projection
horizon), keyed on `(recurringId, YYYY-MM)` so it never double-creates. No cron
for SP1.

### Category chart change: `settings.expenseCategories[]`

Today each item is `{ key, label, active }` and is **empty in every org's DB** —
both the reimbursement and prepaid-expense pickers fall back to a hardcoded
`DEFAULT_EXPENSE_CATEGORIES` (Travel/Fuel/Supplies/Food/Misc). SP1 writes the
real chart for the first time and extends the shape to:

```
{ key, label, active,
  usableFor: string[],        // ['expense'] | ['reimbursement'] | both
  costType: 'direct' | 'overhead' | 'excluded' }   // SP3 hook
```

- `usableFor` — reimbursement picker filters to items including `'reimbursement'`;
  the expense form filters to `'expense'`; SP2/SP3 see the whole chart. Keeps
  "Rent"/"Salaries" out of an employee claim and "Food" out of opex.
- `costType` — **SP3 hook, stored as config only in SP1.** `direct` =
  client-attributable, `overhead` = allocate by revenue, `excluded` = keep out of
  margin. No report consumes it yet.

**Seed migration** (one-off, scoped by `orgId`, writes the chart since it's
empty): reimbursement categories Travel/Supplies/Food → `usableFor:
['reimbursement']`; Fuel/Travel/Misc also `'expense'`. Opex starter set
`usableFor: ['expense']`: Rent (`overhead`), Salaries (`overhead`), Utilities
(`overhead`), Freight (`direct`), Bank charges (`overhead`), Repairs &
maintenance (`overhead`), GST/Taxes (`excluded`), Misc (`overhead`). Plant
manager re-tags afterwards in System Admin.

### `AccountEntry` + services changes

- Rename `source.kind` value `'prepaid_expense'` → `'expense'` in the enum,
  `accountEntries.ts`, and `cashflow.ts`'s special-case (settled `expense`
  entries after the anchor decrement `currentBalance`).
- Add a **payable path** alongside the existing settled-cash-out path:
  - `upsertSettledCashOutForExpense` (renamed from `…ForPrepaidExpense`) — `paid`
    expenses (settled, ignored by forward projection, decrements current
    balance).
  - `upsertPayableForExpense` — `due` expenses: an **open** payable,
    `party.name = payee`, `dueDate`, terms = org default payable. Appears in
    Payables + projection.
  - Reuse `settleEntry` (Mark paid) / `cancelEntryForSource(…, 'expense', …)`.

### `Organization.settings` — new field

Add `mode` to the schema explicitly (`enum ['pilot','live']`, default `'live'`)
— currently a loose/undocumented field read by reimbursements + prepaid
expenses. Formalizing it makes the `isTest` derivation legible. No behaviour
change where unset (treated as `live`).

## Integration (what makes it "run the business daily")

- **Cash-flow projection** (`services/cashflow.ts`) gains two outflow sources:
  1. `due` expenses — free, they're open `AccountEntry` payables the builder
     already reads.
  2. `expected` recurring drafts — a **new synthetic projected-out** bucketed by
     expected date (`dayOfMonth`, current/next month within horizon). Not ledger
     rows; the builder takes them as an extra input. Recorded/paid drafts drop
     out.
  `paid` expenses keep decrementing `currentBalance` (existing).
- **Payables list** (`GET /accounts/payables`) automatically includes `due`
  expense payables (they're `AccountEntry` rows). Drill-back via `source.ref`.
- **Money-out actuals** — the Expenses page gains a "This month" summary: `paid`
  (and settled `due`) expenses grouped by category + total, month filter. Seed
  for SP2 (statement) and SP3 (profitability).

## Access control

- **New `accountant` role** — add to `frontend/src/auth/roles.ts`,
  `AuthContext.tsx`, backend role types, and the custom-claims flow. Money-capable
  but operationally limited.
- **`hasMoneyAccess(res)` helper** (`middleware/auth.ts`) =
  `hasRole(res,'plant_manager') || hasRole(res,'accountant')`. Flip the hardcoded
  `plant_manager` money gates in `routes/accounts.ts` (cashflow / receivables /
  payables / settle / opening-balance / sweep) to it, and use it for the new
  money-role expense capabilities. **Scoped to the money surface this feature
  touches (accounts + expenses); not a repo-wide sweep.**
- **Expense roles:**
  - **Logging (already-paid field cash):** existing `LOGGER_ROLES`
    (plant_manager, ops_manager, quality_manager, inventory_manager, supervisor)
    **+ accountant**.
  - **Money-role entry** (plant_manager / accountant): may create `due` expenses,
    are trusted at entry (auto-`verified`), and may **Mark paid** / settle.
  - **Verify queue** (non-money loggers' entries): plant_manager **and
    accountant** may verify / send back / reject.
  - **Accountant CANNOT** approve reimbursements/spend (stays `plant_manager`),
    edit the category chart or recurring templates (config stays `plant_manager`),
    or run production/manage users.
- **Config gating:** category-chart and recurring-template write endpoints are
  `plant_manager`-only; the expense form reads the chart (money roles + loggers).
- **Seed** `accounting@millstory.in` via `backend/src/seed-accountant.ts`
  (Firebase user + claims incl. `accountant` + Mongo membership, mirroring
  `seed-users.ts`). Password printed at seed time.

## API surface

Rename `routes/prepaid-expenses.ts` → `routes/expenses.ts`, mount `/api/expenses`.
Keep existing endpoints (`/mine`, `/`, `/:id`, POST, PATCH, `/:id/submit`,
`/:id/verify`, `/:id/send-back`, `/:id/reject`, `/:id/withdraw`, `/categories`),
renaming source references. Add:

- `POST /expenses/:id/mark-paid` — `due` + `verified`, unpaid → stamp `paidDate`,
  settle the payable, decrement current balance.
- `POST /expenses/:id/record` — confirm a recurring `draft` → submit with the
  (possibly edited) amount + chosen timing.
- `GET /expenses?month=YYYY-MM` — money-role monthly view + per-category totals +
  lazily-ensured recurring drafts.
- On POST/submit: branch verification by role (money role → `verified`;
  else `logged`); allow `paymentTiming: 'due'` only for money roles.

Config (in `routes/admin.ts`, `plant_manager`-only): category-chart CRUD (with
`usableFor` + `costType`) and `RecurringExpense` CRUD.

**Security rules honored:** `orgId` from `res.locals.orgId`; `createdBy`/`loggedBy`
from `res.locals.uid`; explicit field allowlists (no `...req.body` spread);
`total` recomputed server-side; opaque client error codes; atomic
status-conditioned `findOneAndUpdate` on transitions; role checks on every route.

## UI surfaces

- **Rename** nav **"Prepaid Expenses" → "Expenses"**, path `/prepaid-expenses`
  → `/expenses`, page `PrepaidExpensesPage.tsx` → `ExpensesPage.tsx`, heading
  "Expenses". Widen nav roles to include `accountant`.
- **Expense form** gains: a **paid / owed-later toggle** (money roles only; `due`
  reveals a due-date field), an optional **client tag**, and (unchanged)
  category/amount/date/payee/paid-via/receipts.
- **"Expected this month"** section: recurring drafts as **editable rows** (amount
  pre-filled, editable) with a **Record** action; past-date unconfirmed drafts
  show an "unconfirmed" nudge; never auto-post.
- **"This month"** list + per-category totals + month/category filter (money
  roles). Field loggers keep their own-entries + (for PM/accountant) the verify
  queue.
- **System Admin** (plant-manager only): manage the category chart (label,
  active, `usableFor`, `costType`) and recurring templates.
- Existing **Cash Flow** page gate widens to `hasMoneyAccess`; its projection now
  reflects `due` + `expected` expenses.

## Test-data note (`isTest`)

`Expense` and `RecurringExpense` are **not** job-linked, so they fall outside the
`services/testData.ts` purge scope (test *jobs* + operational children only).
`Expense.isTest` derives from `settings.mode === 'pilot'` (existing behaviour).
Throwaway test expenses in a live-mode org are real and need hand-cleanup.

## Testing

Extend `test-prepaid-expenses.ts` (→ `test-expenses.ts`) + `test-cashflow.ts`;
route-contract (L2) per repo strategy:

- Existing prepaid flows still green after rename (log → verify → settled cash-out
  → current-balance decrement).
- `due` expense (money role) → posts an **open** payable; appears in
  `GET /accounts/payables` + projection; **Mark paid** settles it + stamps
  `paidDate`.
- Field loggers cannot create `due` (forced `paid`).
- Money-role submit → `verified` directly (skips verify queue); non-money
  submit → `logged` (verify queue).
- Recurring template → lazy `draft` per month (idempotent); Record → posts
  correctly.
- Category `usableFor` filtering (expense form vs reimbursement form).
- Gating: `accountant` can log / record / verify / mark-paid / settle (200);
  `miller`/`siever` 403; category & template config 403 for `accountant`, 200 for
  `plant_manager`.
- Cash-flow projection includes `due` + `expected`; excludes recorded/paid.

Plus `npx tsc --noEmit` (backend) and `npm run build` (frontend).

## Forward compatibility with SP2 / SP3

- **SP2 (bank statement):** reuses the category chart for line tagging; `paid` +
  settled `due` money-out actuals give MFlow's monthly net for the sanity
  comparison; `paidVia` helps that comparison.
- **SP3 (profitability):** `Expense.clientGstin` traces direct client expenses
  exactly; `category.costType` drives trace (`direct`) vs allocate-by-revenue
  (`overhead`) vs exclude. Captured from day one → no migration/backfill later.

## Open questions / assumptions

- `due` expenses use the org default payable terms for reminders; the form's
  explicit due-date field is the source of truth for the payable's `dueDate`.
- Recurring generation is lazy-on-read for SP1; a monthly cron can be added later
  if drafts must exist before the page is opened (so the digest sees them).
- The `PrepaidExpense` feature stays **undeployed** until SP1 ships the unified
  "Expenses" feature — one clean rollout, correctly named, verified in-browser.
