# Financial Reports P2 — Cash Flow Statement (OCF + FCF) — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build a bank-based, direct-method **Cash Flow Statement** (Operating CF + Free CF) for the plant manager: classify each committed bank line by a new `activity` tag into Operating/Investing/Financing, produce the three-section waterfall with `FCF = OCF − capex`, and tie the net change out to actual bank-balance movement.

**Architecture:** A new `activity` ('operating'|'investing'|'financing') tag on the bank category definitions (orthogonal to `costType`, which drives the accrual MIS). A pure aggregator `computeCashFlow(inputs)` does the section math; an async wrapper `computeCashFlowStatement(orgId, month)` fetches committed `BankStatement`s, joins each line's `categoryKey` to its category's `activity`, and calls the pure function. A `hasMoneyAccess`-gated `GET /api/reports/cash-flow` route and a new Money → Reports page render it. System Admin gains an `activity` selector on income + expense categories.

**Tech Stack:** Express 5 + Mongoose + TypeScript (backend), Vitest L2 route-contract tests, React 19 + Vite + Tailwind v4 (frontend). Predecessor: P1 (MIS + Income Statement) is LIVE — reuse its `services/mis.ts` split pattern and `routes/reports.ts`.

## Global Constraints

- `orgId` always from `res.locals.orgId` — never `req.body`. Every Mongoose query filtered by `orgId`.
- Money surface = `hasMoneyAccess(res)` (`plant_manager` OR `accountant`) — gate the cash-flow route. Opaque error codes; details logged server-side. `admin.ts` category writes are already money/admin-gated.
- Backend: `npx tsc --noEmit` before every commit. Frontend: verify with `npm run build` (`tsc -b && vite build`), NOT `tsc --noEmit`.
- Test files at `backend/src/test-*.ts` (glob `test-*.ts`). Run one: `npm test -- src/test-<name>.ts` from `backend/`.
- **`activity` enum = `['operating','investing','financing']`, default `'operating'`.** Orthogonal to `costType` (`['direct','overhead','excluded']`). Both live on the category definition.
- Bank category writes (`PATCH /admin/scheduling-config`) rebuild the category array from an allowlist — a field not explicitly pushed is **silently dropped**. `activity` MUST be added to BOTH the expense and income push statements.
- Bank lines store only `categoryKey`/`categoryLabel`, NOT `activity` — the engine resolves activity by joining `categoryKey` to the org's category definitions. Inter-account transfers (`isTransfer`) are excluded entirely. Untagged lines (no `categoryKey`) default to Operating **and are flagged**.
- `FCF = OCF − capex` (capex = investing outflows; gross, asset sales are a separate investing inflow shown after FCF). Cash-basis, monthly, company-level, committed statements only. No historical reconstruction.

---

## File Structure

- Modify `backend/src/models/Organization.ts` — add `activity` to `expenseCategories` + `incomeCategories` sub-schemas.
- Modify `backend/src/routes/admin.ts` — validate + persist `activity` in both category write loops (and the `DEFAULT_EXPENSE_CATEGORIES` fallback).
- Modify `backend/src/seed-expense-categories.ts` + `backend/src/seed-income-categories.ts` — add new categories, add `activity` to every entry, export the arrays for testing.
- Create `backend/src/services/cashFlowStatement.ts` — pure `computeCashFlow` + async `computeCashFlowStatement`.
- Modify `backend/src/routes/reports.ts` — add `GET /cash-flow`.
- Create `backend/src/test-admin-activity.ts`, `backend/src/test-seed-categories.ts`, `backend/src/test-cashflow-statement.ts`, `backend/src/test-cashflow-report.ts`.
- Create `frontend/src/reports/CashFlowStatementPage.tsx`; modify `frontend/src/reports/api.ts`, `frontend/src/App.tsx`, `frontend/src/nav/navItems.ts`.
- Modify `frontend/src/admin/SystemAdminPage.tsx` — `activity` selector on both category editors.

---

## Task 1: `activity` on category schemas + admin write validation

**Files:**
- Modify: `backend/src/models/Organization.ts` (expenseCategories ~77-90, incomeCategories ~94-102)
- Modify: `backend/src/routes/admin.ts` (expenseCategories loop ~129-152, incomeCategories loop ~153-167, `DEFAULT_EXPENSE_CATEGORIES`)
- Test: `backend/src/test-admin-activity.ts`

**Interfaces:**
- Produces: category objects now carry `activity: 'operating'|'investing'|'financing'` (default `'operating'`), persisted via `PATCH /api/admin/scheduling-config` and returned by its GET.

- [ ] **Step 1: Write the failing test**

```ts
// backend/src/test-admin-activity.ts
import { test, expect, beforeEach } from 'vitest'
import { connectDB } from './db'
import { as, expectDenied, makeOrg } from './test/http'

let orgId: string
const pm = () => as({ roles: ['plant_manager'], orgId })
beforeEach(async () => { await connectDB(); orgId = await makeOrg() })

test('activity persists on expense + income categories; invalid coerced to operating', async () => {
  await pm().patch('/api/admin/scheduling-config').send({
    expenseCategories: [
      { key: 'capex', label: 'Capex', costType: 'excluded', activity: 'investing' },
      { key: 'rent', label: 'Rent', costType: 'overhead', activity: 'bogus' }, // → operating
    ],
    incomeCategories: [
      { key: 'capital_loan_in', label: 'Capital / Loan in', activity: 'financing' },
      { key: 'client_receipts', label: 'Client receipts' }, // default operating
    ],
  })
  const cfg = (await pm().get('/api/admin/scheduling-config')).body
  const exp = Object.fromEntries(cfg.expenseCategories.map((c: any) => [c.key, c.activity]))
  const inc = Object.fromEntries(cfg.incomeCategories.map((c: any) => [c.key, c.activity]))
  expect(exp.capex).toBe('investing')
  expect(exp.rent).toBe('operating')       // invalid coerced
  expect(inc.capital_loan_in).toBe('financing')
  expect(inc.client_receipts).toBe('operating') // default
})

test('scheduling-config category write is admin/money gated', async () => {
  expectDenied(await as({ roles: ['packer'], orgId }).patch('/api/admin/scheduling-config').send({ incomeCategories: [] }))
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm test -- src/test-admin-activity.ts` → Expected: FAIL (activity undefined / dropped). NOTE: if the second test's gating expectation doesn't match the route's actual guard, read `admin.ts` and adjust the role used — do not weaken the assertion.

- [ ] **Step 3: Add `activity` to the schemas**

In `backend/src/models/Organization.ts`, add to the `expenseCategories` sub-schema (beside `costType`) and to the `incomeCategories` sub-schema (beside `isTransfer`):
```js
activity: { type: String, enum: ['operating', 'investing', 'financing'], default: 'operating' }, // cash-flow section
```

- [ ] **Step 4: Validate + persist `activity` in admin.ts**

In `backend/src/routes/admin.ts`, add near `COST_TYPES`:
```js
const ACTIVITIES = ['operating', 'investing', 'financing']
```
In the **expenseCategories** loop, widen the `cats` element type to include `activity: string`, compute `const activity = ACTIVITIES.includes(c?.activity) ? c.activity : 'operating'`, and add `activity` to the pushed object. Do the same in the **incomeCategories** loop (widen `incomeCats` type, compute `activity`, push it). If `DEFAULT_EXPENSE_CATEGORIES` in this file is returned as a GET fallback, add `activity: 'operating'` to each of its entries (or map it in on read) so the fallback shape matches.

- [ ] **Step 5: Run tests + tsc**

Run: `npm test -- src/test-admin-activity.ts` → PASS. Then `npx tsc --noEmit` clean.

- [ ] **Step 6: Commit**

```bash
git add backend/src/models/Organization.ts backend/src/routes/admin.ts backend/src/test-admin-activity.ts
git commit -m "feat(cashflow): activity tag on bank categories (schema + admin write validation)"
```

---

## Task 2: Seed new categories + activity defaults

**Files:**
- Modify: `backend/src/seed-expense-categories.ts`, `backend/src/seed-income-categories.ts`
- Test: `backend/src/test-seed-categories.ts`

**Interfaces:**
- Produces: exported `CHART` (expense) and `INCOME` (income) arrays, each entry carrying a valid `activity`; new categories present.

**New categories (per spec §3):**
- Expense (add): `capex` (activity `investing`, costType `excluded`), `loan_repayment` / `interest_paid` / `owner_drawings` (activity `financing`, costType `excluded`). Existing `gst_taxes` → activity `operating` (costType stays `excluded`). All other existing opex → activity `operating`.
- Income (add): `asset_sale` (activity `investing`), `owner_capital_in` (activity `financing`). Existing: `client_receipts`/`other_income`/`interest` → `operating`; `capital_loan_in` → `financing`; `inter_account_transfer` → `operating` (excluded anyway via `isTransfer`).

- [ ] **Step 1: Write the failing test**

```ts
// backend/src/test-seed-categories.ts
import { test, expect } from 'vitest'
import { CHART } from './seed-expense-categories'
import { INCOME } from './seed-income-categories'

const VALID = ['operating', 'investing', 'financing']

test('every seeded category has a valid activity', () => {
  for (const c of [...CHART, ...INCOME]) expect(VALID).toContain((c as any).activity)
})

test('new expense categories present with correct tags', () => {
  const byKey = Object.fromEntries(CHART.map(c => [c.key, c as any]))
  expect(byKey.capex).toMatchObject({ activity: 'investing', costType: 'excluded' })
  for (const k of ['loan_repayment', 'interest_paid', 'owner_drawings']) expect(byKey[k]).toMatchObject({ activity: 'financing', costType: 'excluded' })
  expect(byKey.gst_taxes).toMatchObject({ activity: 'operating', costType: 'excluded' })
})

test('new income categories present with correct tags', () => {
  const byKey = Object.fromEntries(INCOME.map(c => [c.key, c as any]))
  expect(byKey.asset_sale.activity).toBe('investing')
  expect(byKey.owner_capital_in.activity).toBe('financing')
  expect(byKey.capital_loan_in.activity).toBe('financing')
  expect(byKey.client_receipts.activity).toBe('operating')
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm test -- src/test-seed-categories.ts` → FAIL (arrays not exported / activity missing / new cats absent).

- [ ] **Step 3: Update the expense seed**

In `backend/src/seed-expense-categories.ts`: change `const CHART = [...]` to `export const CHART = [...]`. Add `activity: 'operating'` to every existing entry. Change `gst_taxes` to also have `activity: 'operating'` (costType stays `'excluded'`). Append the new entries:
```ts
  { key: 'capex',          label: 'Capex',          active: true, usableFor: ['expense'], costType: 'excluded', activity: 'investing' },
  { key: 'loan_repayment', label: 'Loan repayment', active: true, usableFor: ['expense'], costType: 'excluded', activity: 'financing' },
  { key: 'interest_paid',  label: 'Interest paid',  active: true, usableFor: ['expense'], costType: 'excluded', activity: 'financing' },
  { key: 'owner_drawings', label: 'Owner drawings', active: true, usableFor: ['expense'], costType: 'excluded', activity: 'financing' },
```
(The seed writes via `Organization.updateOne({$set})`, which bypasses schema defaults — so `activity` MUST be explicit on every entry, which it now is.)

- [ ] **Step 4: Update the income seed**

In `backend/src/seed-income-categories.ts`: change `const INCOME = [...]` to `export const INCOME = [...]`. Add `activity` to every entry (`client_receipts`/`other_income`/`interest`/`inter_account_transfer` → `'operating'`, `capital_loan_in` → `'financing'`). Append:
```ts
  { key: 'asset_sale',      label: 'Asset sale',      active: true, isTransfer: false, activity: 'investing' },
  { key: 'owner_capital_in', label: 'Owner capital in', active: true, isTransfer: false, activity: 'financing' },
```
Leave the `main()`/`run()` bodies unchanged (they still seed to the org). The `export` only exposes the arrays for the test.

- [ ] **Step 5: Run tests + tsc**

Run: `npm test -- src/test-seed-categories.ts` → PASS. `npx tsc --noEmit` clean.

- [ ] **Step 6: Commit**

```bash
git add backend/src/seed-expense-categories.ts backend/src/seed-income-categories.ts backend/src/test-seed-categories.ts
git commit -m "feat(cashflow): seed capex/loan/interest/owner/asset categories with activity tags"
```

---

## Task 3: `computeCashFlow` — pure section aggregator

**Files:**
- Create: `backend/src/services/cashFlowStatement.ts` (pure function + types; the DB wrapper is added in Task 4)
- Test: `backend/src/test-cashflow-statement.ts`

**Interfaces:**
- Produces:
```ts
export type Activity = 'operating' | 'investing' | 'financing'
export interface ResolvedCashLine {
  categoryKey: string | null; categoryLabel: string
  activity: Activity; direction: 'in' | 'out'; amount: number
  tagged: boolean   // false = categoryKey null or category had no activity → defaulted to operating
}
export interface CashFlowInputs { lines: ResolvedCashLine[]; balanceDelta: number } // transfers already excluded upstream
export interface CashSubtotalLine { key: string; label: string; amount: number }
export interface CashSection { inflows: CashSubtotalLine[]; outflows: CashSubtotalLine[]; totalIn: number; totalOut: number; net: number }
export interface CashFlowFlag { categoryLabel: string; direction: 'in' | 'out'; amount: number; reason: 'untagged' }
export interface CashFlowStatement {
  operating: CashSection; investing: CashSection; financing: CashSection
  ocf: number; capex: number; fcf: number
  netChange: number; balanceDelta: number; discrepancy: number
  flags: CashFlowFlag[]
  // populated by the Task 4 wrapper, not the pure function:
  month?: string; accountsIncluded?: string[]; accountsMissing?: string[]
}
export function computeCashFlow(inp: CashFlowInputs): CashFlowStatement
```
- Consumed by: Task 4 (`computeCashFlowStatement`) and the route.

**Rules:** group lines by `activity`; within a section aggregate by `categoryKey` (summing `amount`) into `inflows` (direction `in`) / `outflows` (direction `out`). `net = totalIn − totalOut`. `ocf = operating.net`. `capex = investing.totalOut` (all investing outflows). `fcf = ocf − capex`. `netChange = operating.net + investing.net + financing.net`. `discrepancy = netChange − balanceDelta`. `flags` = one per `tagged:false` line (they still count in Operating). Round every money value to 2 decimals (`Math.round(n*100)/100`) — bank amounts carry paise. Aggregate untagged lines under a stable key (e.g. `__untagged__`) so they still appear in the Operating section totals.

- [ ] **Step 1: Write the failing test**

```ts
// backend/src/test-cashflow-statement.ts
import { test, expect } from 'vitest'
import { computeCashFlow, type CashFlowInputs, type ResolvedCashLine } from './services/cashFlowStatement'

const L = (o: Partial<ResolvedCashLine>): ResolvedCashLine => ({
  categoryKey: 'x', categoryLabel: 'X', activity: 'operating', direction: 'in', amount: 0, tagged: true, ...o,
})

test('sections, OCF, capex, FCF, net change, tie-out', () => {
  const inp: CashFlowInputs = {
    balanceDelta: 5000,
    lines: [
      L({ categoryKey: 'client_receipts', categoryLabel: 'Client receipts', activity: 'operating', direction: 'in', amount: 10000 }),
      L({ categoryKey: 'rent', categoryLabel: 'Rent', activity: 'operating', direction: 'out', amount: 3000 }),
      L({ categoryKey: 'capex', categoryLabel: 'Capex', activity: 'investing', direction: 'out', amount: 2000 }),
      L({ categoryKey: 'capital_loan_in', categoryLabel: 'Loan in', activity: 'financing', direction: 'in', amount: 1000 }),
      L({ categoryKey: 'interest_paid', categoryLabel: 'Interest paid', activity: 'financing', direction: 'out', amount: 1000 }),
    ],
  }
  const r = computeCashFlow(inp)
  expect(r.ocf).toBe(7000)        // 10000 - 3000
  expect(r.capex).toBe(2000)
  expect(r.fcf).toBe(5000)        // 7000 - 2000
  expect(r.financing.net).toBe(0) // 1000 - 1000
  expect(r.netChange).toBe(5000)  // 7000 - 2000 + 0
  expect(r.discrepancy).toBe(0)   // 5000 - 5000
})

test('same-category lines aggregate; untagged counts as operating and is flagged', () => {
  const r = computeCashFlow({ balanceDelta: 0, lines: [
    L({ categoryKey: 'rent', categoryLabel: 'Rent', activity: 'operating', direction: 'out', amount: 100 }),
    L({ categoryKey: 'rent', categoryLabel: 'Rent', activity: 'operating', direction: 'out', amount: 50 }),
    L({ categoryKey: null, categoryLabel: '(untagged)', activity: 'operating', direction: 'in', amount: 200, tagged: false }),
  ] })
  const rentOut = r.operating.outflows.find(o => o.label === 'Rent')!
  expect(rentOut.amount).toBe(150) // aggregated
  expect(r.operating.totalIn).toBe(200) // untagged inflow counted in operating
  expect(r.flags).toHaveLength(1)
  expect(r.flags[0]).toMatchObject({ reason: 'untagged', amount: 200 })
})

test('discrepancy surfaces a mis-tag', () => {
  const r = computeCashFlow({ balanceDelta: 999, lines: [
    L({ categoryKey: 'client_receipts', categoryLabel: 'Client receipts', activity: 'operating', direction: 'in', amount: 100 }),
  ] })
  expect(r.netChange).toBe(100)
  expect(r.discrepancy).toBe(-899) // 100 - 999
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm test -- src/test-cashflow-statement.ts` → FAIL ("computeCashFlow is not a function").

- [ ] **Step 3: Implement `computeCashFlow`**

```ts
// backend/src/services/cashFlowStatement.ts
export type Activity = 'operating' | 'investing' | 'financing'
export interface ResolvedCashLine {
  categoryKey: string | null; categoryLabel: string
  activity: Activity; direction: 'in' | 'out'; amount: number; tagged: boolean
}
export interface CashFlowInputs { lines: ResolvedCashLine[]; balanceDelta: number }
export interface CashSubtotalLine { key: string; label: string; amount: number }
export interface CashSection { inflows: CashSubtotalLine[]; outflows: CashSubtotalLine[]; totalIn: number; totalOut: number; net: number }
export interface CashFlowFlag { categoryLabel: string; direction: 'in' | 'out'; amount: number; reason: 'untagged' }
export interface CashFlowStatement {
  operating: CashSection; investing: CashSection; financing: CashSection
  ocf: number; capex: number; fcf: number
  netChange: number; balanceDelta: number; discrepancy: number
  flags: CashFlowFlag[]
  month?: string; accountsIncluded?: string[]; accountsMissing?: string[]
}

const r2 = (n: number) => Math.round(n * 100) / 100

function buildSection(lines: ResolvedCashLine[]): CashSection {
  const agg = (dir: 'in' | 'out') => {
    const by = new Map<string, CashSubtotalLine>()
    for (const l of lines) {
      if (l.direction !== dir) continue
      const key = l.categoryKey ?? '__untagged__'
      const cur = by.get(key) ?? { key, label: l.categoryLabel || key, amount: 0 }
      cur.amount = r2(cur.amount + l.amount)
      by.set(key, cur)
    }
    return [...by.values()]
  }
  const inflows = agg('in'), outflows = agg('out')
  const totalIn = r2(inflows.reduce((s, x) => s + x.amount, 0))
  const totalOut = r2(outflows.reduce((s, x) => s + x.amount, 0))
  return { inflows, outflows, totalIn, totalOut, net: r2(totalIn - totalOut) }
}

export function computeCashFlow(inp: CashFlowInputs): CashFlowStatement {
  const of = (a: Activity) => inp.lines.filter(l => l.activity === a)
  const operating = buildSection(of('operating'))
  const investing = buildSection(of('investing'))
  const financing = buildSection(of('financing'))
  const ocf = operating.net
  const capex = investing.totalOut
  const fcf = r2(ocf - capex)
  const netChange = r2(operating.net + investing.net + financing.net)
  const balanceDelta = r2(inp.balanceDelta)
  const flags: CashFlowFlag[] = inp.lines.filter(l => !l.tagged)
    .map(l => ({ categoryLabel: l.categoryLabel || '(untagged)', direction: l.direction, amount: r2(l.amount), reason: 'untagged' as const }))
  return { operating, investing, financing, ocf, capex, fcf, netChange, balanceDelta, discrepancy: r2(netChange - balanceDelta), flags }
}
```

- [ ] **Step 4: Run tests + tsc**

Run: `npm test -- src/test-cashflow-statement.ts` → PASS. `npx tsc --noEmit` clean.

- [ ] **Step 5: Commit**

```bash
git add backend/src/services/cashFlowStatement.ts backend/src/test-cashflow-statement.ts
git commit -m "feat(cashflow): computeCashFlow pure aggregator (OCF/FCF/sections/tie-out)"
```

---

## Task 4: `computeCashFlowStatement` DB wrapper + `/cash-flow` route

**Files:**
- Modify: `backend/src/services/cashFlowStatement.ts` (append async wrapper)
- Modify: `backend/src/routes/reports.ts` (add `GET /cash-flow`)
- Test: `backend/src/test-cashflow-report.ts`

**Interfaces:**
- Consumes: `computeCashFlow` (Task 3), `BankStatement` model, `Organization` settings.
- Produces: `export async function computeCashFlowStatement(orgId: string, month: string): Promise<CashFlowStatement>` and `GET /api/reports/cash-flow?month=YYYY-MM` → the statement (money-gated).

**Resolution:** build `activity` maps from org settings — `out` lines resolve via `settings.expenseCategories`, `in` lines via `settings.incomeCategories` (Map `categoryKey → activity`). For each committed statement line: skip `isTransfer`; look up activity by `(direction, categoryKey)`; if `categoryKey` is null OR not found in the map → `activity: 'operating'`, `tagged: false`. `balanceDelta = Σ(closingBalance − openingBalance)`. Also compute `accountsIncluded` (committed `accountLabel`s) and `accountsMissing` (active `settings.bankAccounts` labels with no committed statement this month).

- [ ] **Step 1: Write the failing test**

```ts
// backend/src/test-cashflow-report.ts
import { test, expect, beforeEach } from 'vitest'
import { connectDB } from './db'
import { as, expectDenied, makeOrg } from './test/http'
import Organization from './models/Organization'
import BankStatement from './models/BankStatement'
import { computeCashFlowStatement } from './services/cashFlowStatement'

let orgId: string
const pm = () => as({ roles: ['plant_manager'], orgId })
beforeEach(async () => { await connectDB(); orgId = await makeOrg() })

async function seed() {
  await Organization.updateOne({ slug: orgId }, { $set: {
    'settings.expenseCategories': [
      { key: 'rent', label: 'Rent', costType: 'overhead', activity: 'operating' },
      { key: 'capex', label: 'Capex', costType: 'excluded', activity: 'investing' },
      { key: 'interest_paid', label: 'Interest paid', costType: 'excluded', activity: 'financing' },
    ],
    'settings.incomeCategories': [
      { key: 'client_receipts', label: 'Client receipts', activity: 'operating' },
    ],
    'settings.bankAccounts': [{ label: 'HDFC Current', active: true }, { label: 'ICICI', active: true }],
  } })
  await BankStatement.create({
    orgId, month: '2026-08', accountLabel: 'HDFC Current', status: 'committed',
    openingBalance: 0, closingBalance: 4000, uploadedBy: 'u',
    lines: [
      { direction: 'in', amount: 10000, categoryKey: 'client_receipts', categoryLabel: 'Client receipts' },
      { direction: 'out', amount: 3000, categoryKey: 'rent', categoryLabel: 'Rent' },
      { direction: 'out', amount: 2000, categoryKey: 'capex', categoryLabel: 'Capex' },
      { direction: 'out', amount: 1000, categoryKey: 'interest_paid', categoryLabel: 'Interest paid' },
      { direction: 'out', amount: 500, categoryKey: null, categoryLabel: '' },        // untagged → operating + flag
      { direction: 'in', amount: 999, categoryKey: 'xfer', categoryLabel: 'Xfer', isTransfer: true }, // excluded
    ],
  })
}

test('cash-flow is money-gated', async () => {
  expectDenied(await as({ roles: ['packer'], orgId }).get('/api/reports/cash-flow?month=2026-08'))
})

test('builds OCF/FCF/sections, excludes transfers, flags untagged, ties out', async () => {
  await seed()
  const rep = await computeCashFlowStatement(orgId, '2026-08')
  // operating: in 10000, out 3000 (rent) + 500 (untagged) = 3500 → net 6500
  expect(rep.ocf).toBe(6500)
  expect(rep.capex).toBe(2000)
  expect(rep.fcf).toBe(4500)
  expect(rep.financing.net).toBe(-1000)
  expect(rep.netChange).toBe(3500)          // 6500 - 2000 - 1000
  expect(rep.balanceDelta).toBe(4000)        // 4000 - 0
  expect(rep.discrepancy).toBe(-500)         // 3500 - 4000 (the untagged/misc gap is visible)
  expect(rep.flags).toHaveLength(1)
  expect(rep.accountsMissing).toContain('ICICI')
})

test('route returns the statement for a money role', async () => {
  await seed()
  const res = await pm().get('/api/reports/cash-flow?month=2026-08')
  expect(res.status).toBe(200)
  expect(res.body.fcf).toBe(4500)
  expect(res.body.month).toBe('2026-08')
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm test -- src/test-cashflow-report.ts` → FAIL (wrapper/route missing).

- [ ] **Step 3: Implement the wrapper**

Append to `backend/src/services/cashFlowStatement.ts`:
```ts
import BankStatement from '../models/BankStatement'
import Organization from '../models/Organization'

export async function computeCashFlowStatement(orgId: string, month: string): Promise<CashFlowStatement> {
  const org = await Organization.findOne({ slug: orgId }).select('settings.expenseCategories settings.incomeCategories settings.bankAccounts').lean() as any
  const s = org?.settings ?? {}
  const expAct = new Map<string, Activity>((s.expenseCategories || []).map((c: any) => [c.key, (c.activity || 'operating') as Activity]))
  const incAct = new Map<string, Activity>((s.incomeCategories || []).map((c: any) => [c.key, (c.activity || 'operating') as Activity]))

  const stmts = await BankStatement.find({ orgId, month, status: 'committed' })
    .select('accountLabel openingBalance closingBalance lines').lean() as any[]

  const lines: ResolvedCashLine[] = []
  let balanceDelta = 0
  for (const st of stmts) {
    balanceDelta += (Number(st.closingBalance) || 0) - (Number(st.openingBalance) || 0)
    for (const l of st.lines || []) {
      if (l.isTransfer) continue
      const dir = l.direction as 'in' | 'out'
      const map = dir === 'out' ? expAct : incAct
      const found = l.categoryKey ? map.get(l.categoryKey) : undefined
      lines.push({
        categoryKey: l.categoryKey ?? null,
        categoryLabel: l.categoryLabel || l.categoryKey || '(untagged)',
        activity: found ?? 'operating',
        direction: dir,
        amount: Number(l.amount) || 0,
        tagged: !!found,
      })
    }
  }

  const report = computeCashFlow({ lines, balanceDelta })
  const included = stmts.map(st => st.accountLabel)
  const activeAccts = (s.bankAccounts || []).filter((a: any) => a.active).map((a: any) => a.label)
  report.month = month
  report.accountsIncluded = included
  report.accountsMissing = activeAccts.filter((a: string) => !included.includes(a))
  return report
}
```

- [ ] **Step 4: Add the route**

In `backend/src/routes/reports.ts`, import `import { computeCashFlowStatement } from '../services/cashFlowStatement'` and add after the income-statement route:
```ts
router.get('/cash-flow', requireAuth, async (req, res) => {
  if (!money(res)) return res.status(403).json({ error: 'forbidden' })
  try {
    const report = await computeCashFlowStatement(res.locals.orgId, monthOf(req.query.month))
    res.json(report) // month is already set on the report by the wrapper
  } catch (err) { console.error('[reports.cashflow]', err); res.status(400).json({ error: 'cash_flow_failed' }) }
})
```

- [ ] **Step 5: Run tests + tsc**

Run: `npm test -- src/test-cashflow-report.ts src/test-cashflow-statement.ts` → PASS. `npx tsc --noEmit` clean.

- [ ] **Step 6: Commit**

```bash
git add backend/src/services/cashFlowStatement.ts backend/src/routes/reports.ts backend/src/test-cashflow-report.ts
git commit -m "feat(cashflow): computeCashFlowStatement wrapper + GET /api/reports/cash-flow"
```

---

## Task 5: Frontend — Cash Flow Statement page + api + nav + route

**Files:**
- Modify: `frontend/src/reports/api.ts` (add types + `fetchCashFlow`)
- Create: `frontend/src/reports/CashFlowStatementPage.tsx`
- Modify: `frontend/src/App.tsx` (import + `<Route path="/reports/cash-flow">`), `frontend/src/nav/navItems.ts` (Money entry)

**Interfaces:**
- Consumes: `apiGet` from `../api/client`; backend `CashFlowStatement` shape (Task 3/4).
- Produces: `CashFlowStatementPage` at `/reports/cash-flow`.

Verify with `cd frontend && npm run build` (no frontend unit tests).

- [ ] **Step 1: API layer**

Append to `frontend/src/reports/api.ts` (mirror the backend types exactly):
```ts
export interface CashSubtotalLine { key: string; label: string; amount: number }
export interface CashSection { inflows: CashSubtotalLine[]; outflows: CashSubtotalLine[]; totalIn: number; totalOut: number; net: number }
export interface CashFlowFlag { categoryLabel: string; direction: 'in' | 'out'; amount: number; reason: string }
export interface CashFlowStatement {
  operating: CashSection; investing: CashSection; financing: CashSection
  ocf: number; capex: number; fcf: number
  netChange: number; balanceDelta: number; discrepancy: number
  flags: CashFlowFlag[]; month: string; accountsIncluded: string[]; accountsMissing: string[]
}
export const fetchCashFlow = (month: string) => apiGet<CashFlowStatement>(`/reports/cash-flow?month=${month}`)
```

- [ ] **Step 2: Cash Flow Statement page**

Create `frontend/src/reports/CashFlowStatementPage.tsx` mirroring `MisPage`/`CashFlowPage` conventions (state + `useCallback` `load()` + `useEffect`; the `rupees` helper `n => \`₹${Math.round(Number(n)||0).toLocaleString('en-IN')}\``; `thisMonth()` = `new Date().toLocaleDateString('en-CA',{timeZone:'Asia/Kolkata'}).slice(0,7)`; the `/403|forbidden/i` catch → "visible to the plant manager only."). Render, in order:
- A month `<input type="month">`.
- The **waterfall**: Operating section (its `inflows`/`outflows` line items + `net`), then a bold **OCF** row (`ocf`); Investing section, then a bold **Free Cash Flow** row (`fcf`) with a caption "= OCF − capex"; Financing section; then a bold **Net Change in Cash** row (`netChange`).
- A **tie-out row**: show `balanceDelta` ("Bank balance movement") and, when `Math.abs(discrepancy) > 0.5`, a red callout "⚠ Does not tie out by ₹{discrepancy} — check line tagging." (green check when it ties).
- A **flags block** (amber, same styling as the MIS blend/cost-gap warnings) when `flags.length`: "⚠ Untagged bank lines counted as Operating — categorize them in a bank statement." listing each flag's `categoryLabel`/`direction`/`amount`.
- An **accounts note** when `accountsMissing.length`: "No committed statement this month for: {accountsMissing.join(', ')}."

- [ ] **Step 3: Register the route**

In `frontend/src/App.tsx`:
```tsx
import CashFlowStatementPage from './reports/CashFlowStatementPage'
// inside the authed layout <Routes>:
<Route path="/reports/cash-flow" element={<CashFlowStatementPage />} />
```

- [ ] **Step 4: Nav entry**

In `frontend/src/nav/navItems.ts`, add to the `Money` section (next to the P1 report entries):
```ts
{ label: 'Cash Flow Statement', path: '/reports/cash-flow', icon: Wallet, roles: ['plant_manager', 'accountant'] },
```
(Distinct from the existing "Cash Flow" projection entry at `/accounts`.)

- [ ] **Step 5: Build + commit**

Run: `cd frontend && npm run build` → succeeds.
```bash
git add frontend/src/reports/api.ts frontend/src/reports/CashFlowStatementPage.tsx frontend/src/App.tsx frontend/src/nav/navItems.ts
git commit -m "feat(cashflow): Cash Flow Statement page (OCF/FCF, tie-out, flags) + Money nav"
```

---

## Task 6: System Admin — `activity` selector on categories

**Files:**
- Modify: `frontend/src/admin/SystemAdminPage.tsx`

**Interfaces:**
- Consumes: the existing `PATCH /admin/scheduling-config` save handlers (now accepting `activity` per Task 1).

- [ ] **Step 1: Widen the category types**

In `frontend/src/admin/SystemAdminPage.tsx`, add `activity?: string` to: the `expenseCategories` state type (and its repeat in the `load()` fetch generic), the `incomeCategories` state type, and the `saveCategories` / `saveIncomeCategories` parameter types (they currently omit some fields — widen so the `patch({ activity })` round-trips).

- [ ] **Step 2: Add the activity dropdown to the expense category row**

Beside the existing `costType` `<select>` (in the `flex ... mt-1.5` div), add:
```tsx
<select value={c.activity ?? 'operating'} onChange={e => patch({ activity: e.target.value })} disabled={savingCategories}
  className="text-xs border border-gray-200 rounded px-1 py-0.5">
  <option value="operating">Operating</option>
  <option value="investing">Investing</option>
  <option value="financing">Financing</option>
</select>
```

- [ ] **Step 3: Add the activity dropdown to the income category row**

In the income row's `flex ... mt-1.5` div (which today has only the Transfer checkbox), add the same `<select>` but using `saveIncomeCategories`'s `patch` (i.e. the income row's `patch` helper) and `disabled={savingIncomeCategories}`.

- [ ] **Step 4: Build + commit**

Run: `cd frontend && npm run build` → succeeds.
```bash
git add frontend/src/admin/SystemAdminPage.tsx
git commit -m "feat(cashflow): activity selector on income + expense categories in System Admin"
```

---

## Self-Review (spec coverage)

Checked against `docs/superpowers/specs/2026-07-31-financial-reports-p2-cashflow-design.md`:

- **§2 bank-based, direct method, committed-only, company-level** → Task 4 wrapper queries `{status:'committed'}`, no accrual data, no channel dimension. ✅
- **§3 `activity` tag on both category sets (orthogonal to costType)** → Task 1 (schema + admin validation). ✅
- **§3 classification + new categories with dual tags** → Task 2 seeds (capex/loan_repayment/interest_paid/owner_drawings = costType `excluded`; asset_sale/owner_capital_in; activities per table). ✅ Interest paid → financing. ✅
- **§4 statement structure, FCF = OCF − capex (gross), asset sales after FCF** → Task 3 (`capex = investing.totalOut`, `fcf = ocf − capex`; asset sales are investing inflows, in `investing.net` but not subtracted from FCF). ✅
- **§5 tie-out to Σ(closing−opening); uncategorized → operating + flag; missing-account note** → Task 3 (`discrepancy`, `flags`) + Task 4 (`balanceDelta`, `accountsMissing`, untagged resolution). ✅
- **§6 engine split, route, UI, System Admin editor** → Tasks 3–4 (engine+route), 5 (page+nav), 6 (admin). ✅
- **§7 access plant_manager+accountant, ₹ gated** → Task 4 route `hasMoneyAccess`; Task 5 nav roles. ✅
- **§7 scope OUT: bridge, blend/GRN, YTD** → not in any task. ✅

**One carry-forward note for the executor:** the `isTransfer` exclusion happens in the Task 4 wrapper (upstream of the pure function), matching how `bankStatementAggregate.ts` does it — the pure `computeCashFlow` assumes transfers are already removed. Do not double-filter.

Type consistency: `Activity`, `ResolvedCashLine`, `CashSection`, `CashFlowStatement`, `computeCashFlow`, `computeCashFlowStatement` names identical across Tasks 3/4 (backend) and Task 5 (frontend mirror). `activity` enum values (`operating`/`investing`/`financing`) identical across schema (Task 1), seeds (Task 2), engine (Task 3), and admin UI (Task 6).
