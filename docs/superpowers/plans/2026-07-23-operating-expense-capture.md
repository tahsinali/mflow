# Operating Expense Capture (unified Expenses) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Generalize the undeployed `PrepaidExpense` feature into one unified **Expenses** feature that captures all operational money-out (paid or owed-later, one-off or recurring), gated to a new money-capable `accountant` role, feeding a single money-out spine for cash flow, the monthly statement (SP2), and profitability (SP3).

**Architecture:** Extend, don't duplicate. Rename `PrepaidExpense`→`Expense` end-to-end, then layer on: owed-later payables (open `AccountEntry` + mark-paid), recurring templates that emit editable "expected" monthly drafts seeding the cash-flow projection, a shared tagged category chart, and an `accountant` role behind a single `hasMoneyAccess` gate. All persistence in MongoDB via Mongoose; AR/AP reuses the existing `AccountEntry` ledger.

**Tech Stack:** Express 5 + TypeScript + Mongoose (backend), React 19 + Vite + Tailwind v4 (frontend), Firebase Auth custom claims, supertest + firebase-auth mock (route-contract tests).

## Global Constraints

- `orgId` always from `res.locals.orgId`; `createdBy`/`loggedBy` from `res.locals.uid` — never from `req.body`.
- Explicit field allowlists on every `create`/`update` — no `...req.body` spreads.
- `total` recomputed server-side from lines — never trusted from the body.
- Task state transitions use atomic status-conditioned `findOneAndUpdate`.
- Opaque error codes to the client (`expense_*_failed`); details logged server-side only.
- Backend gate: `npx tsc --noEmit`. Frontend gate: `npm run build` (`tsc -b && vite build`), NOT `tsc --noEmit`.
- Firebase Admin v14 modular imports only.
- Money (₹) visible only to `hasMoneyAccess` (plant_manager OR accountant) + a logger's own entries.
- Feature stays **undeployed** at plan completion — Tahsin deploys after browser verification.
- Beta: destructive migrations OK, but always scope by `orgId`.

---

## Task 1: Add `accountant` role + `hasMoneyAccess` gate

**Files:**
- Modify: `backend/src/services/roles.ts` (ROLE_PRIORITY)
- Modify: `frontend/src/auth/roles.ts` (ROLE_PRIORITY)
- Modify: `backend/src/middleware/auth.ts` (add `hasMoneyAccess`)
- Modify: `backend/src/routes/accounts.ts` (swap `pm` → `hasMoneyAccess`)
- Test: `backend/src/test-accounts.ts` (or the existing accounts test file — verify name first)

**Interfaces:**
- Produces: `hasMoneyAccess(res: Response): boolean` in `middleware/auth.ts`.

- [ ] **Step 1:** Add `'accountant'` to `ROLE_PRIORITY` in `backend/src/services/roles.ts` (place after `'ops_manager'`, before `'analyst'`) and in `frontend/src/auth/roles.ts` identically. Also add to any frontend role union type (`AuthContext.tsx` `Role`/`roles` typing, `frontend/src/auth/roles.ts` labels if present).
- [ ] **Step 2:** In `backend/src/middleware/auth.ts`, add after `hasRole`:
  ```ts
  // Money surface: plant_manager or the dedicated books role. Use for every ₹ view/route.
  export const hasMoneyAccess = (res: Response): boolean =>
    hasRole(res, 'plant_manager') || hasRole(res, 'accountant')
  ```
- [ ] **Step 3:** In `backend/src/routes/accounts.ts`, replace the local `const pm = (res) => hasRole(res, 'plant_manager')` money gate with `hasMoneyAccess` (import it). Every cashflow/receivables/payables/settle/opening-balance handler now admits accountant. Keep the sweep cron-secret path unchanged.
- [ ] **Step 4:** Write/extend a route-contract test: an accountant token gets 200 on `GET /accounts/cashflow`; a `supervisor` token gets 403. Use the existing firebase-auth mock + factory pattern (grep an existing `test-*.ts` for the token helper).
- [ ] **Step 5:** Run `cd backend && npx ts-node src/test-<accounts>.ts` (find exact name) → PASS; `npx tsc --noEmit` → clean.
- [ ] **Step 6:** Commit: `feat(accounts): add accountant role + hasMoneyAccess gate`.

---

## Task 2: Rename `PrepaidExpense` → `Expense` (mechanical, no behavior change)

**Files:**
- Rename: `backend/src/models/PrepaidExpense.ts` → `models/Expense.ts` (model `Expense`, collection `expenses`)
- Rename: `backend/src/routes/prepaid-expenses.ts` → `routes/expenses.ts`
- Rename: `backend/src/services/prepaidExpenseNotify.ts` → `services/expenseNotify.ts`
- Rename: `backend/src/test-prepaid-expenses.ts` → `test-expenses.ts`
- Modify: `backend/src/services/accountEntries.ts` (source.kind `'prepaid_expense'`→`'expense'`, rename `upsertSettledCashOutForPrepaidExpense`→`upsertSettledCashOutForExpense`, update `cancelEntryForSource` union)
- Modify: `backend/src/models/AccountEntry.ts` (enum `'prepaid_expense'`→`'expense'`)
- Modify: `backend/src/services/cashflow.ts` (`sourceKind === 'prepaid_expense'` → `'expense'`; rename `prepaidSpentSinceAnchor`→`expenseSpentSinceAnchor` for clarity — update `CashflowResult` + `test-cashflow.ts`)
- Modify: `backend/src/app.ts` (import + mount `/api/expenses`)
- Rename: `frontend/src/accounts/PrepaidExpensesPage.tsx` → `ExpensesPage.tsx`
- Modify: `frontend/src/App.tsx` (import + route `/expenses`)
- Modify: `frontend/src/nav/navItems.ts` (label "Expenses", path `/expenses`)
- Modify: `frontend/src/accounts/api.ts` (endpoint paths)

**Interfaces:**
- Produces: model `Expense`, route base `/api/expenses`, `upsertSettledCashOutForExpense`, `AccountEntry.source.kind: 'expense'`.

- [ ] **Step 1:** `git mv` the four backend files + one frontend file to their new names.
- [ ] **Step 2:** In `models/Expense.ts` change `mongoose.model('PrepaidExpense', …)` → `mongoose.model('Expense', …)` (collection auto-becomes `expenses`). Update the file header comment to drop "prepaid".
- [ ] **Step 3:** Global-replace identifiers: `PrepaidExpense`→`Expense`, `prepaid_expense`→`expense`, `upsertSettledCashOutForPrepaidExpense`→`upsertSettledCashOutForExpense`, `notifyPrepaidExpenseEvent`→`notifyExpenseEvent`, `PrepaidExpenseEvent`→`ExpenseEvent` across all touched files. Update the `cancelEntryForSource` kind union and the `AccountEntry` enum. In `cashflow.ts` rename `prepaidSpentSinceAnchor`→`expenseSpentSinceAnchor` and the `sourceKind` check.
- [ ] **Step 4:** In `routes/expenses.ts` keep every existing endpoint; update the import of `DEFAULT_EXPENSE_CATEGORIES` (still from `./reimbursements` for now — Task 3 moves it). Update `expenseNotify.ts` recipients comment.
- [ ] **Step 5:** Frontend: rename component, fix its imports, update `App.tsx` route to `/expenses`, `navItems.ts` label→"Expenses"/path→`/expenses`, and `accounts/api.ts` endpoint strings `/prepaid-expenses`→`/expenses`.
- [ ] **Step 6:** Add `settings.mode` to `backend/src/models/Organization.ts` schema: `mode: { type: String, enum: ['pilot','live'], default: 'live' }` inside `settings`.
- [ ] **Step 7:** Run `backend` tests (`test-expenses.ts`, `test-cashflow.ts`) → PASS after rename; `npx tsc --noEmit` clean; `cd frontend && npm run build` clean.
- [ ] **Step 8:** Commit: `refactor(expenses): rename PrepaidExpense→Expense end-to-end (no behavior change)`.

---

## Task 3: Shared tagged category chart (`usableFor` + `costType`) + seed migration

**Files:**
- Modify: `backend/src/models/Organization.ts` (`settings.expenseCategories` item shape)
- Create: `backend/src/seed-expense-categories.ts` (one-off, idempotent, per-org)
- Modify: `backend/src/routes/reimbursements.ts` (filter `usableFor` includes `'reimbursement'`; keep `DEFAULT_EXPENSE_CATEGORIES` as the fallback but export the shape)
- Modify: `backend/src/routes/expenses.ts` (`orgCategories`/`/categories` filter `usableFor` includes `'expense'`)
- Modify: `backend/src/routes/admin.ts` (category CRUD accepts `usableFor` + `costType`)
- Modify: `frontend/src/admin/SystemAdminPage.tsx` (category editor: `usableFor` checkboxes + `costType` select)
- Test: `backend/src/test-expenses.ts` + `test-reimbursements.ts`

**Interfaces:**
- Produces: category item `{ key, label, active, usableFor: string[], costType: 'direct'|'overhead'|'excluded' }`.

- [ ] **Step 1:** Update `Organization.ts` `expenseCategories` sub-schema to add `usableFor: { type: [String], default: ['expense'] }` and `costType: { type: String, enum: ['direct','overhead','excluded'], default: 'overhead' }`.
- [ ] **Step 2:** Write failing test in `test-expenses.ts`: seed an org whose `expenseCategories` includes a reimbursement-only category (`usableFor: ['reimbursement']`) and an expense category (`['expense']`); assert `GET /expenses/categories` returns only the expense-scoped one.
- [ ] **Step 3:** Implement the filter in `routes/expenses.ts` `/categories` + `orgCategories`: keep items where `usableFor?.includes('expense')` (treat legacy items with no `usableFor` as expense-usable for safety). Mirror in `reimbursements.ts` for `'reimbursement'`.
- [ ] **Step 4:** Run both category tests → PASS.
- [ ] **Step 5:** Write `seed-expense-categories.ts`: for a given `orgId` (arg), set `settings.expenseCategories` to the full chart from the spec (Travel/Supplies/Food = `['reimbursement']`; Fuel/Travel/Misc also `'expense'`; opex set Rent/Salaries/Utilities/Freight/Bank charges/Repairs & maintenance/GST-Taxes/Misc as `['expense']` with the spec's `costType`). Idempotent: only fill if empty unless `--force`. Scope strictly by `orgId`.
- [ ] **Step 6:** Extend `admin.ts` category write to persist `usableFor` + `costType`; extend `SystemAdminPage.tsx` category rows with `usableFor` checkboxes (expense/reimbursement) and a `costType` dropdown.
- [ ] **Step 7:** `npx tsc --noEmit` clean; `npm run build` clean; run category tests → PASS.
- [ ] **Step 8:** Commit: `feat(expenses): shared tagged category chart (usableFor + costType) + seed`.

---

## Task 4: Owed-later (due) expenses + mark-paid + role-branched verification

**Files:**
- Modify: `backend/src/models/Expense.ts` (add `paymentTiming`, `dueDate`, `paidDate`, `clientGstin`, `clientName`)
- Modify: `backend/src/services/accountEntries.ts` (add `upsertPayableForExpense`)
- Modify: `backend/src/routes/expenses.ts` (allow `due` for money roles; role-branched verify; `mark-paid` route; client tag in allowlist)
- Modify: `frontend/src/accounts/ExpensesPage.tsx` (paid/due toggle + due-date field + client tag + Mark-paid button)
- Test: `backend/src/test-expenses.ts`

**Interfaces:**
- Consumes: `hasMoneyAccess` (Task 1), `settleEntry`/`cancelEntryForSource` (existing).
- Produces: `upsertPayableForExpense(orgId, exp)`; `POST /expenses/:id/mark-paid`.

- [ ] **Step 1:** Add to `Expense` schema: `paymentTiming: { type:String, enum:['paid','due'], default:'paid' }`, `dueDate: Date`, `paidDate: Date`, `clientGstin: String`, `clientName: String`.
- [ ] **Step 2 (test):** money-role logs a `due` expense with a `dueDate` → assert an **open** payable exists (`GET /accounts/payables` includes it, `status:'open'`, correct `dueDate`/amount).
- [ ] **Step 3:** Add `upsertPayableForExpense(orgId, exp)` in `accountEntries.ts` mirroring the settled version but `status:'open'`, `dueDate = exp.dueDate`, `issuedAt = exp.dueDate ?? now`, `termsDays` from org default payable. Idempotent on `(orgId,'expense',exp._id)`.
- [ ] **Step 4:** In `routes/expenses.ts` submit path: if `paymentTiming==='due'` (only allowed when `hasMoneyAccess`; else 403 `due_not_allowed`) post `upsertPayableForExpense`; else post `upsertSettledCashOutForExpense` (existing). Branch status: money-role submit → `verified`; non-money submit → `logged`. Add `clientGstin/clientName` to the metadata allowlist.
- [ ] **Step 5 (test):** `mark-paid` on a `due`+`verified` expense → `paidDate` stamped, payable `settled`; a field logger cannot create `due` (403).
- [ ] **Step 6:** Add `POST /expenses/:id/mark-paid` (money-role only): atomic update `paymentTiming:'due'`, unpaid → set `paidDate`, call `settleEntry`.
- [ ] **Step 7:** Frontend: add the paid/owed-later toggle (money roles only), due-date input when `due`, optional client tag inputs, and a Mark-paid button on unpaid due expenses.
- [ ] **Step 8:** Run tests → PASS; `tsc` + `npm run build` clean.
- [ ] **Step 9:** Commit: `feat(expenses): owed-later payables + mark-paid + role-branched verify`.

---

## Task 5: Recurring templates + editable "expected" drafts + projection seeding

**Files:**
- Create: `backend/src/models/RecurringExpense.ts`
- Create: `backend/src/services/recurringExpenses.ts` (lazy idempotent draft generation)
- Modify: `backend/src/routes/expenses.ts` (`GET /expenses?month=` ensures + returns drafts; `POST /:id/record`)
- Modify: `backend/src/routes/admin.ts` (RecurringExpense CRUD, plant_manager-only)
- Modify: `backend/src/services/cashflow.ts` (accept expected drafts as projected outflows)
- Modify: `backend/src/routes/accounts.ts` (pass expected drafts into `buildCashflow`)
- Modify: `frontend/src/accounts/ExpensesPage.tsx` ("Expected this month" section)
- Modify: `frontend/src/admin/SystemAdminPage.tsx` (template manager)
- Test: `backend/src/test-expenses.ts`, `test-cashflow.ts`

**Interfaces:**
- Produces: `ensureMonthlyDrafts(orgId, month): Promise<Expense[]>`; `RecurringExpense` model; `POST /expenses/:id/record`.

- [ ] **Step 1:** `RecurringExpense.ts` per spec (`orgId,label,categoryKey,defaultAmount,dayOfMonth,defaultTiming,active,createdBy`, timestamps).
- [ ] **Step 2 (test):** create a template; call `GET /expenses?month=YYYY-MM` twice → exactly one `draft` Expense (`source:'recurring'`) exists (idempotent), amount = `defaultAmount`.
- [ ] **Step 3:** `recurringExpenses.ts` `ensureMonthlyDrafts`: for each active template, upsert one `Expense` keyed `(orgId, recurringId, month)` with `status:'draft'`, `source:'recurring'`, single line in the template category, `expenseDate` = that month's `dayOfMonth`. Idempotent via a `findOneAndUpdate({...}, {$setOnInsert}, {upsert})`.
- [ ] **Step 4:** Wire `GET /expenses?month=` (money roles) to call it and return drafts + recorded expenses + per-category totals.
- [ ] **Step 5 (test):** `POST /:id/record` on a draft with an edited amount + timing → becomes `verified`/`logged` and (for paid) posts the settled cash-out / (for due) the open payable.
- [ ] **Step 6:** Implement `POST /:id/record`: money-role only; validates the draft, applies edited amount/timing, routes through the same submit logic.
- [ ] **Step 7 (test):** `buildCashflow` with an `expected` draft input places its amount as a projected **out** in the correct week bucket; excludes recorded/paid.
- [ ] **Step 8:** Extend `cashflow.ts` `buildCashflow` signature to accept `expectedExpenses: {amount:number; date:Date}[]` and bucket them as outflows; update `routes/accounts.ts` to gather current+next-month `draft` recurring expenses and pass them.
- [ ] **Step 9:** Frontend: "Expected this month" editable rows + Record action; template manager in System Admin (PM-only).
- [ ] **Step 10:** Run tests → PASS; `tsc` + `npm run build` clean.
- [ ] **Step 11:** Commit: `feat(expenses): recurring templates + expected drafts seeding projection`.

---

## Task 6: Accountant in the expense flow, client tag surfacing, money-out actuals, seed user, nav

**Files:**
- Modify: `backend/src/routes/expenses.ts` (`LOGGER_ROLES` + `accountant`; verify roles + `accountant`)
- Modify: `frontend/src/nav/navItems.ts` (Expenses roles + `accountant`; Cash Flow roles + `accountant`)
- Create: `backend/src/seed-accountant.ts` (accounting@millstory.in)
- Modify: `frontend/src/accounts/ExpensesPage.tsx` (per-category "This month" totals panel)
- Modify: user-admin role assignment UI (grep for where roles are assigned) to list `accountant`
- Test: `backend/src/test-expenses.ts`

- [ ] **Step 1:** Add `accountant` to `LOGGER_ROLES` and the verify-capable set in `routes/expenses.ts` (accountant may log, record, verify, mark-paid).
- [ ] **Step 2 (test):** accountant token: log→verify→mark-paid all 200; `miller`/`siever` 403; category/template config 403 for accountant, 200 for plant_manager.
- [ ] **Step 3:** Nav: add `accountant` to the Expenses entry roles and the Cash Flow entry roles.
- [ ] **Step 4:** `seed-accountant.ts` mirroring `seed-users.ts`: create/lookup Firebase user `accounting@millstory.in`, set custom claims `{ roles:['accountant'], orgId:'millstory-bangalore', displayName:'Accounting' }`, upsert Mongo membership; print the generated password.
- [ ] **Step 5:** Frontend: add a per-category "This month" totals panel (sum `paid` + settled `due` by category) on the Expenses page for money roles.
- [ ] **Step 6:** Ensure the user-admin role picker includes `accountant` (grep `roles` in admin/user components).
- [ ] **Step 7:** Run full expense/cashflow/accounts tests → PASS; `tsc` + `npm run build` clean.
- [ ] **Step 8:** Commit: `feat(expenses): accountant role in flow, client tag, month totals, seed user`.

---

## Task 7: Integration self-review + full gate

- [ ] **Step 1:** Run the full backend test suite (`find backend/src -name 'test-*.ts'` and run each, or the repo's runner) — confirm only the 4 known pre-existing date failures remain.
- [ ] **Step 2:** `cd backend && npx tsc --noEmit` clean; `cd frontend && npm run build` clean.
- [ ] **Step 3:** Adversarial self-review of the diff (requesting-code-review skill): security-rule checklist (orgId/createdBy from locals, allowlists, atomic transitions, opaque errors, money gating), and the cashflow double-count check (a `due` expense must not appear both as an open payable AND an expected draft).
- [ ] **Step 4:** Write handoff (`~/.remember/remember.md`) + memory update. Do NOT deploy.

## Self-Review (plan vs spec)

- **Coverage:** owed-later (T4), recurring (T5), category chart (T3), accountant role (T1,T6), rename/misnomer fix (T2), client tag hook (T4), costType hook (T3), money-out actuals (T6), gating consolidation (T1), seed user (T6). ✓
- **Type consistency:** `upsertSettledCashOutForExpense` / `upsertPayableForExpense` / `ensureMonthlyDrafts` / `hasMoneyAccess` used consistently across tasks. `source.kind:'expense'` uniform.
- **Ordering:** T1 (role/gate) and T2 (rename) are prerequisites for T3–T6; T4 before T5 (record reuses submit-with-timing). ✓
- **Deferred:** bank statement (SP2), profitability reports (SP3), GST breakdown — correctly absent.
