# Unified Stock Reconciliation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Extend the flour "reconcile to physical count" flow to raw materials, additives/repack, finished goods, and packing materials through one generic engine, bidirectional (write down shrinkage AND book overage) across all five inventory types.

**Architecture:** One reconcile interface + one route pair + one FEFO allocator + one UI panel. Each inventory type gets a thin adapter (`flour`, `raw`, `finished_goods`, `packing`) implementing `plan()`/`commit()`. Book on-hand is already derived by summing each store's ledger/adjustments, so on-hand self-corrects after commit. The live flour service is kept working, extended for overage, and wrapped by the flour adapter.

**Tech Stack:** Express 5 + TypeScript + Mongoose (backend), React 19 + Vite + TS + Tailwind v4 (frontend), Vitest (backend tests auto-globbed from `src/**/test-*.ts`).

**Spec:** `docs/superpowers/specs/2026-08-13-unified-stock-reconciliation.md`

## Global Constraints

- `orgId` from `res.locals.orgId`, `createdBy`/`userId` from `res.locals.uid` — never from `req.body`.
- Explicit field allowlists on all `Model.create()`; no `...req.body` spreads.
- The **new generic** reconcile routes (`/stock/reconcile/:category/*`, Task 6) are **`plant_manager` OR `inventory_manager`** (`hasRole(res, 'plant_manager') || hasRole(res, 'inventory_manager')`). This widened from the original plant_manager-only design after Task 8 was expanded to delete the manual ± adjustment forms (which were reachable by inventory_manager) — see spec Decision 6. The **pre-existing legacy** flour routes (`POST /stock/reconcile`, `POST /stock/reconcile/commit`, already live pre-plan, untouched by Task 2) stay `plant_manager`-only — pure back-compat shim for old cached bundles, never called by the rebuilt frontend.
- **The manual ± adjustment forms are deleted from all four stock pages** (Task 8, expanded per spec Decision 5) — reconcile is strictly more general (`physical = book ± delta` expresses any manual delta), so keeping both is redundant surface area. Backend adjust endpoints stay (other flows may call them); only the frontend forms + their now-dead handlers/state go.
- Ledger reconcile rows use row-kind `reason: 'adjustment'`; the human audit note is `physical reconciliation YYYY-MM-DD`. Flour overage uses `StockAdjustment.reason: 'found_stock'`.
- Errors logged server-side only; opaque codes to client (`reconcile_failed`, `invalid_category`, `item_required`, `invalid_physical`).
- Backend TS: `npx tsc --noEmit` before every commit. Frontend: `npm run build` (`tsc -b && vite build`), NOT `tsc --noEmit`.
- Money/qty rounding: kg to 3 dp via `round3 = n => Math.round(n*1000)/1000`.
- Execute in an isolated worktree (`/feature unified-reconcile`), rebased on `origin/main`. Deploy FE+BE together (old flour routes retained as back-compat, so no hard cutover).

---

### Task 1: Shared reconcile types + FEFO allocator

**Files:**
- Create: `backend/src/services/reconcile/types.ts`
- Create: `backend/src/services/reconcile/allocate.ts`
- Test: `backend/src/services/reconcile/test-allocate.ts`

**Interfaces:**
- Produces: `ReconcileCategory`, `ReconcileWriteOff`, `ReconcileItem`, `ReconcilePlan`, `ReconcileAdapter` (from `types.ts`); `FefoLot`, `allocateShrink(gap, lotsFefo)` (from `allocate.ts`).

- [ ] **Step 1: Write `types.ts`**

```ts
// backend/src/services/reconcile/types.ts
export type ReconcileCategory = 'flour' | 'raw' | 'finished_goods' | 'packing'

export interface ReconcileWriteOff { lotId: string; label: string; qty: number; expired: boolean }
export interface ReconcileItem { itemId: string; label: string; unit: string; bookOnHand: number }

export interface ReconcilePlan {
  category: ReconcileCategory
  itemId: string
  label: string
  unit: string
  bookOnHand: number
  physicalQty: number
  gap: number                       // book − physical; >0 shrink, <0 overage, 0 balanced
  writeOffs: ReconcileWriteOff[]    // FEFO shrink allocation; [] for FG/packing/overage
  correction: number                // signed grouping-level delta not tied to a lot (overage>0, residual-shrink<0)
  residual: number                  // shrink that couldn't tie to a lot (≥0)
  resultingOnHand: number
}

export interface ReconcileAdapter {
  category: ReconcileCategory
  plan(orgId: string, itemId: string, physicalQty: number): Promise<ReconcilePlan>
  commit(orgId: string, itemId: string, physicalQty: number, userId: string): Promise<ReconcilePlan>
}
```

- [ ] **Step 2: Write the failing test for `allocateShrink`**

```ts
// backend/src/services/reconcile/test-allocate.ts
import { test } from 'vitest'
import assert from 'assert'
import { allocateShrink, type FefoLot } from './allocate'

const lot = (lotId: string, remaining: number, expired = false): FefoLot =>
  ({ lotId, label: lotId, remaining, expiresAt: null, expired })

test('allocateShrink: spends the gap oldest-first, never negative', () => {
  const lots = [lot('A', 3000, true), lot('B', 5000)]   // already FEFO-ordered by caller
  const { writeOffs, residual } = allocateShrink(4000, lots)
  assert.deepEqual(writeOffs.map(w => [w.lotId, w.qty]), [['A', 3000], ['B', 1000]])
  assert.equal(residual, 0)
})

test('allocateShrink: gap beyond total lot remaining leaves a residual', () => {
  const { writeOffs, residual } = allocateShrink(9000, [lot('A', 2000)])
  assert.deepEqual(writeOffs.map(w => [w.lotId, w.qty]), [['A', 2000]])
  assert.equal(residual, 7000)
})

test('allocateShrink: zero/negative gap writes nothing', () => {
  assert.deepEqual(allocateShrink(0, [lot('A', 2000)]), { writeOffs: [], residual: 0 })
  assert.deepEqual(allocateShrink(-5, [lot('A', 2000)]), { writeOffs: [], residual: 0 })
})
```

- [ ] **Step 3: Run it — verify it fails**

Run: `cd backend && npx vitest run src/services/reconcile/test-allocate.ts`
Expected: FAIL — `allocate` module not found.

- [ ] **Step 4: Write `allocate.ts`**

```ts
// backend/src/services/reconcile/allocate.ts
import type { ReconcileWriteOff } from './types'

export interface FefoLot { lotId: string; label: string; remaining: number; expiresAt: Date | null; expired: boolean }

const round3 = (n: number) => Math.round(n * 1000) / 1000

// Allocate a positive shrink `gap` across lots ALREADY sorted FEFO (caller's responsibility).
// Never drives a lot negative. Returns per-lot write-offs + the residual the lots couldn't absorb.
export function allocateShrink(gap: number, lotsFefo: FefoLot[]): { writeOffs: ReconcileWriteOff[]; residual: number } {
  const writeOffs: ReconcileWriteOff[] = []
  let need = Math.max(0, gap)
  for (const l of lotsFefo) {
    if (need <= 0.0001) break
    const take = Math.min(Math.max(0, l.remaining), need)
    if (take <= 0.0001) continue
    writeOffs.push({ lotId: l.lotId, label: l.label, qty: round3(take), expired: l.expired })
    need -= take
  }
  return { writeOffs, residual: round3(Math.max(0, need)) }
}
```

- [ ] **Step 5: Run test — verify it passes**

Run: `cd backend && npx vitest run src/services/reconcile/test-allocate.ts`
Expected: PASS (3 tests).

- [ ] **Step 6: Commit**

```bash
git add backend/src/services/reconcile/types.ts backend/src/services/reconcile/allocate.ts backend/src/services/reconcile/test-allocate.ts
git commit -m "feat(reconcile): shared reconcile types + FEFO shrink allocator"
```

---

### Task 2: Flour adapter — extend flour service bidirectional + wrap it

**Files:**
- Modify: `backend/src/services/reconcileStock.ts` (add overage commit + `overage` on plan)
- Create: `backend/src/services/reconcile/flourAdapter.ts`
- Test: `backend/src/services/reconcile/test-flour-adapter.ts`
- Existing regression: `backend/src/test-reconcile-stock.ts`, `backend/src/test-reconcile-routes-contract.ts` must stay green.

**Interfaces:**
- Consumes: `planVarietyReconcile`, `commitVarietyReconcile` (from `../reconcileStock`), `computeStock` (from `../stock`), `ReconcilePlan`/`ReconcileAdapter` (Task 1).
- Produces: `flourAdapter: ReconcileAdapter`.

- [ ] **Step 1: Write the failing test (overage now books StockAdjustment; adapter maps shape)**

```ts
// backend/src/services/reconcile/test-flour-adapter.ts
import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from '../../db'
import ProductConfig from '../../models/ProductConfig'
import ProductionJob from '../../models/ProductionJob'
import SubLot from '../../models/SubLot'
import StockAdjustment from '../../models/StockAdjustment'
import { flourAdapter } from './flourAdapter'

async function seed(orgId: string, physicalHint = 9000) {
  await ProductConfig.create({ orgId, productKey: 'sharbati', productType: 'milled', kgPerDrum: 50, isTest: false, updatedBy: 'qa' } as any)
  const job = await ProductionJob.create({ orgId, product: 'sharbati', productCategory: 'flour', qty: 1, unit: 'kg',
    status: 'in_progress', shortId: 'PROD', grainVariety: 'sharbati', targetUnits: 1, packSizeGrams: 1000, isTest: false,
    productionMode: 'in_house', createdBy: 'qa', deliveryDeadline: new Date(Date.now() + 864e5) } as any)
  await SubLot.create({ orgId, jobId: job._id, index: 1, kg: physicalHint, quality: 'normal', qcPassed: true, createdBy: 'qa',
    expiresAt: new Date(Date.now() + 30 * 864e5) } as any)
}

test('flourAdapter.plan maps to the generic shape (shrink)', async () => {
  await connectDB()
  const orgId = 'fa-shrink'
  await seed(orgId)
  const plan = await flourAdapter.plan(orgId, 'sharbati', 6000)
  assert.equal(plan.category, 'flour')
  assert.equal(plan.itemId, 'sharbati')
  assert.equal(plan.unit, 'kg')
  assert.equal(plan.bookOnHand, 9000)
  assert.equal(plan.gap, 3000)
  assert.equal(plan.writeOffs.length, 1)
  assert.equal(plan.correction, 0)
  assert.equal(plan.resultingOnHand, 6000)
})

test('flourAdapter.commit on OVERAGE books a positive found_stock StockAdjustment', async () => {
  await connectDB()
  const orgId = 'fa-over'
  await seed(orgId)
  const plan = await flourAdapter.commit(orgId, 'sharbati', 11000, 'pm-1')   // physical 11000 > book 9000
  assert.equal(plan.gap, -2000)
  assert.equal(plan.correction, 2000)
  assert.equal(plan.resultingOnHand, 11000)
  const adj = await StockAdjustment.findOne({ orgId, grainVariety: 'sharbati' }).lean() as any
  assert.equal(adj.deltaKg, 2000)
  assert.equal(adj.reason, 'found_stock')
})
```

- [ ] **Step 2: Run it — verify it fails**

Run: `cd backend && npx vitest run src/services/reconcile/test-flour-adapter.ts`
Expected: FAIL — `flourAdapter` not found.

- [ ] **Step 3: Extend `commitVarietyReconcile` for overage**

In `backend/src/services/reconcileStock.ts`, add the import at top:
```ts
import StockAdjustment from '../models/StockAdjustment'
```
Replace the body of `commitVarietyReconcile` (currently lines ~46-56) with:
```ts
export async function commitVarietyReconcile(orgId: string, variety: string, physicalKg: number, userId: string): Promise<ReconcilePlan> {
  const plan = await planVarietyReconcile(orgId, variety, physicalKg)
  const reason = `physical reconciliation ${new Date().toISOString().slice(0, 10)}`
  if (plan.gap > 0) {
    for (const w of plan.writeOffs) {
      await SubLot.findOneAndUpdate(
        { _id: w.subLotId, orgId },
        { $inc: { writeOffKg: w.kg }, $set: { writeOffReason: reason, writeOffBy: userId, writeOffAt: new Date() } },
      )
    }
  } else if (plan.shortfall > 0) {
    // Overage: physical exceeds book → book a positive found-stock adjustment (computeStock sums StockAdjustment).
    await StockAdjustment.create({
      orgId, grainVariety: variety, deltaKg: plan.shortfall, reason: 'found_stock', source: 'reconcile', createdBy: userId,
    })
  }
  return plan
}
```
(Leave `planVarietyReconcile` unchanged — it already reports `shortfall` for overage.)

- [ ] **Step 4: Write `flourAdapter.ts`**

```ts
// backend/src/services/reconcile/flourAdapter.ts
import { planVarietyReconcile, commitVarietyReconcile, type ReconcilePlan as FlourPlan } from '../reconcileStock'
import { computeStock } from '../stock'
import type { ReconcileAdapter, ReconcileItem, ReconcilePlan } from './types'

const round3 = (n: number) => Math.round(n * 1000) / 1000

function mapPlan(p: FlourPlan): ReconcilePlan {
  const overage = p.gap < 0 ? p.shortfall : 0
  return {
    category: 'flour', itemId: p.variety, label: p.variety, unit: 'kg',
    bookOnHand: p.onHand, physicalQty: p.physicalKg, gap: p.gap,
    writeOffs: p.writeOffs.map(w => ({
      lotId: String(w.subLotId), label: `…${String(w.subLotId).slice(-6)}`, qty: w.kg, expired: w.expired,
    })),
    correction: overage, residual: p.residual,
    resultingOnHand: p.gap < 0 ? p.physicalKg : p.resultingOnHand,
  }
}

// Reconcilable flour varieties + book on-hand (used by the frontend flour section to build its picker if needed).
export async function flourItems(orgId: string): Promise<ReconcileItem[]> {
  const stock = await computeStock(orgId)
  return Object.entries(stock).map(([variety, s]) => ({
    itemId: variety, label: variety, unit: 'kg', bookOnHand: round3((s as { onHand: number }).onHand),
  }))
}

export const flourAdapter: ReconcileAdapter = {
  category: 'flour',
  async plan(orgId, itemId, physicalQty) { return mapPlan(await planVarietyReconcile(orgId, itemId, physicalQty)) },
  async commit(orgId, itemId, physicalQty, userId) { return mapPlan(await commitVarietyReconcile(orgId, itemId, physicalQty, userId)) },
}
```

- [ ] **Step 5: Run new test + flour regression**

Run: `cd backend && npx vitest run src/services/reconcile/test-flour-adapter.ts src/test-reconcile-stock.ts src/test-reconcile-routes-contract.ts`
Expected: PASS. (The old commit test asserted no StockAdjustment on overage only if it counted rows — verify the existing tests still pass; the overage path is new behavior and existing tests use shrink or assert `shortfall`, so they remain green.)

- [ ] **Step 6: `tsc` + commit**

```bash
cd backend && npx tsc --noEmit && cd .. && \
git add backend/src/services/reconcileStock.ts backend/src/services/reconcile/flourAdapter.ts backend/src/services/reconcile/test-flour-adapter.ts && \
git commit -m "feat(reconcile): flour overage books found_stock adjustment + flour adapter"
```

---

### Task 3: Raw-material adapter (grain + additive + repack)

**Files:**
- Create: `backend/src/services/reconcile/rawAdapter.ts`
- Test: `backend/src/services/reconcile/test-raw-adapter.ts`

**Interfaces:**
- Consumes: `RawMaterial`, `GrainLot`, `RawMaterialLedger` models; `computeRemainingByLot` (`../rawStock`); `byFefoKey` (`../fefo`); `isExpired` (`../expiry`); `varietyCode`, `assignLotId` (`../shortId`); `allocateShrink`/`FefoLot` (Task 1); `ReconcileAdapter`/`ReconcilePlan` (Task 1).
- Produces: `rawAdapter: ReconcileAdapter`.

**Context — persistence:** raw stock is `RawMaterialLedger` (append-only). Book on-hand(material) = Σ delta over its lots; lot remaining = Σ delta for that lotId. Shrink = negative `adjustment` rows FEFO across lots. Overage/residual = a signed `adjustment` row on the material's seed lot (`GRN-…-000`), mirroring `POST /raw-materials/:id/adjust` (`backend/src/routes/rawMaterials.ts:608-654`). Every `RawMaterialLedger` row REQUIRES a `lotId`.

- [ ] **Step 1: Write the failing test**

```ts
// backend/src/services/reconcile/test-raw-adapter.ts
import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from '../../db'
import RawMaterial from '../../models/RawMaterial'
import GrainLot from '../../models/GrainLot'
import RawMaterialLedger from '../../models/RawMaterialLedger'
import { rawAdapter } from './rawAdapter'

async function seed(orgId: string) {
  const mat = await RawMaterial.create({ orgId, name: 'sharbati wheat', varietyKey: 'sharbati', unit: 'kg', createdBy: 'qa' } as any)
  // Two lots: old (expires sooner) 300, fresh 700 → book 1000.
  await GrainLot.create({ orgId, rawMaterialId: mat._id, lotId: 'GRN-SH-001', qtyReceived: 300, status: 'open',
    receivedBy: 'qa', receivedAt: new Date(Date.now() - 5 * 864e5), expiresAt: new Date(Date.now() + 10 * 864e5) } as any)
  await GrainLot.create({ orgId, rawMaterialId: mat._id, lotId: 'GRN-SH-002', qtyReceived: 700, status: 'open',
    receivedBy: 'qa', receivedAt: new Date(), expiresAt: new Date(Date.now() + 60 * 864e5) } as any)
  await RawMaterialLedger.create({ orgId, rawMaterialId: mat._id, lotId: 'GRN-SH-001', delta: 300, reason: 'receipt', createdBy: 'qa' })
  await RawMaterialLedger.create({ orgId, rawMaterialId: mat._id, lotId: 'GRN-SH-002', delta: 700, reason: 'receipt', createdBy: 'qa' })
  return mat
}

async function onHand(orgId: string, rawMaterialId: string) {
  const rows = await RawMaterialLedger.find({ orgId, rawMaterialId }).select('delta').lean()
  return rows.reduce((s, r) => s + Number(r.delta), 0)
}

test('rawAdapter shrink: writes negative rows FEFO oldest-first, book drops to physical', async () => {
  await connectDB()
  const orgId = 'raw-shrink'
  const mat = await seed(orgId)
  const preview = await rawAdapter.plan(orgId, String(mat._id), 600)   // book 1000 → gap 400
  assert.equal(preview.gap, 400)
  assert.deepEqual(preview.writeOffs.map(w => [w.lotId, w.qty]), [['GRN-SH-001', 300], ['GRN-SH-002', 100]])
  assert.equal(await onHand(orgId, String(mat._id)), 1000, 'preview must not write')
  await rawAdapter.commit(orgId, String(mat._id), 600, 'pm-1')
  assert.equal(await onHand(orgId, String(mat._id)), 600)
})

test('rawAdapter overage: books a positive adjustment on the seed lot', async () => {
  await connectDB()
  const orgId = 'raw-over'
  const mat = await seed(orgId)
  const plan = await rawAdapter.commit(orgId, String(mat._id), 1200, 'pm-1')   // physical 1200 > book 1000
  assert.equal(plan.gap, -200)
  assert.equal(plan.correction, 200)
  assert.equal(await onHand(orgId, String(mat._id)), 1200)
  const seed0 = await GrainLot.findOne({ orgId, rawMaterialId: mat._id, qtyReceived: 0 }).lean() as any
  assert.ok(seed0, 'a seed adjustment lot was minted')
})
```

- [ ] **Step 2: Run it — verify it fails**

Run: `cd backend && npx vitest run src/services/reconcile/test-raw-adapter.ts`
Expected: FAIL — `rawAdapter` not found.

- [ ] **Step 3: Write `rawAdapter.ts`**

```ts
// backend/src/services/reconcile/rawAdapter.ts
import RawMaterial from '../../models/RawMaterial'
import GrainLot from '../../models/GrainLot'
import RawMaterialLedger from '../../models/RawMaterialLedger'
import { byFefoKey } from '../fefo'
import { isExpired } from '../expiry'
import { varietyCode, assignLotId } from '../shortId'
import { allocateShrink, type FefoLot } from './allocate'
import type { ReconcileAdapter, ReconcilePlan } from './types'

const round3 = (n: number) => Math.round(n * 1000) / 1000

async function bookOnHand(orgId: string, rawMaterialId: string): Promise<number> {
  const rows = await RawMaterialLedger.find({ orgId, rawMaterialId }).select('delta').lean()
  return rows.reduce((s, r) => s + Number(r.delta), 0)
}

// The material's lots with positive remaining, sorted FEFO (soonest-expiry / oldest first).
async function lotsFefo(orgId: string, rawMaterialId: string): Promise<FefoLot[]> {
  const lots = await GrainLot.find({ orgId, rawMaterialId }).select('lotId expiresAt createdAt').lean()
  const ledger = await RawMaterialLedger.find({ orgId, rawMaterialId }).select('lotId delta').lean()
  const remaining: Record<string, number> = {}
  for (const r of ledger) remaining[String(r.lotId)] = (remaining[String(r.lotId)] ?? 0) + Number(r.delta)
  const now = new Date()
  return lots
    .map(l => ({ _id: String(l.lotId), lotId: String(l.lotId), expiresAt: (l.expiresAt as Date) ?? null,
      createdAt: l.createdAt as Date, remaining: remaining[String(l.lotId)] ?? 0 }))
    .filter(l => l.remaining > 0.0001)
    .sort(byFefoKey)
    .map(l => ({ lotId: l.lotId, label: l.lotId, remaining: l.remaining, expiresAt: l.expiresAt, expired: isExpired(l.expiresAt, now) }))
}

// Find or mint the material's seed adjustment lot (qtyReceived:0), mirroring POST /raw-materials/:id/adjust.
async function ensureSeedLot(orgId: string, rawMaterialId: string, userId: string): Promise<string> {
  const existing = await GrainLot.findOne({ orgId, rawMaterialId, qtyReceived: 0 })
  if (existing) return existing.get('lotId') as string
  const mat = await RawMaterial.findOne({ _id: rawMaterialId, orgId }).select('varietyKey').lean() as { varietyKey?: string } | null
  const seedId = `GRN-${varietyCode(mat?.varietyKey)}-000`
  const clash = await GrainLot.findOne({ orgId, lotId: seedId }).lean()
  const newLotId = clash ? await assignLotId(orgId, mat?.varietyKey) : seedId
  const lot = await GrainLot.create({ orgId, rawMaterialId, lotId: newLotId, qtyReceived: 0, status: 'open',
    receivedBy: userId, receivedAt: new Date() })
  return lot.get('lotId') as string
}

async function buildPlan(orgId: string, itemId: string, physicalQty: number): Promise<ReconcilePlan> {
  const mat = await RawMaterial.findOne({ _id: itemId, orgId }).select('name unit').lean() as { name?: string; unit?: string } | null
  const label = mat?.name ?? 'material'; const unit = mat?.unit ?? 'kg'
  const book = await bookOnHand(orgId, itemId)
  const gap = round3(book - physicalQty)
  if (gap > 0) {
    const { writeOffs, residual } = allocateShrink(gap, await lotsFefo(orgId, itemId))
    return { category: 'raw', itemId, label, unit, bookOnHand: round3(book), physicalQty: round3(physicalQty),
      gap, writeOffs, correction: residual > 0 ? -residual : 0, residual, resultingOnHand: round3(physicalQty + residual) }
  }
  const overage = gap < 0 ? -gap : 0
  return { category: 'raw', itemId, label, unit, bookOnHand: round3(book), physicalQty: round3(physicalQty),
    gap, writeOffs: [], correction: round3(overage), residual: 0, resultingOnHand: round3(physicalQty) }
}

export const rawAdapter: ReconcileAdapter = {
  category: 'raw',
  async plan(orgId, itemId, physicalQty) { return buildPlan(orgId, itemId, physicalQty) },
  async commit(orgId, itemId, physicalQty, userId) {
    const plan = await buildPlan(orgId, itemId, physicalQty)
    const note = `physical reconciliation ${new Date().toISOString().slice(0, 10)}`
    for (const w of plan.writeOffs) {
      await RawMaterialLedger.create({ orgId, rawMaterialId: itemId, lotId: w.lotId, delta: -w.qty,
        reason: 'adjustment', note, createdBy: userId })
    }
    if (plan.correction !== 0) {
      const lotId = await ensureSeedLot(orgId, itemId, userId)
      await RawMaterialLedger.create({ orgId, rawMaterialId: itemId, lotId, delta: plan.correction,
        reason: 'adjustment', note, createdBy: userId })
    }
    return plan
  },
}
```

- [ ] **Step 4: Run test — verify it passes**

Run: `cd backend && npx vitest run src/services/reconcile/test-raw-adapter.ts`
Expected: PASS (2 tests).

- [ ] **Step 5: `tsc` + commit**

```bash
cd backend && npx tsc --noEmit && cd .. && \
git add backend/src/services/reconcile/rawAdapter.ts backend/src/services/reconcile/test-raw-adapter.ts && \
git commit -m "feat(reconcile): raw-material adapter (FEFO shrink + seed-lot overage)"
```

---

### Task 4: Finished-goods adapter (per-lot, single row)

**Files:**
- Create: `backend/src/services/reconcile/finishedGoodsAdapter.ts`
- Test: `backend/src/services/reconcile/test-fg-adapter.ts`

**Interfaces:**
- Consumes: `FinishedGoodsLot`, `FinishedGoodsLedger` models; `ReconcileAdapter`/`ReconcilePlan` (Task 1).
- Produces: `finishedGoodsAdapter: ReconcileAdapter`.

**Context:** FG is lot-based; each lot is a batch. `itemId` = FG lot `_id`. Book on-hand(lot) = Σ ledger delta for that lotId. No FEFO (single lot) — the whole gap is one signed `adjustment` ledger row (`correction = −gap`; shrink→negative, overage→positive). `FinishedGoodsLedger.reason` enum includes `'adjustment'`; store the audit string in `adjustReason`.

- [ ] **Step 1: Write the failing test**

```ts
// backend/src/services/reconcile/test-fg-adapter.ts
import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from '../../db'
import FinishedGoodsLot from '../../models/FinishedGoodsLot'
import FinishedGoodsLedger from '../../models/FinishedGoodsLedger'
import { finishedGoodsAdapter } from './finishedGoodsAdapter'

async function seed(orgId: string) {
  const lot = await FinishedGoodsLot.create({ orgId, source: 'white_label', clientSku: 'SKU1', productLabel: 'Ragi 1kg',
    producedQty: 100, batchCode: 'B1', createdBy: 'qa' } as any)
  await FinishedGoodsLedger.create({ orgId, lotId: lot._id, delta: 100, reason: 'received', createdBy: 'qa' })
  return lot
}
async function onHand(orgId: string, lotId: string) {
  const rows = await FinishedGoodsLedger.find({ orgId, lotId }).select('delta').lean()
  return rows.reduce((s, r) => s + Number(r.delta), 0)
}

test('fgAdapter shrink: single negative adjustment row', async () => {
  await connectDB()
  const orgId = 'fg-shrink'
  const lot = await seed(orgId)
  const plan = await finishedGoodsAdapter.plan(orgId, String(lot._id), 90)   // book 100 → gap 10
  assert.equal(plan.gap, 10)
  assert.equal(plan.writeOffs.length, 0)
  assert.equal(plan.correction, -10)
  assert.equal(await onHand(orgId, String(lot._id)), 100, 'preview must not write')
  await finishedGoodsAdapter.commit(orgId, String(lot._id), 90, 'pm-1')
  assert.equal(await onHand(orgId, String(lot._id)), 90)
})

test('fgAdapter overage: single positive adjustment row', async () => {
  await connectDB()
  const orgId = 'fg-over'
  const lot = await seed(orgId)
  await finishedGoodsAdapter.commit(orgId, String(lot._id), 130, 'pm-1')   // physical 130 > book 100
  assert.equal(await onHand(orgId, String(lot._id)), 130)
})
```

- [ ] **Step 2: Run it — verify it fails**

Run: `cd backend && npx vitest run src/services/reconcile/test-fg-adapter.ts`
Expected: FAIL — `finishedGoodsAdapter` not found.

- [ ] **Step 3: Write `finishedGoodsAdapter.ts`**

```ts
// backend/src/services/reconcile/finishedGoodsAdapter.ts
import FinishedGoodsLot from '../../models/FinishedGoodsLot'
import FinishedGoodsLedger from '../../models/FinishedGoodsLedger'
import type { ReconcileAdapter, ReconcilePlan } from './types'

const round3 = (n: number) => Math.round(n * 1000) / 1000

async function buildPlan(orgId: string, itemId: string): Promise<{ plan: (physicalQty: number) => ReconcilePlan; jobId: unknown }> {
  const lot = await FinishedGoodsLot.findOne({ _id: itemId, orgId }).select('productLabel clientSku batchCode jobId').lean() as
    { productLabel?: string; clientSku?: string; batchCode?: string; jobId?: unknown } | null
  const rows = await FinishedGoodsLedger.find({ orgId, lotId: itemId }).select('delta').lean()
  const book = rows.reduce((s, r) => s + Number(r.delta), 0)
  const label = lot ? `${lot.productLabel ?? lot.clientSku ?? 'FG'}${lot.batchCode ? ` · ${lot.batchCode}` : ''}` : 'FG lot'
  const plan = (physicalQty: number): ReconcilePlan => {
    const gap = round3(book - physicalQty)
    return { category: 'finished_goods', itemId, label, unit: 'units', bookOnHand: round3(book),
      physicalQty: round3(physicalQty), gap, writeOffs: [], correction: round3(-gap), residual: 0,
      resultingOnHand: round3(physicalQty) }
  }
  return { plan, jobId: lot?.jobId }
}

export const finishedGoodsAdapter: ReconcileAdapter = {
  category: 'finished_goods',
  async plan(orgId, itemId, physicalQty) { return (await buildPlan(orgId, itemId)).plan(physicalQty) },
  async commit(orgId, itemId, physicalQty, userId) {
    const { plan: mk, jobId } = await buildPlan(orgId, itemId)
    const plan = mk(physicalQty)
    if (plan.correction !== 0) {
      await FinishedGoodsLedger.create({ orgId, lotId: itemId, jobId, delta: plan.correction, reason: 'adjustment',
        adjustReason: `physical reconciliation ${new Date().toISOString().slice(0, 10)}`, createdBy: userId })
    }
    return plan
  },
}
```

- [ ] **Step 4: Run test — verify it passes**

Run: `cd backend && npx vitest run src/services/reconcile/test-fg-adapter.ts`
Expected: PASS (2 tests).

- [ ] **Step 5: `tsc` + commit**

```bash
cd backend && npx tsc --noEmit && cd .. && \
git add backend/src/services/reconcile/finishedGoodsAdapter.ts backend/src/services/reconcile/test-fg-adapter.ts && \
git commit -m "feat(reconcile): finished-goods adapter (per-lot signed correction)"
```

---

### Task 5: Packing-material adapter (per-material, single row, no lots)

**Files:**
- Create: `backend/src/services/reconcile/packingAdapter.ts`
- Test: `backend/src/services/reconcile/test-packing-adapter.ts`

**Interfaces:**
- Consumes: `PackingMaterial`, `MaterialLedger` models; `ReconcileAdapter`/`ReconcilePlan` (Task 1).
- Produces: `packingAdapter: ReconcileAdapter`.

**Context:** Packing is `MaterialLedger` (append-only, **material-level, no lots**). `itemId` = `materialId`. Book on-hand = Σ delta. No FEFO — one signed `adjustment` `MaterialLedger` row (`correction = −gap`).

- [ ] **Step 1: Write the failing test**

```ts
// backend/src/services/reconcile/test-packing-adapter.ts
import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from '../../db'
import PackingMaterial from '../../models/PackingMaterial'
import MaterialLedger from '../../models/MaterialLedger'
import { packingAdapter } from './packingAdapter'

async function seed(orgId: string) {
  const mat = await PackingMaterial.create({ orgId, name: 'Ragi 1kg pouch', category: 'blank_pouch', unit: 'pcs',
    createdBy: 'qa' } as any)
  await MaterialLedger.create({ orgId, materialId: mat._id, delta: 5000, reason: 'receipt', createdBy: 'qa' })
  return mat
}
async function onHand(orgId: string, materialId: string) {
  const rows = await MaterialLedger.find({ orgId, materialId }).select('delta').lean()
  return rows.reduce((s, r) => s + Number(r.delta), 0)
}

test('packingAdapter shrink: single negative adjustment row', async () => {
  await connectDB()
  const orgId = 'pk-shrink'
  const mat = await seed(orgId)
  const plan = await packingAdapter.plan(orgId, String(mat._id), 4800)   // book 5000 → gap 200
  assert.equal(plan.gap, 200)
  assert.equal(plan.correction, -200)
  assert.equal(await onHand(orgId, String(mat._id)), 5000, 'preview must not write')
  await packingAdapter.commit(orgId, String(mat._id), 4800, 'pm-1')
  assert.equal(await onHand(orgId, String(mat._id)), 4800)
})

test('packingAdapter overage: single positive adjustment row', async () => {
  await connectDB()
  const orgId = 'pk-over'
  const mat = await seed(orgId)
  await packingAdapter.commit(orgId, String(mat._id), 5200, 'pm-1')
  assert.equal(await onHand(orgId, String(mat._id)), 5200)
})
```

- [ ] **Step 2: Run it — verify it fails**

Run: `cd backend && npx vitest run src/services/reconcile/test-packing-adapter.ts`
Expected: FAIL — `packingAdapter` not found.

- [ ] **Step 3: Write `packingAdapter.ts`**

```ts
// backend/src/services/reconcile/packingAdapter.ts
import PackingMaterial from '../../models/PackingMaterial'
import MaterialLedger from '../../models/MaterialLedger'
import type { ReconcileAdapter, ReconcilePlan } from './types'

const round3 = (n: number) => Math.round(n * 1000) / 1000

async function buildPlan(orgId: string, itemId: string, physicalQty: number): Promise<ReconcilePlan> {
  const mat = await PackingMaterial.findOne({ _id: itemId, orgId }).select('name unit').lean() as
    { name?: string; unit?: string } | null
  const rows = await MaterialLedger.find({ orgId, materialId: itemId }).select('delta').lean()
  const book = rows.reduce((s, r) => s + Number(r.delta), 0)
  const gap = round3(book - physicalQty)
  return { category: 'packing', itemId, label: mat?.name ?? 'material', unit: mat?.unit ?? 'pcs',
    bookOnHand: round3(book), physicalQty: round3(physicalQty), gap, writeOffs: [], correction: round3(-gap),
    residual: 0, resultingOnHand: round3(physicalQty) }
}

export const packingAdapter: ReconcileAdapter = {
  category: 'packing',
  async plan(orgId, itemId, physicalQty) { return buildPlan(orgId, itemId, physicalQty) },
  async commit(orgId, itemId, physicalQty, userId) {
    const plan = await buildPlan(orgId, itemId, physicalQty)
    if (plan.correction !== 0) {
      await MaterialLedger.create({ orgId, materialId: itemId, delta: plan.correction, reason: 'adjustment',
        note: `physical reconciliation ${new Date().toISOString().slice(0, 10)}`, createdBy: userId })
    }
    return plan
  },
}
```

- [ ] **Step 4: Run test — verify it passes**

Run: `cd backend && npx vitest run src/services/reconcile/test-packing-adapter.ts`
Expected: PASS (2 tests).

- [ ] **Step 5: `tsc` + commit**

```bash
cd backend && npx tsc --noEmit && cd .. && \
git add backend/src/services/reconcile/packingAdapter.ts backend/src/services/reconcile/test-packing-adapter.ts && \
git commit -m "feat(reconcile): packing-material adapter (material-level signed correction)"
```

---

### Task 6: Registry + generic reconcile routes + contract test

**Files:**
- Create: `backend/src/services/reconcile/index.ts`
- Modify: `backend/src/routes/stock.ts` (add generic `/reconcile/:category/preview` + `/commit`; keep existing flour `/reconcile[/commit]` untouched)
- Test: `backend/src/test-reconcile-generic-routes.ts`

**Interfaces:**
- Consumes: `flourAdapter`, `rawAdapter`, `finishedGoodsAdapter`, `packingAdapter` (Tasks 2–5).
- Produces: `reconcileAdapter(category): ReconcileAdapter | null`; routes `POST /api/stock/reconcile/:category/preview`, `POST /api/stock/reconcile/:category/commit`.

- [ ] **Step 1: Write `index.ts` (registry)**

```ts
// backend/src/services/reconcile/index.ts
import type { ReconcileAdapter, ReconcileCategory } from './types'
import { flourAdapter } from './flourAdapter'
import { rawAdapter } from './rawAdapter'
import { finishedGoodsAdapter } from './finishedGoodsAdapter'
import { packingAdapter } from './packingAdapter'

const ADAPTERS: Record<ReconcileCategory, ReconcileAdapter> = {
  flour: flourAdapter, raw: rawAdapter, finished_goods: finishedGoodsAdapter, packing: packingAdapter,
}

export function reconcileAdapter(category: string): ReconcileAdapter | null {
  return (ADAPTERS as Record<string, ReconcileAdapter>)[category] ?? null
}

export type { ReconcilePlan, ReconcileItem, ReconcileCategory } from './types'
```

- [ ] **Step 2: Write the failing contract test**

```ts
// backend/src/test-reconcile-generic-routes.ts
import { beforeAll, describe, expect, it } from 'vitest'
import { connectDB } from './db'
import PackingMaterial from './models/PackingMaterial'
import MaterialLedger from './models/MaterialLedger'
import { as, expectDenied } from './test/http'

const ORG = 'rec-generic'
const pm = { roles: ['plant_manager'], orgId: ORG, uid: 'pm-1' }
const inv = { roles: ['inventory_manager'], orgId: ORG, uid: 'inv-1' }
const sup = { roles: ['supervisor'], orgId: ORG, uid: 'sup-1' }

async function seedPacking() {
  const mat = await PackingMaterial.create({ orgId: ORG, name: 'pouch', category: 'blank_pouch', unit: 'pcs', createdBy: 'qa' } as any)
  await MaterialLedger.create({ orgId: ORG, materialId: mat._id, delta: 5000, reason: 'receipt', createdBy: 'qa' })
  return mat
}

beforeAll(async () => { await connectDB() })

describe('generic reconcile routes — auth + contract', () => {
  it('rejects a supervisor from previewing (403)', async () => {
    const mat = await seedPacking()
    const res = await as(sup).post('/api/stock/reconcile/packing/preview').send({ itemId: String(mat._id), physicalQty: 4800 })
    expectDenied(res, [403])
  })

  it('allows inventory_manager to preview (matches the deleted manual-adjust forms it replaces)', async () => {
    const mat = await seedPacking()
    const res = await as(inv).post('/api/stock/reconcile/packing/preview').send({ itemId: String(mat._id), physicalQty: 4800 })
    expect(res.status).toBe(200)
  })

  it('400s an unknown category', async () => {
    const res = await as(pm).post('/api/stock/reconcile/widgets/preview').send({ itemId: 'x', physicalQty: 1 })
    expect(res.status).toBe(400)
    expect(res.body.error).toBe('invalid_category')
  })

  it('400s a negative physical count', async () => {
    const mat = await seedPacking()
    const res = await as(pm).post('/api/stock/reconcile/packing/preview').send({ itemId: String(mat._id), physicalQty: -1 })
    expect(res.status).toBe(400)
    expect(res.body.error).toBe('invalid_physical')
  })

  it('previews without writing, then commit applies', async () => {
    const mat = await seedPacking()
    const preview = await as(pm).post('/api/stock/reconcile/packing/preview').send({ itemId: String(mat._id), physicalQty: 4800 })
    expect(preview.status).toBe(200)
    expect(preview.body.gap).toBe(200)
    expect(preview.body.correction).toBe(-200)
    let rows = await MaterialLedger.find({ orgId: ORG, materialId: mat._id }).lean()
    expect(rows.length).toBe(1)   // preview wrote nothing
    const commit = await as(pm).post('/api/stock/reconcile/packing/commit').send({ itemId: String(mat._id), physicalQty: 4800 })
    expect(commit.status).toBe(200)
    rows = await MaterialLedger.find({ orgId: ORG, materialId: mat._id }).lean()
    expect(rows.length).toBe(2)   // one adjustment row appended
  })
})
```

- [ ] **Step 3: Run it — verify it fails**

Run: `cd backend && npx vitest run src/test-reconcile-generic-routes.ts`
Expected: FAIL — routes 404 (not yet added).

- [ ] **Step 4: Add the generic routes to `stock.ts`**

At the top of `backend/src/routes/stock.ts`, add the import:
```ts
import { reconcileAdapter } from '../services/reconcile'
```
Immediately BEFORE `export default router` (after the existing `/reconcile/commit` route), add:
```ts
// Generic physical-count reconciliation across inventory types (flour|raw|finished_goods|packing).
// plant_manager or inventory_manager. Body: { itemId, physicalQty }. Preview is a dry-run; commit applies.
const RECONCILE_ROLES = ['plant_manager', 'inventory_manager']
function reconcileBody(req: import('express').Request):
  { itemId: string; physicalQty: number; adapter: ReturnType<typeof reconcileAdapter> } | { error: string } {
  const adapter = reconcileAdapter(String(req.params.category))
  if (!adapter) return { error: 'invalid_category' }
  const itemId = String(req.body?.itemId ?? '').trim()
  const physicalQty = Number(req.body?.physicalQty)
  if (!itemId) return { error: 'item_required' }
  if (!Number.isFinite(physicalQty) || physicalQty < 0) return { error: 'invalid_physical' }
  return { itemId, physicalQty, adapter }
}

router.post('/reconcile/:category/preview', requireAuth, async (req, res) => {
  if (!RECONCILE_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  const p = reconcileBody(req)
  if ('error' in p) return res.status(400).json({ error: p.error })
  try {
    res.json(await p.adapter!.plan(res.locals.orgId, p.itemId, p.physicalQty))
  } catch (err) { console.error('[reconcile preview]', req.params.category, err); res.status(400).json({ error: 'reconcile_failed' }) }
})

router.post('/reconcile/:category/commit', requireAuth, async (req, res) => {
  if (!RECONCILE_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  const p = reconcileBody(req)
  if ('error' in p) return res.status(400).json({ error: p.error })
  try {
    res.json(await p.adapter!.commit(res.locals.orgId, p.itemId, p.physicalQty, res.locals.uid))
  } catch (err) { console.error('[reconcile commit]', req.params.category, err); res.status(400).json({ error: 'reconcile_failed' }) }
})
```

**Route-order note:** Express matches `/reconcile` and `/reconcile/commit` (the existing flour routes) before `/reconcile/:category/*` only if they are declared first. They already are (lines 234-262). Confirm the new `:category` routes are declared AFTER them so `/reconcile/commit` is not shadowed by `:category = 'commit'`. (It isn't — `/reconcile/commit` has no `/preview|/commit` suffix, so the paths don't collide, but keep declaration order: flour routes first, generic second.)

- [ ] **Step 5: Run test — verify it passes**

Run: `cd backend && npx vitest run src/test-reconcile-generic-routes.ts`
Expected: PASS (5 tests).

- [ ] **Step 6: `tsc` + full reconcile suite + commit**

```bash
cd backend && npx tsc --noEmit && npx vitest run src/services/reconcile src/test-reconcile-stock.ts src/test-reconcile-routes-contract.ts src/test-reconcile-generic-routes.ts && cd .. && \
git add backend/src/services/reconcile/index.ts backend/src/routes/stock.ts backend/src/test-reconcile-generic-routes.ts && \
git commit -m "feat(reconcile): registry + generic /reconcile/:category preview+commit routes"
```

---

### Task 7: Frontend generic reconcile API + `ReconcilePanel`

**Files:**
- Create: `frontend/src/stock/reconcile.ts` (API + types)
- Create: `frontend/src/stock/ReconcilePanel.tsx` (generalised panel)

**Interfaces:**
- Consumes: `apiPost` (`../api/client`).
- Produces: `ReconcileCategory`, `ReconcileItem`, `ReconcilePlan` types; `reconcilePreview`, `reconcileCommit`; `<ReconcilePanel category title items onDone />`.

**Verification:** frontend has no unit-test harness — verify with `npm run build` (`tsc -b && vite build`) and, at the end, the `verifier-ui` skill.

- [ ] **Step 1: Write `reconcile.ts`**

```ts
// frontend/src/stock/reconcile.ts
import { apiPost } from '../api/client'

export type ReconcileCategory = 'flour' | 'raw' | 'finished_goods' | 'packing'

export interface ReconcileItem { itemId: string; label: string; unit: string; bookOnHand: number }
export interface ReconcileWriteOff { lotId: string; label: string; qty: number; expired: boolean }
export interface ReconcilePlan {
  category: ReconcileCategory
  itemId: string
  label: string
  unit: string
  bookOnHand: number
  physicalQty: number
  gap: number
  writeOffs: ReconcileWriteOff[]
  correction: number
  residual: number
  resultingOnHand: number
}

export const reconcilePreview = (category: ReconcileCategory, itemId: string, physicalQty: number) =>
  apiPost<ReconcilePlan>(`/stock/reconcile/${category}/preview`, { itemId, physicalQty })
export const reconcileCommit = (category: ReconcileCategory, itemId: string, physicalQty: number) =>
  apiPost<ReconcilePlan>(`/stock/reconcile/${category}/commit`, { itemId, physicalQty })
```

- [ ] **Step 2: Write `ReconcilePanel.tsx`**

```tsx
// frontend/src/stock/ReconcilePanel.tsx
import { useState } from 'react'
import {
  reconcilePreview, reconcileCommit,
  type ReconcileCategory, type ReconcileItem, type ReconcilePlan,
} from './reconcile'

const n1 = (n: number) => (Math.round(n * 10) / 10).toLocaleString()

// Bidirectional physical-count truth-up across inventory types. Preview the plan, then a separate explicit
// Commit applies it. Nothing writes until Commit. Shrinkage shows a per-lot FEFO write-down (flour/raw) or a
// single correction (finished_goods/packing); overage shows a single positive correction.
export function ReconcilePanel(
  { category, title, items, onDone }:
  { category: ReconcileCategory; title: string; items: ReconcileItem[]; onDone: () => void },
) {
  const [itemId, setItemId] = useState('')
  const [physical, setPhysical] = useState('')
  const [plan, setPlan] = useState<ReconcilePlan | null>(null)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const [ok, setOk] = useState<string | null>(null)
  const unit = items.find(i => i.itemId === itemId)?.unit ?? ''

  const preview = async () => {
    setErr(null); setOk(null); setPlan(null)
    const q = Number(physical)
    if (!itemId || !Number.isFinite(q) || q < 0) { setErr('Pick an item and a physical count (≥ 0).'); return }
    try { setPlan(await reconcilePreview(category, itemId, q)) }
    catch { setErr("Couldn't preview — check your permissions.") }
  }
  const commit = async () => {
    if (!plan || busy) return
    setErr(null); setBusy(true)
    try {
      await reconcileCommit(category, plan.itemId, plan.physicalQty)
      const verb = plan.gap > 0 ? 'Wrote down' : plan.gap < 0 ? 'Added' : 'Reconciled'
      setOk(`${verb} ${n1(Math.abs(plan.gap))} ${plan.unit} of ${plan.label}. On-hand is now ${n1(plan.resultingOnHand)} ${plan.unit}.`)
      setPlan(null); setPhysical(''); onDone()
    }
    catch { setErr("Couldn't commit — check your permissions.") }
    finally { setBusy(false) }
  }

  return (
    <div className="bg-white rounded-lg p-4 shadow-sm space-y-2">
      <p className="font-semibold text-sm">{title}</p>
      <p className="text-xs text-gray-500">Count the physical stock, enter it, and truth the book to it. Shrinkage writes down oldest lots first; a higher count books the extra as found stock.</p>
      <div className="flex gap-2">
        <select value={itemId} onChange={e => { setItemId(e.target.value); setPlan(null) }} className="flex-1 border border-gray-200 rounded-lg px-3 py-2 text-sm">
          <option value="">Select item…</option>
          {items.map(i => <option key={i.itemId} value={i.itemId}>{i.label} (on hand {n1(i.bookOnHand)} {i.unit})</option>)}
        </select>
        <input type="number" value={physical} onChange={e => { setPhysical(e.target.value); setPlan(null) }} placeholder={`physical ${unit || 'qty'}`} className="w-32 border border-gray-200 rounded-lg px-3 py-2 text-sm" />
        <button onClick={preview} className="bg-gray-200 rounded-lg px-3 py-2 text-sm font-semibold">Preview</button>
      </div>
      {err && <p className="text-xs text-red-600">{err}</p>}
      {ok && <p className="text-xs text-green-700 bg-green-50 border border-green-200 rounded-lg px-2 py-1.5">✓ {ok}</p>}
      {plan && (
        <div className="border border-gray-200 rounded-lg p-3 text-sm space-y-1">
          <div className="flex justify-between"><span>Book on-hand</span><span className="tabular-nums">{n1(plan.bookOnHand)} {plan.unit}</span></div>
          <div className="flex justify-between"><span>Physical count</span><span className="tabular-nums">{n1(plan.physicalQty)} {plan.unit}</span></div>
          {plan.gap > 0 && plan.writeOffs.length > 0 && (
            <>
              <p className="text-xs text-gray-500 pt-1">Writing off {n1(plan.gap)} {plan.unit} from {plan.writeOffs.length} lot(s), oldest first:</p>
              {plan.writeOffs.map(w => (
                <div key={w.lotId} className="flex justify-between text-xs text-gray-600">
                  <span>Lot {w.label}{w.expired ? ' (expired)' : ''}</span>
                  <span className="tabular-nums">−{n1(w.qty)} {plan.unit}</span>
                </div>
              ))}
              {plan.residual > 0 && <p className="text-xs text-amber-600">{n1(plan.residual)} {plan.unit} couldn't be tied to a lot (adjust manually).</p>}
            </>
          )}
          {plan.gap > 0 && plan.writeOffs.length === 0 && (
            <p className="text-xs text-gray-500 pt-1">Writing down {n1(plan.gap)} {plan.unit}.</p>
          )}
          {plan.gap < 0 && (
            <p className="text-xs text-gray-500 pt-1">Physical is {n1(-plan.gap)} {plan.unit} above book — booking the extra as found stock.</p>
          )}
          {plan.gap === 0 && <p className="text-xs text-gray-500 pt-1">Book matches physical. Nothing to change.</p>}
          <div className="flex justify-between font-semibold pt-1"><span>Resulting on-hand</span><span className="tabular-nums">{n1(plan.resultingOnHand)} {plan.unit}</span></div>
          {plan.gap !== 0 && (
            <button onClick={commit} disabled={busy} className="w-full bg-gray-900 text-white rounded-lg py-2.5 text-sm font-semibold mt-1 disabled:opacity-50">{busy ? 'Committing…' : (plan.gap > 0 ? 'Commit write-down' : 'Commit found stock')}</button>
          )}
        </div>
      )}
    </div>
  )
}
```

- [ ] **Step 3: Build**

Run: `cd frontend && npm run build`
Expected: build succeeds (new files compile; not yet imported anywhere).

- [ ] **Step 4: Commit**

```bash
git add frontend/src/stock/reconcile.ts frontend/src/stock/ReconcilePanel.tsx
git commit -m "feat(reconcile): generic frontend reconcile API + ReconcilePanel"
```

---

### Task 8: Replace the manual ± adjustment forms with `ReconcilePanel` on all four pages

**Scope note (post-planning change):** reconcile is strictly more general than a manual signed delta — any delta is expressible as `physical = book ± delta` — so this task **deletes** each page's manual ± adjustment form (JSX, handler, and now-dead state/imports) and puts `ReconcilePanel` in its place, rather than adding the panel alongside the old form. The route role gate was widened to `plant_manager` OR `inventory_manager` (Task 6) specifically so this deletion doesn't strip inventory_manager of stock-correction ability. **Backend adjust endpoints are NOT touched** — only the frontend forms and their call sites go; the routes stay for any other caller.

**Files:**
- Modify: `frontend/src/stock/StockView.tsx` (flour section: replace old flour panel + its manual adjust form with generic `category="flour"` panel; Repack + Additives sections: replace `MaterialAdjustForm` with `category="raw"` panels, keep `MaterialList` — that's read-only display, not a form)
- Modify: `frontend/src/rawmaterials/RawMaterialsStockPage.tsx` (replace the manual adjust form with `category="raw"` panel for grain)
- Modify: `frontend/src/finishedgoods/FinishedGoodsStockPage.tsx` (replace the manual adjust form with `category="finished_goods"` panel)
- Modify: `frontend/src/materials/MaterialsView.tsx` (replace the "Update stock" form with `category="packing"` panel)

**Interfaces:**
- Consumes: `<ReconcilePanel>` + `ReconcileItem` (Task 7). Each parent maps its already-loaded rows to `ReconcileItem[]` (`{ itemId, label, unit, bookOnHand }`).

**Context — item mapping per page:**
- **flour** (StockView milled section): `items = (data.knownVarieties ?? varieties).map(v => ({ itemId: v, label: v, unit: 'kg', bookOnHand: <onHand for v> }))`. Use the per-variety on-hand already rendered in the milled cards; if only the variety name is handy, `bookOnHand` can be `0` (the panel refetches book on preview) — but prefer the real number from the milled-card data.
- **raw grain** (RawMaterialsStockPage): `items = materials.map(m => ({ itemId: m._id, label: m.name, unit: m.unit ?? 'kg', bookOnHand: m.onHand }))`.
- **additives / repack** (StockView sections 2/3): `items = additiveMats.map(...)` and `repackMats.map(...)` — same shape as raw.
- **finished goods** (FinishedGoodsStockPage): `items = items.filter(i => i.onHand > 0).map(l => ({ itemId: l._id, label: \`${l.productLabel} · ${l.batchCode ?? ''}\`, unit: 'units', bookOnHand: l.onHand }))`.
- **packing** (MaterialsView): `items = items.map(m => ({ itemId: m._id, label: m.name, unit: m.unit ?? 'pcs', bookOnHand: m.onHand }))`.

**Before editing each file:** read its current content first — do not rely on line numbers from prior investigation, which may have drifted. Locate each block by its identifying text (the heading/label named below, or the handler/state-variable name) rather than a line number.

- [ ] **Step 1: StockView — flour section: delete the manual adjust form + old panel, add the generic one**

In `frontend/src/stock/StockView.tsx`, in the milled-flour section:
1. Delete the manual "Adjust Milled Flour Stock (Physical Count)" form entirely — its JSX block, its submit handler, and any state (input values, error/success message state) that exists ONLY to support that form. It posts to `/stock/adjustments` — find that call site to locate the handler.
2. Remove the local `ReconcilePanel` component definition and its import of `reconcilePreview, reconcileCommit, type ReconcilePlan` from `./api`.
3. Add: `import { ReconcilePanel } from './ReconcilePanel'` and `import type { ReconcileItem } from './reconcile'`.
4. Where the manual form and the old `<ReconcilePanel varieties={...} onDone={load} />` used to render, put ONLY:
```tsx
<ReconcilePanel category="flour" title="Reconcile milled flour to physical count"
  items={(data.knownVarieties ?? varieties).map(v => ({ itemId: v, label: v, unit: 'kg', bookOnHand: milledOnHand(v) }))}
  onDone={load} />
```
where `milledOnHand(v)` returns the per-variety on-hand already computed for the milled cards (define a tiny lookup from the same data source the cards use; if unavailable, pass `0`).

- [ ] **Step 2: StockView — Repack + Additives sections: delete `MaterialAdjustForm` usage, add reconcile**

In Section 2 (Repack) and Section 3 (Additives): replace each `<MaterialAdjustForm .../>` render with the corresponding `<ReconcilePanel category="raw" .../>` below. KEEP the `<MaterialList items={...} />` render in both sections — it's read-only display, not an adjustment mechanism, and stays as-is.

If `MaterialAdjustForm` (the component definition) and its `adjustMaterial` import (from `../rawmaterials/api`) become unused anywhere else in the file after both replacements, delete the component definition and the now-unused import too — don't leave dead code.

```tsx
{/* Repack */}
<ReconcilePanel category="raw" title="Reconcile repack items to physical count"
  items={repackMats.map(m => ({ itemId: m._id, label: m.name, unit: m.unit ?? 'kg', bookOnHand: m.onHand }))}
  onDone={load} />
```
```tsx
{/* Additives */}
<ReconcilePanel category="raw" title="Reconcile additives to physical count"
  items={additiveMats.map(m => ({ itemId: m._id, label: m.name, unit: m.unit ?? 'kg', bookOnHand: m.onHand }))}
  onDone={load} />
```

- [ ] **Step 3: RawMaterialsStockPage — delete the manual adjust form, add grain reconcile**

In `frontend/src/rawmaterials/RawMaterialsStockPage.tsx`: delete the manual adjust form JSX (the `<select>`-driven form whose target is either `mat:<materialId>` or `lot:<lotId>`), its `submitAdjust` handler, and its supporting state (`adjTarget`, `adjDelta`, `adjCost`, `adjReason` or equivalent). Remove the `adjustLot`/`adjustMaterial` imports if they become unused. **Do NOT touch** any separate lot-closing feature (e.g. `closeLot` and its UI) — that's a distinct capability, not a stock adjustment, and stays.

```tsx
import { ReconcilePanel } from '../stock/ReconcilePanel'
// … where the deleted form used to render:
<ReconcilePanel category="raw" title="Reconcile grain to physical count"
  items={materials.map(m => ({ itemId: m._id, label: m.name, unit: m.unit ?? 'kg', bookOnHand: m.onHand }))}
  onDone={load} />
```

- [ ] **Step 4: FinishedGoodsStockPage — delete the manual adjust form, add FG reconcile**

In `frontend/src/finishedgoods/FinishedGoodsStockPage.tsx`: delete the manual adjust form JSX, its `submitAdjust` handler, and its supporting state (the `adj: {lotId, delta, reason}` object or equivalent). Remove the `adjustFinishedGoodsLot` import if it becomes unused elsewhere in the file.

```tsx
import { ReconcilePanel } from '../stock/ReconcilePanel'
// … where the deleted form used to render:
<ReconcilePanel category="finished_goods" title="Reconcile finished goods to physical count"
  items={items.filter(i => i.onHand > 0).map(l => ({ itemId: l._id, label: `${l.productLabel}${l.batchCode ? ` · ${l.batchCode}` : ''}`, unit: 'units', bookOnHand: l.onHand }))}
  onDone={load} />
```

- [ ] **Step 5: MaterialsView — delete "Update stock", add packing reconcile**

In `frontend/src/materials/MaterialsView.tsx`: delete the "Update stock" form JSX, its `submitStockIn` handler, and its supporting state (`stockInForm`, `stockInBusy`, `stockInErr`, `EMPTY_FORM` or equivalent). The `isInv` gate variable (role check for showing manager-only controls) is very likely used elsewhere on this page too (e.g. gating other manager-only sections) — keep computing it, and reuse it to gate the reconcile panel:

```tsx
import { ReconcilePanel } from '../stock/ReconcilePanel'
// … where the deleted "Update stock" form used to render:
{isInv && (
  <ReconcilePanel category="packing" title="Reconcile packing materials to physical count"
    items={items.map(m => ({ itemId: m._id, label: m.name, unit: m.unit ?? 'pcs', bookOnHand: m.onHand }))}
    onDone={load} />
)}
```
`isInv` was already `plant_manager || inventory_manager` (matching the route gate widened in Task 6), so this stays consistent — no separate role decision needed here.

- [ ] **Step 6: Build**

Run: `cd frontend && npm run build`
Expected: build succeeds — zero references remain to any deleted handler/state/import (a leftover reference would be a build error, not a silent bug). Fix any type mismatches (e.g. the FG/raw/material row types missing `unit` — cast/derive as shown).

- [ ] **Step 7: Commit**

```bash
git add frontend/src/stock/StockView.tsx frontend/src/rawmaterials/RawMaterialsStockPage.tsx frontend/src/finishedgoods/FinishedGoodsStockPage.tsx frontend/src/materials/MaterialsView.tsx
git commit -m "feat(reconcile): wire ReconcilePanel into raw/additive/repack/FG/packing stock pages"
```

---

### Task 9: Full verification + deploy

- [ ] **Step 1: Backend — full reconcile suite + typecheck**

Run: `cd backend && npx tsc --noEmit && npx vitest run src/services/reconcile src/test-reconcile-stock.ts src/test-reconcile-routes-contract.ts src/test-reconcile-generic-routes.ts`
Expected: all green.

- [ ] **Step 2: Frontend build**

Run: `cd frontend && npm run build`
Expected: green.

- [ ] **Step 3: Browser verification**

Invoke the `verifier-ui` skill: log in as `plant_manager`, open each stock page (intermediate goods, raw materials, finished goods, packing/materials), and for one item per category run Preview → Commit for both a shrink and an overage; confirm on-hand updates and a non-PM role is denied.

- [ ] **Step 4: Deploy from the primary checkout**

Rebase the worktree on `origin/main`, open a PR (or fast-forward merge to `main`), then deploy FE+BE together from `~/code/mflow` (see CLAUDE.md deploy steps: Cloud Run `mflow-api` + `firebase deploy --only hosting:mflow`). Old flour routes remain, so there is no cutover window.

## Self-Review Notes (author)

- **Spec coverage:** flour (Task 2, bidirectional) ✓, raw/additive/repack (Task 3) ✓, finished goods (Task 4) ✓, packing (Task 5) ✓, one engine/interface/registry/routes (Tasks 1, 6) ✓, one UI panel + wiring (Tasks 7, 8) ✓, plant_manager gate ✓, no new persistence model ✓, back-compat flour routes retained ✓.
- **Type consistency:** `ReconcilePlan` fields identical across `types.ts`, `reconcile.ts` (FE), and every adapter. `correction` sign convention: overage `+`, residual-shrink `−`, FG/packing `−gap`. `writeOffs` empty for FG/packing/overage.
- **Known follow-ups (not blockers):** (1) `ensureSeedLot` duplicates the route's seed-lot logic — a later refactor can extract one shared helper used by both. (2) Flour `bookOnHand` in the panel item list is best-effort; the authoritative number comes from the preview call.
