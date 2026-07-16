# AR/AP Cash-Flow — Phase 2 Implementation Plan (Ledger + Cash page)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax.

**Goal:** Build the `AccountEntry` ledger (receivables from dispatches, payables from approved/received POs) and a plant-manager Cash Flow page with a weekly money-in/out timeline, running projected balance, mark-paid, and a manual opening balance.

**Architecture:** One thin `AccountEntry` collection, upserted idempotently by `(orgId, source.kind, source.id)`. Generation hooks live where the source events already fire: challan finalize (AR), the shared `materialPoLifecycle` approve path (AP committed), the five PO receive routes (AP flip-to-due), and PO reject (cancel). A pure `cashflow` service buckets open entries into IST weeks; a `routes/accounts.ts` exposes read + settle + opening-balance endpoints; a React Cash Flow page renders it.

**Tech Stack:** Express 5 + Mongoose, Vitest + supertest (`test-*.ts`), React 19 + Tailwind v4.

## Global Constraints (verbatim from spec)
- Operational layer, **lightweight**: entry is a single toggle `open ↔ settled`; no partial payments, GST, reconciliation, multi-currency, interest.
- `orgId` from `res.locals.orgId`, `createdBy` from `res.locals.uid`; explicit field allowlists; no `...req.body`.
- Cash Flow page + settle + opening-balance are **plant_manager only** (₹ gating).
- Amount sources: AR = `challanDispatchedValue(lines, gstMode)` (`services/grnReconcile.ts`); AP = `computePoTotals(...).grandTotal` (`services/poTotals.ts`).
- AP entry created on **PO approval** (not draft); flips to `open` with actual cost + `receivedAt + vendor credit days` on **full** receipt.
- Terms resolution: client/vendor-specific term if set, else org `defaultReceivableTermsDays` / `defaultPayableTermsDays`.
- Backend gate: `npx tsc --noEmit` clean before each commit. Frontend: `npm run build`.

---

## File Structure

- Create `backend/src/models/AccountEntry.ts` — the ledger schema.
- Create `backend/src/services/accountEntries.ts` — terms resolution + generation/settle/cancel helpers.
- Create `backend/src/services/cashflow.ts` — pure weekly bucketing (unit-testable, no DB).
- Create `backend/src/routes/accounts.ts` — read + settle + opening-balance endpoints.
- Modify `backend/src/app.ts` — register `/api/accounts`.
- Modify `backend/src/services/materialPoLifecycle.ts` — AP-committed hook on approve.
- Modify the 5 PO receive routes + `rejectPoByKind` — flip-to-due / cancel.
- Modify `backend/src/routes/challans.ts` — AR hook on finalize.
- Modify `backend/src/models/Organization.ts` + `routes/admin.ts` — opening balance.
- Create `backend/src/test-account-entries.ts`, `test-cashflow.ts`, `test-accounts-routes.ts`.
- Create `frontend/src/accounts/CashFlowPage.tsx` + `api.ts`; wire route + nav.

Tasks 1–2 (model + cashflow math) are pure and land first; hooks (3–5) depend on the service; routes (6) expose it; frontend (7) consumes it.

---

### Task 1: `AccountEntry` model + terms/amount service

**Files:**
- Create: `backend/src/models/AccountEntry.ts`
- Create: `backend/src/services/accountEntries.ts`
- Test: `backend/src/test-account-entries.ts`

**Interfaces:**
- Produces:
  - `AccountEntry` model (default export).
  - `resolveTermsDays(kind: 'receivable'|'payable', partyDays: number|null|undefined, orgDefaults: { receivable: number; payable: number }): number`
  - `dueFrom(issuedAt: Date, termsDays: number): Date`

- [ ] **Step 1: Write the failing test** (`test-account-entries.ts`)

```ts
import { test, expect } from 'vitest'
import { resolveTermsDays, dueFrom } from './services/accountEntries'

test('resolveTermsDays prefers party term, falls back to the org default', () => {
  const defaults = { receivable: 7, payable: 30 }
  expect(resolveTermsDays('receivable', 15, defaults)).toBe(15)
  expect(resolveTermsDays('receivable', null, defaults)).toBe(7)
  expect(resolveTermsDays('payable', undefined, defaults)).toBe(30)
  expect(resolveTermsDays('payable', 0, defaults)).toBe(0) // explicit 0 = pay on receipt, not "unset"
})

test('dueFrom adds whole days', () => {
  expect(dueFrom(new Date('2026-07-01T00:00:00Z'), 15).toISOString()).toBe('2026-07-16T00:00:00.000Z')
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && npx vitest run src/test-account-entries.ts`
Expected: FAIL (module not found).

- [ ] **Step 3: Write the model** (`models/AccountEntry.ts`)

```ts
import mongoose from 'mongoose'

// Lightweight operational AR/AP ledger entry (NOT a book of record). One row per source document,
// keyed idempotently by (orgId, source.kind, source.id). status: AR open→settled; AP committed→open→settled.
const AccountEntrySchema = new mongoose.Schema({
  orgId: { type: String, required: true, index: true },
  type: { type: String, enum: ['receivable', 'payable'], required: true },
  party: { gstin: String, name: String },
  source: {
    kind: { type: String, enum: ['challan', 'material_po'], required: true },
    id: { type: mongoose.Schema.Types.ObjectId, required: true },
    ref: String, // challanNo / poNumber — for drill-back + display
  },
  amount: { type: Number, default: 0 },     // ₹ incl GST, snapshot at event time
  issuedAt: { type: Date },                  // dispatch date (AR) / receipt date (AP, once received)
  termsDays: { type: Number, default: 0 },
  dueDate: { type: Date },                    // null while AP is 'committed'
  status: { type: String, enum: ['committed', 'open', 'settled', 'cancelled'], default: 'open' },
  settledAt: Date, settledBy: String, note: String,
  lastReminderAt: Date, reminderCount: { type: Number, default: 0 },
  createdBy: String,
}, { timestamps: true })

AccountEntrySchema.index({ orgId: 1, 'source.kind': 1, 'source.id': 1 }, { unique: true })
AccountEntrySchema.index({ orgId: 1, type: 1, status: 1, dueDate: 1 })

export default mongoose.model('AccountEntry', AccountEntrySchema)
```

- [ ] **Step 4: Write the service pure helpers** (`services/accountEntries.ts`)

```ts
import AccountEntry from '../models/AccountEntry'

export interface OrgTermDefaults { receivable: number; payable: number }

// Party-specific term wins when it is a finite number (including 0); otherwise the org default.
export function resolveTermsDays(kind: 'receivable' | 'payable', partyDays: number | null | undefined, defaults: OrgTermDefaults): number {
  if (partyDays != null && Number.isFinite(partyDays)) return partyDays
  return kind === 'receivable' ? defaults.receivable : defaults.payable
}

export function dueFrom(issuedAt: Date, termsDays: number): Date {
  return new Date(issuedAt.getTime() + termsDays * 24 * 60 * 60 * 1000)
}
```

- [ ] **Step 5: Run tests to verify they pass**

Run: `cd backend && npx vitest run src/test-account-entries.ts`
Expected: PASS (2 tests).

- [ ] **Step 6: Commit**

```bash
git add backend/src/models/AccountEntry.ts backend/src/services/accountEntries.ts backend/src/test-account-entries.ts
git commit -m "AR/AP: AccountEntry model + terms/due helpers"
```

---

### Task 2: Cash-flow bucketing service (pure)

**Files:**
- Create: `backend/src/services/cashflow.ts`
- Test: `backend/src/test-cashflow.ts`

**Interfaces:**
- Consumes: none (pure).
- Produces:
  - `type FlowEntry = { type: 'receivable'|'payable'; status: string; amount: number; dueDate: Date | null }`
  - `buildCashflow(entries: FlowEntry[], opening: { balance: number; asOf: Date }, now: Date, weeks: number): { openingBalance: number; asOf: string; overdue: { in: number; out: number }; committed: number; weeks: { weekStart: string; in: number; out: number; net: number; running: number }[]; totals: { arOutstanding: number; apDue: number } }`

- [ ] **Step 1: Write the failing test** (`test-cashflow.ts`)

```ts
import { test, expect } from 'vitest'
import { buildCashflow, type FlowEntry } from './services/cashflow'

const NOW = new Date('2026-07-16T06:00:00.000Z') // Thu 16 Jul, 11:30 IST

test('buckets into weeks, running = opening + cumulative net, committed + overdue separate', () => {
  const entries: FlowEntry[] = [
    { type: 'receivable', status: 'open', amount: 100, dueDate: new Date('2026-07-10') }, // overdue
    { type: 'payable',    status: 'open', amount: 40,  dueDate: new Date('2026-07-08') }, // overdue
    { type: 'receivable', status: 'open', amount: 300, dueDate: new Date('2026-07-17') }, // this week
    { type: 'payable',    status: 'open', amount: 450, dueDate: new Date('2026-07-18') }, // this week
    { type: 'receivable', status: 'open', amount: 210, dueDate: new Date('2026-07-22') }, // next week
    { type: 'payable',    status: 'committed', amount: 999, dueDate: null },              // committed pipeline
    { type: 'receivable', status: 'settled', amount: 500, dueDate: new Date('2026-07-17') }, // ignored
  ]
  const cf = buildCashflow(entries, { balance: 1000, asOf: NOW }, NOW, 3)
  expect(cf.overdue).toEqual({ in: 100, out: 40 })
  expect(cf.committed).toBe(999)
  expect(cf.totals).toEqual({ arOutstanding: 100 + 300 + 210, apDue: 40 + 450 })
  // week 0 (contains 17th & 18th): in 300 out 450 net -150 running 1000-150=850
  expect(cf.weeks[0]).toMatchObject({ in: 300, out: 450, net: -150, running: 850 })
  // week 1 (22nd): in 210 out 0 net 210 running 850+210=1060
  expect(cf.weeks[1]).toMatchObject({ in: 210, out: 0, net: 210, running: 1060 })
  expect(cf.weeks).toHaveLength(3)
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && npx vitest run src/test-cashflow.ts`
Expected: FAIL (module not found).

- [ ] **Step 3: Implement** (`services/cashflow.ts`)

```ts
// Pure weekly cash-flow bucketing. Weeks are 7-day windows starting at the start of the current
// IST week (Monday). Open receivables/payables with a dueDate land in a week or the overdue bucket;
// committed payables (no dueDate) are summed separately; settled/cancelled are ignored.
export interface FlowEntry { type: 'receivable' | 'payable'; status: string; amount: number; dueDate: Date | null }

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000
const DAY = 24 * 60 * 60 * 1000

function startOfIstWeek(now: Date): Date {
  const ist = new Date(now.getTime() + IST_OFFSET_MS)
  const dow = (ist.getUTCDay() + 6) % 7 // Mon=0
  const midnightIstUtc = Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate()) - IST_OFFSET_MS
  return new Date(midnightIstUtc - dow * DAY)
}

export function buildCashflow(entries: FlowEntry[], opening: { balance: number; asOf: Date }, now: Date, weeks: number) {
  const weekStart = startOfIstWeek(now)
  const bounds: number[] = []
  for (let i = 0; i <= weeks; i++) bounds.push(weekStart.getTime() + i * 7 * DAY)

  const overdue = { in: 0, out: 0 }
  let committed = 0
  const totals = { arOutstanding: 0, apDue: 0 }
  const wk = Array.from({ length: weeks }, () => ({ in: 0, out: 0 }))

  for (const e of entries) {
    if (e.status === 'committed' && e.type === 'payable') { committed += e.amount; continue }
    if (e.status !== 'open') continue
    if (e.type === 'receivable') totals.arOutstanding += e.amount; else totals.apDue += e.amount
    if (!e.dueDate) continue
    const t = e.dueDate.getTime()
    if (t < bounds[0]) { if (e.type === 'receivable') overdue.in += e.amount; else overdue.out += e.amount; continue }
    for (let i = 0; i < weeks; i++) {
      if (t >= bounds[i] && t < bounds[i + 1]) {
        if (e.type === 'receivable') wk[i].in += e.amount; else wk[i].out += e.amount
        break
      }
    }
  }

  let running = opening.balance
  const weeksOut = wk.map((w, i) => {
    const net = w.in - w.out
    running += net
    return { weekStart: new Date(bounds[i]).toISOString(), in: w.in, out: w.out, net, running }
  })

  return { openingBalance: opening.balance, asOf: opening.asOf.toISOString(), overdue, committed, weeks: weeksOut, totals }
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd backend && npx vitest run src/test-cashflow.ts`
Expected: PASS. (If week boundaries differ, adjust the NOW-relative expected weeks — the 17th/18th fall in week 0 which starts Mon 13 Jul IST.)

- [ ] **Step 5: Commit**

```bash
git add backend/src/services/cashflow.ts backend/src/test-cashflow.ts
git commit -m "AR/AP: pure weekly cash-flow bucketing"
```
