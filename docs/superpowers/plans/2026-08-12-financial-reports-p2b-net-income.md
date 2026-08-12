# Financial Reports P2-B — Fixed Assets → Net Income → Reconciliation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a per-asset fixed-asset register + straight-line depreciation, extend the MIS below EBITDA to a computed Profit Before Tax (with an editable income-tax line), and add an indirect-method reconciliation panel on the Cash Flow Statement page that ties Net-Income/PBT to Phase A's direct operating cash with a disclosed residual.

**Architecture:** Follows the house "pure `compute*` core (unit-tested, DB-free) + thin async wrapper (DB, verified via route/smoke)" split, exactly as `services/cashFlowStatement.ts` is structured. New pure engines: `depreciation.ts`, `cashFlowReconciliation.ts`. New models: `FixedAsset`, `MonthlyFinancials`. The below-EBITDA walk is appended to `services/pnl.ts` as a Combined-only `belowEbitda` array (the per-channel MIS table is untouched). Reconciliation is attached to the existing `GET /reports/cash-flow` response.

**Tech Stack:** Express 5 + TypeScript + Mongoose; Vitest (backend); React 19 + Vite + TS + Tailwind v4 (frontend). Firebase Admin v14 modular imports.

## Global Constraints

- **Security (never break):** `orgId` from `res.locals.orgId` only; `createdBy`/`updatedBy` from `res.locals.uid` only; explicit field allowlists on all `Model.create()`/writes — no `...req.body`; opaque error codes to client, details logged server-side; every route money-gated via `hasMoneyAccess(res)` → 403 `{ error: 'forbidden' }`.
- **Money access:** plant_manager + accountant (`hasMoneyAccess`). All ₹ gated server-side.
- **`isTest` on new models defaults `false`** (reference/config data — "Purge test data" never touches them, like `MisOverride`/`Vendor`).
- **Month format:** `'YYYY-MM'` IST. Use `istMonthRange(month)` → `{ start, end }` and `istMonth(date)` → `'YYYY-MM'` (both already in the codebase).
- **Bottom computed line is Profit Before Tax.** Income tax is an editable line (default ₹0); Net Income only differs from PBT when tax is entered. No fabricated monthly tax rule.
- **Backend gate:** `npx vitest run src/test-<name>.ts` per file; `npx tsc --noEmit` before commits. **Frontend gate:** `npm run build` (tsc -b && vite build), NOT `tsc --noEmit`.
- **Commit after every task.** Conventional-commit messages; append the two trailers used in this repo (Co-Authored-By + Claude-Session).
- **Worktree:** all work in `~/code/mflow-cashflow-statement` on `feat/cashflow-statement`. Never edit from the primary checkout.

---

### Task 1: Depreciation engine (pure)

**Files:**
- Create: `backend/src/services/depreciation.ts`
- Test: `backend/src/test-depreciation.ts`

**Interfaces:**
- Produces:
  - `DepreciableAsset { cost: number; salvageValue: number; usefulLifeYears: number; purchaseMonth: string; disposedMonth?: string | null }`
  - `AssetDepreciation { thisMonth: number; accumulated: number; bookValue: number }`
  - `depreciationFor(asset: DepreciableAsset, month: string): AssetDepreciation`
  - `sumDepreciation(assets: DepreciableAsset[], month: string): AssetDepreciation`
  - `monthIndex(month: string): number` (exported; reused by Task 5's prevMonth math)

- [ ] **Step 1: Write the failing test**

```ts
// backend/src/test-depreciation.ts
import { test, expect } from 'vitest'
import { depreciationFor, sumDepreciation, type DepreciableAsset } from './services/depreciation'

// ₹120,000 cost, ₹0 salvage, 10y life → ₹1,000/month.
const A = (o: Partial<DepreciableAsset> = {}): DepreciableAsset => ({
  cost: 120000, salvageValue: 0, usefulLifeYears: 10, purchaseMonth: '2026-01', disposedMonth: null, ...o,
})

test('purchase month → first full month of depreciation', () => {
  const d = depreciationFor(A(), '2026-01')
  expect(d.thisMonth).toBe(1000)
  expect(d.accumulated).toBe(1000)
  expect(d.bookValue).toBe(119000)
})

test('before purchase → zero', () => {
  expect(depreciationFor(A(), '2025-12')).toEqual({ thisMonth: 0, accumulated: 0, bookValue: 120000 })
})

test('mid-life accumulates linearly', () => {
  const d = depreciationFor(A(), '2026-12') // 12th month
  expect(d.thisMonth).toBe(1000)
  expect(d.accumulated).toBe(12000)
  expect(d.bookValue).toBe(108000)
})

test('final month tapers to hit the salvage floor exactly', () => {
  // 120 months of ₹1000 = ₹120,000 depreciable. Month 120 (2035-12) is the last.
  const last = depreciationFor(A(), '2035-12')
  expect(last.accumulated).toBe(120000)
  expect(last.bookValue).toBe(0)
  // Month 121 → fully written down, no further depreciation.
  const after = depreciationFor(A(), '2036-01')
  expect(after.thisMonth).toBe(0)
  expect(after.accumulated).toBe(120000)
})

test('salvage value floors the depreciable base', () => {
  const d = depreciationFor(A({ cost: 100000, salvageValue: 40000, usefulLifeYears: 5 }), '2026-01')
  expect(d.thisMonth).toBe(1000) // (100000-40000)/60
})

test('disposed-this-month still depreciates a full month; later months are zero', () => {
  const a = A({ disposedMonth: '2026-06' })
  expect(depreciationFor(a, '2026-06').thisMonth).toBe(1000)
  expect(depreciationFor(a, '2026-06').accumulated).toBe(6000)
  expect(depreciationFor(a, '2026-07').thisMonth).toBe(0)
  expect(depreciationFor(a, '2026-07').accumulated).toBe(6000) // frozen at disposal
})

test('sumDepreciation adds across assets', () => {
  const s = sumDepreciation([A(), A({ cost: 240000 })], '2026-01') // 1000 + 2000
  expect(s.thisMonth).toBe(3000)
  expect(s.accumulated).toBe(3000)
  expect(s.bookValue).toBe(120000 + 240000 - 3000)
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && npx vitest run src/test-depreciation.ts`
Expected: FAIL — cannot find module `./services/depreciation`.

- [ ] **Step 3: Write minimal implementation**

```ts
// backend/src/services/depreciation.ts
// Straight-line depreciation, full-month convention: an asset depreciates a full month from its
// purchase month, every month, until it is fully written down (accumulated hits cost − salvage) or
// disposed (the disposal month itself gets a full month; later months are zero). Pure + DB-free.

export interface DepreciableAsset {
  cost: number
  salvageValue: number
  usefulLifeYears: number
  purchaseMonth: string          // 'YYYY-MM'
  disposedMonth?: string | null  // 'YYYY-MM' or null
}
export interface AssetDepreciation { thisMonth: number; accumulated: number; bookValue: number }

const r2 = (n: number) => Math.round(n * 100) / 100
export const monthIndex = (m: string): number => { const [y, mo] = m.split('-').map(Number); return y * 12 + (mo - 1) }
const prevMonthStr = (m: string): string => { const [y, mo] = m.split('-').map(Number); return mo === 1 ? `${y - 1}-12` : `${y}-${String(mo - 1).padStart(2, '0')}` }

// Accumulated depreciation at the END of `month`, capped at the depreciable base and frozen at disposal.
function accumulatedAt(a: DepreciableAsset, month: string): number {
  const depreciable = Math.max(0, a.cost - a.salvageValue)
  if (a.usefulLifeYears <= 0 || depreciable === 0) return 0
  const start = monthIndex(a.purchaseMonth)
  // The last month that still earns depreciation: min(month, disposalMonth).
  const capMonth = a.disposedMonth ? Math.min(monthIndex(month), monthIndex(a.disposedMonth)) : monthIndex(month)
  const monthsElapsed = capMonth - start + 1
  if (monthsElapsed <= 0) return 0
  const monthly = depreciable / (a.usefulLifeYears * 12)
  return r2(Math.min(monthly * monthsElapsed, depreciable))
}

export function depreciationFor(a: DepreciableAsset, month: string): AssetDepreciation {
  const accumulated = accumulatedAt(a, month)
  const thisMonth = r2(accumulated - accumulatedAt(a, prevMonthStr(month)))
  return { thisMonth, accumulated, bookValue: r2(a.cost - accumulated) }
}

export function sumDepreciation(assets: DepreciableAsset[], month: string): AssetDepreciation {
  return assets.reduce<AssetDepreciation>((acc, a) => {
    const d = depreciationFor(a, month)
    return { thisMonth: r2(acc.thisMonth + d.thisMonth), accumulated: r2(acc.accumulated + d.accumulated), bookValue: r2(acc.bookValue + d.bookValue) }
  }, { thisMonth: 0, accumulated: 0, bookValue: 0 })
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd backend && npx vitest run src/test-depreciation.ts`
Expected: PASS (7 tests).

- [ ] **Step 5: tsc + commit**

```bash
cd backend && npx tsc --noEmit
git add backend/src/services/depreciation.ts backend/src/test-depreciation.ts
git commit -m "feat(assets): straight-line depreciation engine (pure)"
```

---

### Task 2: FixedAsset model + routes

**Files:**
- Create: `backend/src/models/FixedAsset.ts`
- Create: `backend/src/services/fixedAssets.ts` (pure `sanitizeAssetInput` + `assetToDepreciable`)
- Create: `backend/src/routes/fixedAssets.ts`
- Modify: `backend/src/app.ts` (import + `app.use('/api/fixed-assets', fixedAssetsRouter)` next to the other `app.use('/api/...')` registrations)
- Test: `backend/src/test-fixed-assets.ts`

**Interfaces:**
- Consumes: `DepreciableAsset`, `depreciationFor`, `sumDepreciation` (Task 1); `istMonth` from `./recurringExpenses`.
- Produces:
  - `sanitizeAssetInput(body): { name: string; cost: number; salvageValue: number; usefulLifeYears: number; purchaseDate: Date; notes: string } | null` (null = invalid)
  - `assetToDepreciable(doc): DepreciableAsset` (maps a `FixedAsset` doc → the Task-1 shape, converting dates → `'YYYY-MM'` via `istMonth`)
  - Routes `GET/POST/PATCH/DELETE /api/fixed-assets`

- [ ] **Step 1: Write the failing test (pure helpers)**

```ts
// backend/src/test-fixed-assets.ts
import { test, expect } from 'vitest'
import { sanitizeAssetInput, assetToDepreciable } from './services/fixedAssets'

test('sanitizeAssetInput accepts a valid asset and coerces types', () => {
  const r = sanitizeAssetInput({ name: '  Stone mill #2 ', cost: '120000', usefulLifeYears: 10, purchaseDate: '2026-01-15', salvageValue: '0', notes: 'granite' })
  expect(r).not.toBeNull()
  expect(r!.name).toBe('Stone mill #2')
  expect(r!.cost).toBe(120000)
  expect(r!.usefulLifeYears).toBe(10)
  expect(r!.purchaseDate.getUTCFullYear()).toBe(2026)
})

test('sanitizeAssetInput rejects missing/invalid required fields', () => {
  expect(sanitizeAssetInput({ cost: 1, usefulLifeYears: 1, purchaseDate: '2026-01-01' })).toBeNull() // no name
  expect(sanitizeAssetInput({ name: 'x', cost: -5, usefulLifeYears: 1, purchaseDate: '2026-01-01' })).toBeNull() // cost < 0
  expect(sanitizeAssetInput({ name: 'x', cost: 1, usefulLifeYears: 0, purchaseDate: '2026-01-01' })).toBeNull() // life 0
  expect(sanitizeAssetInput({ name: 'x', cost: 1, usefulLifeYears: 1, purchaseDate: 'not-a-date' })).toBeNull()
})

test('assetToDepreciable maps dates to IST months', () => {
  const d = assetToDepreciable({ cost: 120000, salvageValue: 0, usefulLifeYears: 10, purchaseDate: new Date('2026-01-15T00:00:00+05:30'), disposedDate: null })
  expect(d).toMatchObject({ cost: 120000, salvageValue: 0, usefulLifeYears: 10, purchaseMonth: '2026-01', disposedMonth: null })
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && npx vitest run src/test-fixed-assets.ts`
Expected: FAIL — cannot find module `./services/fixedAssets`.

- [ ] **Step 3a: Model**

```ts
// backend/src/models/FixedAsset.ts
import mongoose from 'mongoose'

// Per-asset fixed-asset register — the source of straight-line depreciation for the P&L (services/pnl.ts)
// and the reconciliation bridge. Reference/config data: isTest defaults false; "Purge test data" never
// touches it (services/testData.ts only clears test jobs + children), same as MisOverride/Vendor.
const FixedAssetSchema = new mongoose.Schema({
  orgId: { type: String, required: true, index: true },
  name: { type: String, required: true },
  cost: { type: Number, required: true },              // acquisition ₹ (ex-GST)
  purchaseDate: { type: Date, required: true },        // drives depreciation start month (IST)
  usefulLifeYears: { type: Number, required: true },
  salvageValue: { type: Number, default: 0 },
  disposedDate: { type: Date, default: null },
  disposalProceeds: { type: Number, default: null },   // reserved for a future asset-sale → Investing inflow
  notes: { type: String, default: '' },
  isTest: { type: Boolean, default: false },
  createdBy: { type: String, required: true },
}, { timestamps: true })

export default mongoose.model('FixedAsset', FixedAssetSchema)
```

- [ ] **Step 3b: Service (pure helpers)**

```ts
// backend/src/services/fixedAssets.ts
import { istMonth } from './recurringExpenses'
import type { DepreciableAsset } from './depreciation'

const num = (v: unknown): number | null => {
  const n = typeof v === 'string' ? Number(v) : typeof v === 'number' ? v : NaN
  return Number.isFinite(n) ? n : null
}

export interface CleanAssetInput { name: string; cost: number; salvageValue: number; usefulLifeYears: number; purchaseDate: Date; notes: string }

// Validate + coerce a create body. Returns null on any invalid required field.
export function sanitizeAssetInput(body: any): CleanAssetInput | null {
  const name = typeof body?.name === 'string' ? body.name.trim() : ''
  const cost = num(body?.cost)
  const usefulLifeYears = num(body?.usefulLifeYears)
  const salvageValue = body?.salvageValue == null || body.salvageValue === '' ? 0 : num(body.salvageValue)
  const purchaseDate = body?.purchaseDate ? new Date(body.purchaseDate) : null
  const notes = typeof body?.notes === 'string' ? body.notes.trim() : ''
  if (!name) return null
  if (cost == null || cost < 0) return null
  if (usefulLifeYears == null || usefulLifeYears <= 0) return null
  if (salvageValue == null || salvageValue < 0) return null
  if (!purchaseDate || isNaN(purchaseDate.getTime())) return null
  return { name, cost, salvageValue, usefulLifeYears, purchaseDate, notes }
}

export function assetToDepreciable(doc: { cost: number; salvageValue: number; usefulLifeYears: number; purchaseDate: Date; disposedDate?: Date | null }): DepreciableAsset {
  return {
    cost: doc.cost, salvageValue: doc.salvageValue ?? 0, usefulLifeYears: doc.usefulLifeYears,
    purchaseMonth: istMonth(new Date(doc.purchaseDate)),
    disposedMonth: doc.disposedDate ? istMonth(new Date(doc.disposedDate)) : null,
  }
}
```

- [ ] **Step 3c: Routes**

```ts
// backend/src/routes/fixedAssets.ts
import { Router, Response } from 'express'
import { requireAuth, hasMoneyAccess } from '../middleware/auth'
import { istMonth } from '../services/recurringExpenses'
import FixedAsset from '../models/FixedAsset'
import { sanitizeAssetInput, assetToDepreciable } from '../services/fixedAssets'
import { depreciationFor } from '../services/depreciation'

const router = Router()
const money = (res: Response) => hasMoneyAccess(res)
const monthOf = (q: unknown): string => (typeof q === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(q) ? q : istMonth(new Date()))

// List assets + each asset's depreciation/book value for ?month= (default current IST month).
router.get('/', requireAuth, async (req, res) => {
  if (!money(res)) return res.status(403).json({ error: 'forbidden' })
  try {
    const month = monthOf(req.query.month)
    const docs = await FixedAsset.find({ orgId: res.locals.orgId }).sort({ purchaseDate: -1 }).lean() as any[]
    const assets = docs.map(d => {
      const dep = depreciationFor(assetToDepreciable(d), month)
      return {
        _id: String(d._id), name: d.name, cost: d.cost, purchaseDate: d.purchaseDate,
        usefulLifeYears: d.usefulLifeYears, salvageValue: d.salvageValue ?? 0,
        disposedDate: d.disposedDate ?? null, notes: d.notes ?? '',
        monthlyDepreciation: dep.thisMonth, accumulatedDepreciation: dep.accumulated, bookValue: dep.bookValue,
      }
    })
    res.json({ month, assets })
  } catch (err) { console.error('[fixedAssets.list]', err); res.status(400).json({ error: 'fixed_assets_failed' }) }
})

router.post('/', requireAuth, async (req, res) => {
  if (!money(res)) return res.status(403).json({ error: 'forbidden' })
  try {
    const clean = sanitizeAssetInput(req.body)
    if (!clean) return res.status(400).json({ error: 'invalid_asset' })
    const doc = await FixedAsset.create({ ...clean, orgId: res.locals.orgId, createdBy: res.locals.uid })
    res.json({ ok: true, id: String(doc._id) })
  } catch (err) { console.error('[fixedAssets.create]', err); res.status(400).json({ error: 'fixed_asset_create_failed' }) }
})

router.patch('/:id', requireAuth, async (req, res) => {
  if (!money(res)) return res.status(403).json({ error: 'forbidden' })
  try {
    // Allowlist. Editable fields + disposal. Dates parsed defensively; disposedDate:null clears disposal.
    const b = req.body ?? {}
    const $set: any = {}
    if (typeof b.name === 'string' && b.name.trim()) $set.name = b.name.trim()
    if (b.cost != null && Number.isFinite(Number(b.cost)) && Number(b.cost) >= 0) $set.cost = Number(b.cost)
    if (b.usefulLifeYears != null && Number(b.usefulLifeYears) > 0) $set.usefulLifeYears = Number(b.usefulLifeYears)
    if (b.salvageValue != null && Number(b.salvageValue) >= 0) $set.salvageValue = Number(b.salvageValue)
    if (typeof b.notes === 'string') $set.notes = b.notes.trim()
    if ('purchaseDate' in b) { const d = new Date(b.purchaseDate); if (!isNaN(d.getTime())) $set.purchaseDate = d }
    if ('disposedDate' in b) $set.disposedDate = b.disposedDate ? new Date(b.disposedDate) : null
    if ('disposalProceeds' in b) $set.disposalProceeds = b.disposalProceeds == null ? null : Number(b.disposalProceeds)
    const doc = await FixedAsset.findOneAndUpdate({ _id: req.params.id, orgId: res.locals.orgId }, { $set }, { new: true })
    if (!doc) return res.status(404).json({ error: 'not_found' })
    res.json({ ok: true })
  } catch (err) { console.error('[fixedAssets.patch]', err); res.status(400).json({ error: 'fixed_asset_update_failed' }) }
})

router.delete('/:id', requireAuth, async (req, res) => {
  if (!money(res)) return res.status(403).json({ error: 'forbidden' })
  try {
    const doc = await FixedAsset.findOneAndDelete({ _id: req.params.id, orgId: res.locals.orgId })
    if (!doc) return res.status(404).json({ error: 'not_found' })
    res.json({ ok: true })
  } catch (err) { console.error('[fixedAssets.delete]', err); res.status(400).json({ error: 'fixed_asset_delete_failed' }) }
})

export default router
```

- [ ] **Step 3d: Register the router in `backend/src/app.ts`**

Add the import alongside the other route imports:
```ts
import fixedAssetsRouter from './routes/fixedAssets'
```
And the mount alongside the other `app.use('/api/...')` lines (e.g. right after the reports mount):
```ts
  app.use('/api/fixed-assets', fixedAssetsRouter)
```

- [ ] **Step 4: Run tests + tsc**

Run: `cd backend && npx vitest run src/test-fixed-assets.ts && npx tsc --noEmit`
Expected: PASS (3 tests); tsc clean.

- [ ] **Step 5: Commit**

```bash
git add backend/src/models/FixedAsset.ts backend/src/services/fixedAssets.ts backend/src/routes/fixedAssets.ts backend/src/app.ts backend/src/test-fixed-assets.ts
git commit -m "feat(assets): FixedAsset model + CRUD routes (money-gated)"
```

---

### Task 3: MonthlyFinancials model + service + route

The three hand-entered monthly figures that are NOT channel cells: `incomeTax` (feeds Net Income in the MIS), `inventoryValue` and `gstTiming` (feed the reconciliation bridge). One doc per (orgId, month).

**Files:**
- Create: `backend/src/models/MonthlyFinancials.ts`
- Create: `backend/src/services/monthlyFinancials.ts`
- Modify: `backend/src/routes/reports.ts` (add `PATCH /monthly-financials`)
- Test: `backend/src/test-monthly-financials.ts`

**Interfaces:**
- Produces:
  - `MonthlyFinancialsValues { incomeTax: number; inventoryValue: number | null; gstTiming: number }`
  - `sanitizeMonthlyFinancials(body): Partial<MonthlyFinancialsValues>` (only valid keys survive)
  - `getMonthlyFinancials(orgId, month): Promise<MonthlyFinancialsValues>` (defaults: incomeTax 0, inventoryValue null, gstTiming 0)
  - `setMonthlyFinancials(orgId, month, patch, uid): Promise<MonthlyFinancialsValues>`
  - Route `PATCH /api/reports/monthly-financials`

- [ ] **Step 1: Write the failing test (pure sanitizer)**

```ts
// backend/src/test-monthly-financials.ts
import { test, expect } from 'vitest'
import { sanitizeMonthlyFinancials } from './services/monthlyFinancials'

test('keeps valid numeric keys, coerces strings', () => {
  expect(sanitizeMonthlyFinancials({ incomeTax: '5000', gstTiming: 1200, inventoryValue: '300000' }))
    .toEqual({ incomeTax: 5000, gstTiming: 1200, inventoryValue: 300000 })
})

test('allows inventoryValue null (cleared) and drops unknown/invalid keys', () => {
  expect(sanitizeMonthlyFinancials({ inventoryValue: null, bogus: 5, incomeTax: 'x' }))
    .toEqual({ inventoryValue: null })
})

test('empty patch → empty object', () => {
  expect(sanitizeMonthlyFinancials({})).toEqual({})
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && npx vitest run src/test-monthly-financials.ts`
Expected: FAIL — cannot find module.

- [ ] **Step 3a: Model**

```ts
// backend/src/models/MonthlyFinancials.ts
import mongoose from 'mongoose'

// Hand-entered per-(orgId, month) financial figures that are NOT channel cells: incomeTax (→ Net
// Income in the MIS below-EBITDA walk), inventoryValue + gstTiming (→ reconciliation bridge editable
// lines). Reference/config data: isTest false, untouched by "Purge test data". One doc per org-month.
const MonthlyFinancialsSchema = new mongoose.Schema({
  orgId: { type: String, required: true, index: true },
  month: { type: String, required: true },            // 'YYYY-MM' (IST)
  incomeTax: { type: Number, default: 0 },            // editable income-tax provision (CA-sourced)
  inventoryValue: { type: Number, default: null },    // month-end inventory ₹ (editable; null = not entered)
  gstTiming: { type: Number, default: 0 },            // net GST-in-transit change (editable; from CA record)
  isTest: { type: Boolean, default: false },
  updatedBy: { type: String, required: true },
}, { timestamps: true })

MonthlyFinancialsSchema.index({ orgId: 1, month: 1 }, { unique: true })

export default mongoose.model('MonthlyFinancials', MonthlyFinancialsSchema)
```

- [ ] **Step 3b: Service**

```ts
// backend/src/services/monthlyFinancials.ts
import MonthlyFinancials from '../models/MonthlyFinancials'

export interface MonthlyFinancialsValues { incomeTax: number; inventoryValue: number | null; gstTiming: number }

// Keep only recognised keys with valid values. inventoryValue may be null (cleared); the other two are
// numbers. Invalid/unknown keys are dropped so a PATCH can't smuggle arbitrary fields into the doc.
export function sanitizeMonthlyFinancials(body: any): Partial<MonthlyFinancialsValues> {
  const out: Partial<MonthlyFinancialsValues> = {}
  const numKey = (k: 'incomeTax' | 'gstTiming') => {
    if (k in (body ?? {})) { const n = Number(body[k]); if (Number.isFinite(n)) out[k] = n }
  }
  numKey('incomeTax'); numKey('gstTiming')
  if (body && 'inventoryValue' in body) {
    if (body.inventoryValue === null) out.inventoryValue = null
    else { const n = Number(body.inventoryValue); if (Number.isFinite(n)) out.inventoryValue = n }
  }
  return out
}

export async function getMonthlyFinancials(orgId: string, month: string): Promise<MonthlyFinancialsValues> {
  const doc = await MonthlyFinancials.findOne({ orgId, month }).lean() as any
  return {
    incomeTax: doc?.incomeTax ?? 0,
    inventoryValue: doc?.inventoryValue ?? null,
    gstTiming: doc?.gstTiming ?? 0,
  }
}

export async function setMonthlyFinancials(orgId: string, month: string, patch: Partial<MonthlyFinancialsValues>, uid: string): Promise<MonthlyFinancialsValues> {
  await MonthlyFinancials.updateOne({ orgId, month }, { $set: { ...patch, updatedBy: uid } }, { upsert: true })
  return getMonthlyFinancials(orgId, month)
}
```

- [ ] **Step 3c: Route (add to `backend/src/routes/reports.ts`)**

Add the import near the top:
```ts
import { sanitizeMonthlyFinancials, setMonthlyFinancials } from '../services/monthlyFinancials'
```
Add the route before `export default router`:
```ts
// Hand-entered monthly figures (income tax → Net Income; inventory + GST timing → reconciliation).
router.patch('/monthly-financials', requireAuth, async (req, res) => {
  if (!money(res)) return res.status(403).json({ error: 'forbidden' })
  try {
    const month = monthOrNull(req.body?.month)
    if (!month) return res.status(400).json({ error: 'invalid_month' })
    const patch = sanitizeMonthlyFinancials(req.body)
    const values = await setMonthlyFinancials(res.locals.orgId, month, patch, res.locals.uid)
    res.json({ ok: true, values })
  } catch (err) { console.error('[reports.monthlyFinancials]', err); res.status(400).json({ error: 'monthly_financials_failed' }) }
})
```

- [ ] **Step 4: Run test + tsc**

Run: `cd backend && npx vitest run src/test-monthly-financials.ts && npx tsc --noEmit`
Expected: PASS (3 tests); tsc clean.

- [ ] **Step 5: Commit**

```bash
git add backend/src/models/MonthlyFinancials.ts backend/src/services/monthlyFinancials.ts backend/src/routes/reports.ts backend/src/test-monthly-financials.ts
git commit -m "feat(reports): MonthlyFinancials model + PATCH route (income tax, inventory, GST)"
```

---

### Task 4: Below-EBITDA P&L walk (EBITDA → EBIT → PBT → Net Income)

Appends a Combined-only waterfall beneath EBITDA. Depreciation from the asset register (Task 1/2), interest from `interest_paid`-tagged expense/reimbursement lines, income tax from `MonthlyFinancials` (Task 3). The per-channel MIS table is untouched.

**Files:**
- Modify: `backend/src/services/pnl.ts`
- Test: `backend/src/test-pnl-below-ebitda.ts`

**Interfaces:**
- Consumes: `sumDepreciation`, `assetToDepreciable` (Tasks 1/2), `getMonthlyFinancials` (Task 3), `FixedAsset` model.
- Produces (add to `pnl.ts`, exported):
  - `BelowEbitdaLine { key: string; label: string; kind: 'line' | 'subtotal'; amount: number; editable?: boolean }`
  - `buildBelowEbitda(args: { ebitda: number; depreciation: number; interest: number; incomeTax: number }): BelowEbitdaLine[]` (pure)
  - `PnlReport.belowEbitda: BelowEbitdaLine[]` (new field, always present)

- [ ] **Step 1: Write the failing test (pure builder)**

```ts
// backend/src/test-pnl-below-ebitda.ts
import { test, expect } from 'vitest'
import { buildBelowEbitda } from './services/pnl'

test('walks EBITDA → EBIT → PBT → Net Income', () => {
  const rows = buildBelowEbitda({ ebitda: 100000, depreciation: 10000, interest: 5000, incomeTax: 0 })
  const by = Object.fromEntries(rows.map(r => [r.key, r.amount]))
  expect(by.depreciation).toBe(10000)
  expect(by.ebit).toBe(90000)          // 100000 - 10000
  expect(by.interest).toBe(5000)
  expect(by.pbt).toBe(85000)           // 90000 - 5000
  expect(by.income_tax).toBe(0)
  expect(by.net_income).toBe(85000)    // PBT with zero tax
  expect(rows.find(r => r.key === 'income_tax')!.editable).toBe(true)
})

test('income tax reduces net income; PBT stays the computed floor', () => {
  const rows = buildBelowEbitda({ ebitda: 100000, depreciation: 0, interest: 0, incomeTax: 20000 })
  const by = Object.fromEntries(rows.map(r => [r.key, r.amount]))
  expect(by.pbt).toBe(100000)
  expect(by.net_income).toBe(80000)
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && npx vitest run src/test-pnl-below-ebitda.ts`
Expected: FAIL — `buildBelowEbitda` is not exported.

- [ ] **Step 3a: Add the pure builder + type to `pnl.ts`**

Near the other exported interfaces (after `PnlLineOut`):
```ts
export interface BelowEbitdaLine { key: string; label: string; kind: 'line' | 'subtotal'; amount: number; editable?: boolean }

// The company-level walk beneath EBITDA. PBT is the computed floor; income tax is editable (default 0,
// from MonthlyFinancials), so Net Income only differs from PBT once a real tax figure is entered.
export function buildBelowEbitda({ ebitda, depreciation, interest, incomeTax }: { ebitda: number; depreciation: number; interest: number; incomeTax: number }): BelowEbitdaLine[] {
  const ebit = Math.round(ebitda - depreciation)
  const pbt = Math.round(ebit - interest)
  const netIncome = Math.round(pbt - incomeTax)
  return [
    { key: 'depreciation', label: 'Depreciation', kind: 'line', amount: Math.round(depreciation) },
    { key: 'ebit', label: 'EBIT', kind: 'subtotal', amount: ebit },
    { key: 'interest', label: 'Interest', kind: 'line', amount: Math.round(interest) },
    { key: 'pbt', label: 'Profit Before Tax', kind: 'subtotal', amount: pbt },
    { key: 'income_tax', label: 'Income Tax', kind: 'line', amount: Math.round(incomeTax), editable: true },
    { key: 'net_income', label: 'Net Income', kind: 'subtotal', amount: netIncome },
  ]
}
```

Add `belowEbitda: BelowEbitdaLine[]` to the `PnlReport` interface.

- [ ] **Step 3b: Source depreciation + interest in `computeBase`**

Add imports at the top of `pnl.ts`:
```ts
import FixedAsset from '../models/FixedAsset'
import { sumDepreciation } from './depreciation'
import { assetToDepreciable } from './fixedAssets'
```

Add two fields to the `PnlBase` interface:
```ts
  depreciation: number
  interestPaid: number
```

Inside `computeBase`, accumulate interest in the `accrue` closure. Change `accrue` so it also sums `interest_paid` lines (which carry `misLine:'excluded'` and so never enter `expensePool`). Add a mutable accumulator before `accrue` is defined:
```ts
  let interestPaid = 0
```
and inside the `for (const l of lines || [])` loop in `accrue`, at the top (after the date filter), add:
```ts
      if (l.categoryKey === 'interest_paid') interestPaid += l.amount || 0
```

After the expense + reimbursement `accrue` calls and the `labourByRole` call, compute depreciation:
```ts
  const assetDocs = await FixedAsset.find({ orgId }).select('cost salvageValue usefulLifeYears purchaseDate disposedDate').lean() as any[]
  const depreciation = sumDepreciation(assetDocs.map(assetToDepreciable), month).thisMonth
```

Add both to the returned `PnlBase` object:
```ts
  return { channels, revByChannel, totalRevenue, base, labourSource: labour.source, wageProRata, depreciation, interestPaid, costGapFlags: [...costGapByKey.values()], costWarnings: [...costWarnByKey.values()], unmappedExpenses: [...unmappedByKey.values()] }
```

- [ ] **Step 3c: Emit `belowEbitda` in `computePnlReport`**

Add the import:
```ts
import { getMonthlyFinancials } from './monthlyFinancials'
```

Load monthly financials alongside overrides. Change the existing `Promise.all` in `computePnlReport`:
```ts
  const [pb, overrides, mf] = await Promise.all([computeBase(orgId, month, now), getOverrides(orgId, month), getMonthlyFinancials(orgId, month)])
```

After the three `emitTier/applyTier/emitSubtotal` calls, build the walk from the emitted EBITDA combined:
```ts
  const ebitdaCombined = lines.find(l => l.key === 'ebitda')?.combined ?? 0
  const belowEbitda = buildBelowEbitda({ ebitda: ebitdaCombined, depreciation: pb.depreciation, interest: pb.interestPaid, incomeTax: mf.incomeTax })
```

Add `belowEbitda` to the returned report object:
```ts
    lines,
    belowEbitda,
    savedOverrides: overrides,
```

- [ ] **Step 4: Run tests + tsc**

Run: `cd backend && npx vitest run src/test-pnl-below-ebitda.ts && npx tsc --noEmit`
Expected: PASS (2 tests); tsc clean. Also run `npx vitest run src/test-cashflow-statement.ts` to confirm no regression in sibling report tests.

- [ ] **Step 5: Commit**

```bash
git add backend/src/services/pnl.ts backend/src/test-pnl-below-ebitda.ts
git commit -m "feat(reports): below-EBITDA walk — depreciation, interest, PBT, editable tax → net income"
```

---

### Task 5: Reconciliation bridge (indirect method)

Ties PBT → operating cash: `PBT + Depreciation − ΔReceivables + ΔPayables − ΔInventory + GST timing = indirect OCF`, compared to Phase A's direct OCF with a disclosed residual. ΔAR/ΔAP come from the `AccountEntry` ledger; inventory + GST are editable (`MonthlyFinancials`).

> **v1 inventory scope:** `ΔInventory` = `MonthlyFinancials.inventoryValue(month) − inventoryValue(prevMonth)`; if either month has no entered value, that component is 0 and the panel flags "inventory not entered → in residual". No automatic inventory valuation is computed in v1 (MFlow's on-hand valuation is unreliable — the phantom-inventory problem). The existing `/inventory/valuation` page is a future computed-default source, out of scope here.

**Files:**
- Create: `backend/src/services/cashFlowReconciliation.ts`
- Modify: `backend/src/routes/reports.ts` (attach `reconciliation` to `GET /cash-flow`)
- Test: `backend/src/test-cashflow-reconciliation.ts`

**Interfaces:**
- Consumes: `computePnlReport` (Task 4, reads `belowEbitda` for PBT + depreciation), `getMonthlyFinancials` (Task 3), `computeCashFlowStatement` (Phase A), `AccountEntry` model, `istMonthRange`, `monthIndex` (Task 1).
- Produces:
  - `AccountEntryLite { type: 'receivable' | 'payable'; amount: number; issuedAt?: Date | null; settledAt?: Date | null; status: string }`
  - `ArApDeltas { deltaReceivables: number; deltaPayables: number }`
  - `arApDeltas(entries: AccountEntryLite[], start: Date, end: Date): ArApDeltas` (pure)
  - `ReconciliationInputs { pbt; depreciation; deltaReceivables; deltaPayables; deltaInventory; gstTiming; directOcf }` (all numbers)
  - `ReconciliationLine { key; label; kind: 'base' | 'add' | 'subtract' | 'result' | 'check'; amount: number; editable?: boolean }`
  - `Reconciliation { lines: ReconciliationLine[]; indirectOcf: number; directOcf: number; residual: number; inventoryEntered: boolean }`
  - `computeReconciliation(inp: ReconciliationInputs, opts?: { inventoryEntered?: boolean }): Reconciliation` (pure)
  - `computeReconciliationStatement(orgId, month, directOcf): Promise<Reconciliation & { month: string }>`

- [ ] **Step 1: Write the failing test (pure)**

```ts
// backend/src/test-cashflow-reconciliation.ts
import { test, expect } from 'vitest'
import { arApDeltas, computeReconciliation, type AccountEntryLite } from './services/cashFlowReconciliation'

const start = new Date('2026-08-01T00:00:00+05:30'), end = new Date('2026-09-01T00:00:00+05:30')
const E = (o: Partial<AccountEntryLite>): AccountEntryLite => ({ type: 'receivable', amount: 0, issuedAt: null, settledAt: null, status: 'open', ...o })

test('arApDeltas = billed-in-month − settled-in-month, per type', () => {
  const d = arApDeltas([
    E({ type: 'receivable', amount: 1000, issuedAt: new Date('2026-08-05T00:00:00+05:30'), status: 'open' }),   // +AR billed
    E({ type: 'receivable', amount: 400, settledAt: new Date('2026-08-20T00:00:00+05:30'), status: 'settled' }), // −AR collected
    E({ type: 'payable', amount: 700, issuedAt: new Date('2026-08-10T00:00:00+05:30'), status: 'open' }),        // +AP billed
    E({ type: 'payable', amount: 200, settledAt: new Date('2026-08-25T00:00:00+05:30'), status: 'settled' }),    // −AP paid
    E({ type: 'receivable', amount: 999, issuedAt: new Date('2026-07-15T00:00:00+05:30'), status: 'open' }),     // out of month, ignored
  ], start, end)
  expect(d.deltaReceivables).toBe(600) // 1000 - 400
  expect(d.deltaPayables).toBe(500)    // 700 - 200
})

test('cancelled entries are excluded by the caller (arApDeltas trusts its input)', () => {
  const d = arApDeltas([E({ type: 'receivable', amount: 500, issuedAt: new Date('2026-08-05T00:00:00+05:30') })], start, end)
  expect(d.deltaReceivables).toBe(500)
})

test('computeReconciliation walks to indirect OCF and residual', () => {
  const r = computeReconciliation({ pbt: 85000, depreciation: 10000, deltaReceivables: 600, deltaPayables: 500, deltaInventory: 2000, gstTiming: 1200, directOcf: 95000 })
  // 85000 + 10000 - 600 + 500 - 2000 + 1200 = 94100
  expect(r.indirectOcf).toBe(94100)
  expect(r.directOcf).toBe(95000)
  expect(r.residual).toBe(900)         // direct - indirect
  expect(r.lines.find(l => l.key === 'pbt')!.kind).toBe('base')
  expect(r.lines.find(l => l.key === 'delta_receivables')!.kind).toBe('subtract')
  expect(r.lines.find(l => l.key === 'gst_timing')!.editable).toBe(true)
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && npx vitest run src/test-cashflow-reconciliation.ts`
Expected: FAIL — cannot find module.

- [ ] **Step 3: Implement `services/cashFlowReconciliation.ts`**

```ts
// backend/src/services/cashFlowReconciliation.ts
// Indirect-method reconciliation: PBT + depreciation − ΔReceivables + ΔPayables − ΔInventory + GST
// timing = operating cash, tied to Phase A's direct OCF with a DISCLOSED residual (never silently
// absorbed). Pure core (arApDeltas, computeReconciliation) + async DB wrapper, mirroring cashFlowStatement.ts.

export interface AccountEntryLite { type: 'receivable' | 'payable'; amount: number; issuedAt?: Date | null; settledAt?: Date | null; status: string }
export interface ArApDeltas { deltaReceivables: number; deltaPayables: number }

const r2 = (n: number) => Math.round(n * 100) / 100
const inMonth = (d: Date | null | undefined, start: Date, end: Date) => !!d && d >= start && d < end

// Net change in a balance over the month = amount billed this month − amount settled this month.
// Caller is responsible for excluding cancelled entries.
export function arApDeltas(entries: AccountEntryLite[], start: Date, end: Date): ArApDeltas {
  let arBilled = 0, arSettled = 0, apBilled = 0, apSettled = 0
  for (const e of entries) {
    const amt = e.amount || 0
    if (e.type === 'receivable') {
      if (inMonth(e.issuedAt, start, end)) arBilled += amt
      if (e.status === 'settled' && inMonth(e.settledAt, start, end)) arSettled += amt
    } else {
      if (inMonth(e.issuedAt, start, end)) apBilled += amt
      if (e.status === 'settled' && inMonth(e.settledAt, start, end)) apSettled += amt
    }
  }
  return { deltaReceivables: r2(arBilled - arSettled), deltaPayables: r2(apBilled - apSettled) }
}

export interface ReconciliationInputs {
  pbt: number; depreciation: number; deltaReceivables: number; deltaPayables: number
  deltaInventory: number; gstTiming: number; directOcf: number
}
export interface ReconciliationLine { key: string; label: string; kind: 'base' | 'add' | 'subtract' | 'result' | 'check'; amount: number; editable?: boolean }
export interface Reconciliation { lines: ReconciliationLine[]; indirectOcf: number; directOcf: number; residual: number; inventoryEntered: boolean }

export function computeReconciliation(inp: ReconciliationInputs, opts: { inventoryEntered?: boolean } = {}): Reconciliation {
  const indirectOcf = r2(inp.pbt + inp.depreciation - inp.deltaReceivables + inp.deltaPayables - inp.deltaInventory + inp.gstTiming)
  const residual = r2(inp.directOcf - indirectOcf)
  const lines: ReconciliationLine[] = [
    { key: 'pbt', label: 'Profit Before Tax', kind: 'base', amount: r2(inp.pbt) },
    { key: 'depreciation', label: 'Depreciation (add back)', kind: 'add', amount: r2(inp.depreciation) },
    { key: 'delta_receivables', label: 'Change in Receivables', kind: 'subtract', amount: r2(inp.deltaReceivables) },
    { key: 'delta_payables', label: 'Change in Payables', kind: 'add', amount: r2(inp.deltaPayables) },
    { key: 'delta_inventory', label: 'Change in Inventory', kind: 'subtract', amount: r2(inp.deltaInventory), editable: true },
    { key: 'gst_timing', label: 'GST timing', kind: 'add', amount: r2(inp.gstTiming), editable: true },
    { key: 'indirect_ocf', label: 'Operating cash (indirect)', kind: 'result', amount: indirectOcf },
    { key: 'direct_ocf', label: 'Operating cash (direct, Phase A)', kind: 'check', amount: r2(inp.directOcf) },
    { key: 'residual', label: 'Unexplained residual', kind: 'check', amount: residual },
  ]
  return { lines, indirectOcf, directOcf: r2(inp.directOcf), residual, inventoryEntered: opts.inventoryEntered ?? false }
}

// ── DB wrapper ───────────────────────────────────────────────────────────────
import AccountEntry from '../models/AccountEntry'
import { istMonthRange } from './misMonth'
import { getMonthlyFinancials } from './monthlyFinancials'
import { computePnlReport } from './pnl'

const prevMonth = (m: string): string => { const [y, mo] = m.split('-').map(Number); return mo === 1 ? `${y - 1}-12` : `${y}-${String(mo - 1).padStart(2, '0')}` }

export async function computeReconciliationStatement(orgId: string, month: string, directOcf: number): Promise<Reconciliation & { month: string }> {
  const { start, end } = istMonthRange(month)

  // PBT + depreciation come from the P&L below-EBITDA walk (no compare month needed).
  const pnl = await computePnlReport(orgId, month, null)
  const pbt = pnl.belowEbitda.find(l => l.key === 'pbt')?.amount ?? 0
  const depreciation = pnl.belowEbitda.find(l => l.key === 'depreciation')?.amount ?? 0

  // ΔAR/ΔAP from the operational ledger. Fetch entries touching this month (billed OR settled), non-cancelled.
  const entries = await AccountEntry.find({
    orgId, type: { $in: ['receivable', 'payable'] }, status: { $ne: 'cancelled' },
    $or: [{ issuedAt: { $gte: start, $lt: end } }, { settledAt: { $gte: start, $lt: end } }],
  }).select('type amount issuedAt settledAt status').lean() as any[]
  const { deltaReceivables, deltaPayables } = arApDeltas(entries, start, end)

  // Editable inventory + GST. ΔInventory needs both this month and last month entered; else 0 (residual).
  const [mf, mfPrev] = await Promise.all([getMonthlyFinancials(orgId, month), getMonthlyFinancials(orgId, prevMonth(month))])
  const inventoryEntered = mf.inventoryValue != null && mfPrev.inventoryValue != null
  const deltaInventory = inventoryEntered ? (mf.inventoryValue! - mfPrev.inventoryValue!) : 0

  const recon = computeReconciliation(
    { pbt, depreciation, deltaReceivables, deltaPayables, deltaInventory, gstTiming: mf.gstTiming, directOcf },
    { inventoryEntered },
  )
  return { ...recon, month }
}
```

- [ ] **Step 4: Attach to `GET /cash-flow` in `routes/reports.ts`**

Add the import:
```ts
import { computeReconciliationStatement } from '../services/cashFlowReconciliation'
```
Replace the `/cash-flow` handler body so it computes the statement first, then the reconciliation from its OCF (no double cash-statement compute):
```ts
router.get('/cash-flow', requireAuth, async (req, res) => {
  if (!money(res)) return res.status(403).json({ error: 'forbidden' })
  try {
    const month = monthOf(req.query.month)
    const statement = await computeCashFlowStatement(res.locals.orgId, month)
    const reconciliation = await computeReconciliationStatement(res.locals.orgId, month, statement.ocf)
    res.json({ ...statement, reconciliation })
  } catch (err) { console.error('[reports.cashflow]', err); res.status(400).json({ error: 'cash_flow_failed' }) }
})
```

- [ ] **Step 5: Run tests + tsc, commit**

Run: `cd backend && npx vitest run src/test-cashflow-reconciliation.ts && npx tsc --noEmit`
Expected: PASS (3 tests); tsc clean.

```bash
git add backend/src/services/cashFlowReconciliation.ts backend/src/routes/reports.ts backend/src/test-cashflow-reconciliation.ts
git commit -m "feat(reports): indirect-method reconciliation bridge on cash-flow endpoint"
```

---

### Task 6: Frontend — Fixed Assets page + API client + nav

**Files:**
- Modify: `frontend/src/reports/api.ts` (types + CRUD calls; extend `PnlReport`/`CashFlowStatement`)
- Create: `frontend/src/reports/FixedAssetsPage.tsx`
- Modify: `frontend/src/App.tsx` (register `/fixed-assets` route — mirror the existing `/reports/cash-flow` route entry, importing `FixedAssetsPage`)
- Modify: `frontend/src/nav/navItems.ts` (add a Money entry)

**Interfaces:**
- Produces (in `reports/api.ts`):
  - `FixedAsset`, `fetchFixedAssets(month)`, `createFixedAsset(input)`, `updateFixedAsset(id, patch)`, `deleteFixedAsset(id)`
  - `BelowEbitdaLine` type + `belowEbitda` on `PnlReport`; `patchMonthlyFinancials(patch)`
  - `Reconciliation`/`ReconciliationLine` types + `reconciliation` on `CashFlowStatement`

- [ ] **Step 1: Extend `frontend/src/reports/api.ts`**

Add after the existing cash-flow block:
```ts
// ── Below-EBITDA walk (mirrors backend BelowEbitdaLine) ──
export interface BelowEbitdaLine { key: string; label: string; kind: 'line' | 'subtotal'; amount: number; editable?: boolean }
export const patchMonthlyFinancials = (patch: { month: string; incomeTax?: number; inventoryValue?: number | null; gstTiming?: number }) =>
  apiPatch<{ ok: boolean; values: { incomeTax: number; inventoryValue: number | null; gstTiming: number } }>('/reports/monthly-financials', patch)

// ── Fixed assets ──
export interface FixedAsset {
  _id: string; name: string; cost: number; purchaseDate: string
  usefulLifeYears: number; salvageValue: number; disposedDate: string | null; notes: string
  monthlyDepreciation: number; accumulatedDepreciation: number; bookValue: number
}
export const fetchFixedAssets = (month: string) => apiGet<{ month: string; assets: FixedAsset[] }>(`/fixed-assets?month=${month}`)
export const createFixedAsset = (input: { name: string; cost: number; usefulLifeYears: number; purchaseDate: string; salvageValue?: number; notes?: string }) =>
  apiPost<{ ok: boolean; id: string }>('/fixed-assets', input)
export const updateFixedAsset = (id: string, patch: Partial<{ name: string; cost: number; usefulLifeYears: number; salvageValue: number; purchaseDate: string; disposedDate: string | null; notes: string }>) =>
  apiPatch<{ ok: boolean }>(`/fixed-assets/${id}`, patch)
export const deleteFixedAsset = (id: string) => apiDelete<{ ok: boolean }>(`/fixed-assets/${id}`)

// ── Reconciliation (mirrors backend Reconciliation) ──
export interface ReconciliationLine { key: string; label: string; kind: 'base' | 'add' | 'subtract' | 'result' | 'check'; amount: number; editable?: boolean }
export interface Reconciliation { lines: ReconciliationLine[]; indirectOcf: number; directOcf: number; residual: number; inventoryEntered: boolean; month: string }
```

Add `belowEbitda: BelowEbitdaLine[]` to the `PnlReport` interface and `reconciliation?: Reconciliation` to the `CashFlowStatement` interface.

Confirm `apiDelete` is exported from `../api/client`; if not, add a thin `apiDelete` mirroring `apiPatch` (same auth header, `method: 'DELETE'`). Verify by grep before writing the page.

- [ ] **Step 2: Create `frontend/src/reports/FixedAssetsPage.tsx`**

```tsx
import { useCallback, useEffect, useState } from 'react'
import { fetchFixedAssets, createFixedAsset, updateFixedAsset, deleteFixedAsset, type FixedAsset } from './api'

const rupees = (n: number) => `₹${Math.round(Number(n) || 0).toLocaleString('en-IN')}`
const thisMonth = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }).slice(0, 7)
const dateStr = (d: string | null) => (d ? new Date(d).toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }) : '')

const blankForm = { name: '', cost: '', usefulLifeYears: '', purchaseDate: '', salvageValue: '', notes: '' }

export default function FixedAssetsPage() {
  const [month, setMonth] = useState(thisMonth())
  const [assets, setAssets] = useState<FixedAsset[]>([])
  const [err, setErr] = useState('')
  const [form, setForm] = useState({ ...blankForm })
  const [saving, setSaving] = useState(false)

  const load = useCallback(async () => {
    try { setErr(''); setAssets((await fetchFixedAssets(month)).assets) }
    catch (e: any) { setErr(/403|forbidden/i.test(e.message) ? 'Fixed Assets is visible to the plant manager only.' : 'Failed to load.') }
  }, [month])
  useEffect(() => { load() }, [load])

  const add = async () => {
    if (!form.name.trim() || !form.cost || !form.usefulLifeYears || !form.purchaseDate) { setErr('Name, cost, life and purchase date are required.'); return }
    setSaving(true)
    try {
      await createFixedAsset({
        name: form.name.trim(), cost: Number(form.cost), usefulLifeYears: Number(form.usefulLifeYears),
        purchaseDate: form.purchaseDate, salvageValue: form.salvageValue ? Number(form.salvageValue) : 0, notes: form.notes.trim(),
      })
      setForm({ ...blankForm }); await load()
    } catch { setErr('Could not add the asset.') } finally { setSaving(false) }
  }
  const dispose = async (a: FixedAsset) => {
    const d = window.prompt(`Dispose "${a.name}" — disposal date (YYYY-MM-DD)`, thisMonth() + '-01')
    if (d === null) return
    try { await updateFixedAsset(a._id, { disposedDate: d || null }); await load() } catch { setErr('Could not update.') }
  }
  const remove = async (a: FixedAsset) => {
    if (!window.confirm(`Delete "${a.name}"? This removes it from the register.`)) return
    try { await deleteFixedAsset(a._id); await load() } catch { setErr('Could not delete.') }
  }

  const totalBook = assets.reduce((s, a) => s + a.bookValue, 0)
  const totalDep = assets.reduce((s, a) => s + a.monthlyDepreciation, 0)

  return (
    <div className="p-4 max-w-5xl">
      <div className="flex flex-wrap items-center gap-3 mb-1">
        <h1 className="text-xl font-semibold">Fixed Assets</h1>
        <label className="text-sm text-gray-500 flex items-center gap-1">As of month
          <input type="month" value={month} onChange={e => setMonth(e.target.value)} className="border rounded px-2 py-1" /></label>
      </div>
      <p className="text-sm text-gray-500 mb-3">Straight-line depreciation. Book value and this month's depreciation are computed as of the selected month.</p>
      {err && <div className="text-amber-700 bg-amber-50 border border-amber-200 rounded p-3 mb-3">{err}</div>}

      {/* Add form */}
      <div className="mb-4 rounded-lg border border-gray-200 p-3 grid grid-cols-2 md:grid-cols-6 gap-2 items-end">
        <label className="text-xs text-gray-500 col-span-2 md:col-span-1">Name
          <input value={form.name} onChange={e => setForm(f => ({ ...f, name: e.target.value }))} className="mt-0.5 w-full border rounded px-2 py-1 text-sm" /></label>
        <label className="text-xs text-gray-500">Cost ₹
          <input value={form.cost} inputMode="numeric" onChange={e => setForm(f => ({ ...f, cost: e.target.value.replace(/[^0-9]/g, '') }))} className="mt-0.5 w-full border rounded px-2 py-1 text-sm" /></label>
        <label className="text-xs text-gray-500">Life (yrs)
          <input value={form.usefulLifeYears} inputMode="numeric" onChange={e => setForm(f => ({ ...f, usefulLifeYears: e.target.value.replace(/[^0-9]/g, '') }))} className="mt-0.5 w-full border rounded px-2 py-1 text-sm" /></label>
        <label className="text-xs text-gray-500">Salvage ₹
          <input value={form.salvageValue} inputMode="numeric" onChange={e => setForm(f => ({ ...f, salvageValue: e.target.value.replace(/[^0-9]/g, '') }))} className="mt-0.5 w-full border rounded px-2 py-1 text-sm" /></label>
        <label className="text-xs text-gray-500">Purchase date
          <input type="date" value={form.purchaseDate} onChange={e => setForm(f => ({ ...f, purchaseDate: e.target.value }))} className="mt-0.5 w-full border rounded px-2 py-1 text-sm" /></label>
        <button onClick={add} disabled={saving} className="bg-emerald-700 text-white rounded px-3 py-1.5 text-sm disabled:opacity-40">+ Add asset</button>
      </div>

      <div className="overflow-x-auto border rounded-lg">
        <table className="min-w-full text-sm">
          <thead>
            <tr className="text-gray-400 text-[11px] uppercase tracking-wide">
              <th className="text-left p-2">Asset</th><th className="text-right p-2">Cost</th><th className="text-right p-2">Life</th>
              <th className="text-right p-2">Purchased</th><th className="text-right p-2">Dep. / mo</th>
              <th className="text-right p-2">Accum.</th><th className="text-right p-2">Book value</th><th className="p-2"></th>
            </tr>
          </thead>
          <tbody>
            {assets.length === 0 && <tr><td colSpan={8} className="p-3 text-gray-400 italic">No assets yet.</td></tr>}
            {assets.map(a => (
              <tr key={a._id} className={`border-t border-gray-100 ${a.disposedDate ? 'text-gray-400' : ''}`}>
                <td className="p-2">{a.name}{a.disposedDate && <span className="ml-2 text-[10px] uppercase text-rose-500">disposed {dateStr(a.disposedDate)}</span>}</td>
                <td className="text-right p-2 tabular-nums">{rupees(a.cost)}</td>
                <td className="text-right p-2 tabular-nums">{a.usefulLifeYears}y</td>
                <td className="text-right p-2 tabular-nums">{dateStr(a.purchaseDate)}</td>
                <td className="text-right p-2 tabular-nums">{rupees(a.monthlyDepreciation)}</td>
                <td className="text-right p-2 tabular-nums">{rupees(a.accumulatedDepreciation)}</td>
                <td className="text-right p-2 tabular-nums font-medium">{rupees(a.bookValue)}</td>
                <td className="p-2 text-right whitespace-nowrap">
                  {!a.disposedDate && <button onClick={() => dispose(a)} className="text-[11px] border rounded px-1.5 py-0.5 mr-1">Dispose</button>}
                  <button onClick={() => remove(a)} className="text-[11px] text-gray-400 hover:text-rose-600 border rounded px-1.5 py-0.5">✕</button>
                </td>
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr className="border-t-2 border-gray-300 font-semibold bg-gray-50">
              <td className="p-2" colSpan={4}>Total (active assets as of {month})</td>
              <td className="text-right p-2 tabular-nums">{rupees(totalDep)}</td>
              <td className="p-2"></td>
              <td className="text-right p-2 tabular-nums">{rupees(totalBook)}</td>
              <td className="p-2"></td>
            </tr>
          </tfoot>
        </table>
      </div>
    </div>
  )
}
```

- [ ] **Step 3: Register the route in `App.tsx`**

Find the existing route for `/reports/cash-flow` (renders `CashFlowStatementPage`) and add a sibling, matching the same lazy/eager import style used there:
```tsx
<Route path="/fixed-assets" element={<FixedAssetsPage />} />
```
(import `FixedAssetsPage` from `./reports/FixedAssetsPage` in the same manner as the neighbouring report pages.)

- [ ] **Step 4: Add the nav entry in `navItems.ts`**

In the `section: 'Money'` entries array, add after the `Inventory Value` line:
```ts
      { label: 'Fixed Assets', path: '/fixed-assets', icon: Wallet, roles: ['plant_manager', 'accountant'] },
```

- [ ] **Step 5: Build + commit**

Run: `cd frontend && npm run build`
Expected: green (`tsc -b && vite build`).

```bash
git add frontend/src/reports/api.ts frontend/src/reports/FixedAssetsPage.tsx frontend/src/App.tsx frontend/src/nav/navItems.ts
git commit -m "feat(assets): Fixed Assets page + API client + Money nav entry"
```

---

### Task 7: Frontend — MIS below-EBITDA section + editable income tax

Render the Combined-only walk beneath the MIS table. Income tax is an inline editable field that PATCHes `monthly-financials` and reloads.

**Files:**
- Modify: `frontend/src/reports/ProfitLossPage.tsx`

**Interfaces:**
- Consumes: `report.belowEbitda: BelowEbitdaLine[]`, `patchMonthlyFinancials` (Task 6).

- [ ] **Step 1: Add the income-tax edit state + save handler**

Update the import line:
```tsx
import { fetchPnl, savePnlOverrides, patchMonthlyFinancials, type PnlReport, type PnlOverrides } from './api'
```
Add state near the other `useState`s in `ProfitLossPage`:
```tsx
  const [taxDraft, setTaxDraft] = useState<string | null>(null)   // null = not editing
  const [taxSaving, setTaxSaving] = useState(false)
```
Add a save handler (place it near `save`):
```tsx
  const saveTax = async () => {
    if (taxDraft === null) return
    setTaxSaving(true)
    try { await patchMonthlyFinancials({ month, incomeTax: Number(taxDraft.replace(/[^0-9]/g, '')) || 0 }); setTaxDraft(null); await load() }
    catch { setErr('Could not save income tax.') } finally { setTaxSaving(false) }
  }
```

- [ ] **Step 2: Render the below-EBITDA panel after the main table**

Immediately after the closing `</div>` of the `{report && ( <div className="overflow-x-auto border rounded-lg"> … </div> )}` MIS table block, add:
```tsx
      {report && report.belowEbitda && report.belowEbitda.length > 0 && (
        <div className="mt-4 max-w-md rounded-lg border border-gray-200 overflow-hidden">
          <div className="px-3 py-2 bg-gray-100 text-[11px] font-bold uppercase tracking-wide text-gray-800">EBITDA → Net Income (company-level)</div>
          <table className="min-w-full text-sm">
            <tbody>
              <tr className="border-b border-gray-200">
                <td className="px-3 py-1.5 font-semibold">EBITDA</td>
                <td className="px-3 py-1.5 text-right tabular-nums font-semibold">{rupees(report.lines.find(l => l.key === 'ebitda')?.combined ?? 0)}</td>
              </tr>
              {report.belowEbitda.map(l => {
                const isSub = l.kind === 'subtotal'
                const editing = l.key === 'income_tax' && taxDraft !== null
                return (
                  <tr key={l.key} className={`border-t border-gray-100 ${isSub ? 'bg-gray-50 font-semibold' : ''} ${l.key === 'net_income' ? 'bg-emerald-50 text-emerald-900' : ''}`}>
                    <td className="px-3 py-1.5">{isSub ? l.label : `− ${l.label}`}
                      {l.editable && !editing && <button onClick={() => setTaxDraft(String(l.amount))} className="ml-2 text-[10px] text-emerald-700 border border-emerald-300 rounded px-1.5 py-0.5">Edit</button>}
                    </td>
                    <td className="px-3 py-1.5 text-right tabular-nums">
                      {editing
                        ? <span className="inline-flex items-center gap-1">
                            <input autoFocus value={taxDraft} inputMode="numeric" onChange={e => setTaxDraft(e.target.value.replace(/[^0-9]/g, ''))} className="w-24 text-right border border-amber-400 bg-amber-50 rounded px-1.5 py-0.5" />
                            <button onClick={saveTax} disabled={taxSaving} className="text-[10px] bg-emerald-700 text-white rounded px-1.5 py-0.5">Save</button>
                            <button onClick={() => setTaxDraft(null)} className="text-[10px] text-gray-400">✕</button>
                          </span>
                        : rupees(l.amount)}
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
          <div className="px-3 py-2 text-[11.5px] leading-snug text-gray-500 border-t border-gray-100 bg-gray-50/30">
            Profit Before Tax is computed. Income tax is entered by hand (business tax is an annual figure your CA computes) — Net Income equals PBT until a tax figure is entered.
          </div>
        </div>
      )}
```

- [ ] **Step 3: Build + commit**

Run: `cd frontend && npm run build`
Expected: green.

```bash
git add frontend/src/reports/ProfitLossPage.tsx
git commit -m "feat(reports): MIS below-EBITDA walk + inline editable income tax"
```

---

### Task 8: Frontend — reconciliation panel on the Cash Flow page

Render the indirect-method bridge below the direct statement, with editable inventory + GST-timing fields and a disclosed residual.

**Files:**
- Modify: `frontend/src/reports/CashFlowStatementPage.tsx`

**Interfaces:**
- Consumes: `rep.reconciliation: Reconciliation` (Task 6), `patchMonthlyFinancials` (Task 6).

- [ ] **Step 1: Add imports + editable state**

Update the import line:
```tsx
import { fetchCashFlow, patchMonthlyFinancials, type CashFlowStatement, type CashSection, type CashSubtotalLine, type ReconciliationLine } from './api'
```
Add state in `CashFlowStatementPage`:
```tsx
  const [editKey, setEditKey] = useState<string | null>(null)   // 'delta_inventory' | 'gst_timing'
  const [editVal, setEditVal] = useState('')
  const [savingRecon, setSavingRecon] = useState(false)
```
Add a save handler (maps the two editable reconciliation lines to MonthlyFinancials fields):
```tsx
  const saveRecon = async (key: string) => {
    setSavingRecon(true)
    try {
      const n = Number(editVal.replace(/[^0-9-]/g, '')) || 0
      // delta_inventory is a DELTA in the UI, but the store holds an absolute month-end value. Editing
      // it here sets THIS month's inventoryValue = prevMonth value + entered delta is NOT knowable
      // client-side; so the field edits the absolute month-end inventory value directly.
      if (key === 'delta_inventory') await patchMonthlyFinancials({ month, inventoryValue: n })
      else if (key === 'gst_timing') await patchMonthlyFinancials({ month, gstTiming: n })
      setEditKey(null); await load()
    } catch { setErr('Could not save.') } finally { setSavingRecon(false) }
  }
```

> **Note for implementer:** the inventory editable field semantics — the reconciliation shows ΔInventory, but the stored value is the absolute month-end `inventoryValue`. To keep the UI honest, label the inventory row's editor "month-end inventory value" (not the delta) so the user enters an absolute figure; the backend computes the delta against the prior month. Adjust the row rendering below accordingly (the editor sets `inventoryValue`, the displayed amount is the computed delta).

- [ ] **Step 2: Render the reconciliation panel**

After the untagged-flags block and before the `accountsMissing` block (inside the `{rep && ( … )}` fragment), add:
```tsx
          {rep.reconciliation && (
            <div className="mb-4 rounded-lg border border-gray-200 overflow-hidden">
              <div className="px-3 py-2 bg-gray-100 text-[11px] font-bold uppercase tracking-wide text-gray-800">Operating cash — indirect (reconciliation)</div>
              <table className="min-w-full text-sm">
                <tbody>
                  {rep.reconciliation.lines.map(l => {
                    const sign = l.kind === 'subtract' ? '−' : l.kind === 'add' ? '+' : ''
                    const isResult = l.kind === 'result'
                    const isResidual = l.key === 'residual'
                    const editing = editKey === l.key
                    // The inventory editor sets the ABSOLUTE month-end value; the row shows the computed delta.
                    const editorLabel = l.key === 'delta_inventory' ? 'month-end inventory ₹' : 'net GST ₹'
                    return (
                      <tr key={l.key} className={`border-t border-gray-100 ${isResult ? 'bg-slate-50 font-semibold border-t-2 border-slate-300' : ''} ${isResidual ? (Math.abs(rep.reconciliation!.residual) > 1 ? 'bg-amber-50 text-amber-900' : 'bg-emerald-50 text-emerald-900') : ''}`}>
                        <td className="px-3 py-1.5">{sign ? `${sign} ` : ''}{l.label}
                          {l.editable && !editing && <button onClick={() => { setEditKey(l.key); setEditVal('') }} className="ml-2 text-[10px] text-emerald-700 border border-emerald-300 rounded px-1.5 py-0.5">Edit</button>}
                        </td>
                        <td className="px-3 py-1.5 text-right tabular-nums">
                          {editing
                            ? <span className="inline-flex items-center gap-1">
                                <input autoFocus placeholder={editorLabel} value={editVal} inputMode="numeric" onChange={e => setEditVal(e.target.value)} className="w-28 text-right border border-amber-400 bg-amber-50 rounded px-1.5 py-0.5" />
                                <button onClick={() => saveRecon(l.key)} disabled={savingRecon} className="text-[10px] bg-emerald-700 text-white rounded px-1.5 py-0.5">Save</button>
                                <button onClick={() => setEditKey(null)} className="text-[10px] text-gray-400">✕</button>
                              </span>
                            : <Signed n={l.kind === 'subtract' ? -l.amount : l.amount} bold={isResult} />}
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
              <div className="px-3 py-2 text-[11.5px] leading-snug text-gray-500 border-t border-gray-100 bg-gray-50/30">
                Reconciles Profit Before Tax to operating cash. ΔReceivables/ΔPayables are computed from the ledger; inventory and GST timing are editable (from your CA / offline figures). Any leftover is the disclosed residual — a large residual points to inventory valuation or line-tagging to check.
                {!rep.reconciliation.inventoryEntered && <span className="text-amber-700"> Inventory not entered for this month or last — its change is 0 and sits in the residual.</span>}
              </div>
            </div>
          )}
```

- [ ] **Step 3: Build + commit**

Run: `cd frontend && npm run build`
Expected: green.

```bash
git add frontend/src/reports/CashFlowStatementPage.tsx
git commit -m "feat(reports): indirect-method reconciliation panel on Cash Flow page"
```

---

## Final verification (after all tasks)

- [ ] **Backend suite:** `cd backend && npx vitest run` — the new files pass; the only failures are the ~4 known pre-existing ones (throughput, ws2-challan, computeJobFillKg, test-reports-routes). If a NEW failure appears, fix before proceeding.
- [ ] **Backend types:** `cd backend && npx tsc --noEmit` — clean.
- [ ] **Frontend build:** `cd frontend && npm run build` — green.
- [ ] **Browser smoke (verifier-ui skill):** log in as plant_manager → Money → Fixed Assets (add an asset, see depreciation/book value) → MIS (below-EBITDA walk shows, edit income tax) → Cash Flow Statement (reconciliation panel shows, edit inventory + GST, residual updates).
- [ ] **Deploy** (from PRIMARY `~/code/mflow` after merge): `gcloud run deploy mflow-api --source . --region asia-south1 --quiet` (backend) + `npm run build && firebase deploy --only hosting:mflow --project mflow-millstory` (frontend, IPv4 NODE_OPTIONS). Then update memory `mflow_financial_reports.md` (Phase B → LIVE) + MEMORY.md index line.
