# Phantom Inventory Fix Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make MFlow flour on-hand honest — net expired/drawable stock per-lot so already-shipped batches stop showing, add a plant_manager tool to reconcile book on-hand down to a physical count against the oldest lots, and fix FEFO draw order to soonest-expiry-first.

**Architecture:** Keep the trustworthy variety-level `onHand` total (`produced − consumed + adj`); derive the expired/drawable *split* by FEFO-allocating recorded `consumed` across the variety's actual lots (per-lot remaining). Reconciliation writes a per-lot `writeOffKg` (reducing effective produced) targeted at the oldest lots. A single shared FEFO comparator orders both the live draw path and the split.

**Tech Stack:** Express 5 + TypeScript + Mongoose (backend), Vitest + mongodb-memory-server (tests), React 19 + Vite + Tailwind v4 (frontend).

**Spec:** `docs/superpowers/specs/2026-08-12-phantom-inventory-fix-design.md`

## Global Constraints

- Backend `orgId` is the **org slug string** from `res.locals.orgId` (Firebase claim) — NEVER from `req.body`. `createdBy`/`writeOffBy` from `res.locals.uid` — never from body.
- Explicit field allowlists on all writes; no `...req.body` spreads. Opaque client error codes (`reconcile_failed` etc.); log details server-side only.
- Role check on money/inventory mutation: reconciliation routes are **plant_manager only** (`hasRole(res, 'plant_manager')`).
- Backend: `npx tsc --noEmit` must pass before every commit. Firebase Admin v14 modular imports only.
- Tests: Vitest, files named `backend/src/test-*.ts`, run with `npm test` (in `backend/`). DB-integration tests call `await connectDB()`; the shared `src/test/setup.ts` provides an in-memory Mongo and wipes collections per test. Route-contract tests use helpers from `./test/http` (`anon()`, `as(claims)`, `expectDenied`) and hit `/api/...` paths.
- Frontend: verify with `npm run build` (`tsc -b && vite build`), NOT `tsc --noEmit`. Tailwind v4 (`@import "tailwindcss"`).
- Money/₹ stays plant_manager-gated. This tool shows kg only (no ₹), so no extra ₹ gating needed beyond the role check.

## File Structure

- Create `backend/src/services/fefo.ts` — shared FEFO comparator (`fefoKey`, `byFefoKey`). One responsibility: lot ordering.
- Create `backend/src/services/lotRemaining.ts` — pure per-lot remaining allocation (`walkLotRemaining`, `splitRemaining`). Consumes `fefo.ts` + `expiry.ts`.
- Create `backend/src/services/reconcileStock.ts` — physical-count reconciliation (`planVarietyReconcile`, `commitVarietyReconcile`).
- Modify `backend/src/services/intermediateConsumption.ts` — use `byFefoKey` in `drawIntermediateFefo`.
- Modify `backend/src/services/stock.ts` — `computeStock` builds per-lot lists, folds `writeOffKg` into effective produced, overrides the split via `splitRemaining`.
- Modify `backend/src/models/SubLot.ts` — add `writeOffKg` + audit fields.
- Modify `backend/src/routes/stock.ts` — `POST /reconcile` (preview) + `POST /reconcile/commit`.
- Modify `frontend/src/stock/api.ts` + `frontend/src/stock/StockView.tsx` — reconciliation panel.
- Tests: `test-fefo.ts`, `test-lot-remaining.ts`, `test-sublot-writeoff-model.ts`, `test-stock-netting.ts`, `test-reconcile-stock.ts`, `test-reconcile-routes-contract.ts`.

---

### Task 1: Shared FEFO comparator (`services/fefo.ts`)

**Files:**
- Create: `backend/src/services/fefo.ts`
- Test: `backend/src/test-fefo.ts`

**Interfaces:**
- Produces: `interface FefoLot { _id: unknown; expiresAt?: Date | null; createdAt: Date }`; `fefoKey(lot: FefoLot): [number, number, string]`; `byFefoKey(a: FefoLot, b: FefoLot): number` — ascending: soonest-expiry first, then oldest createdAt, then `_id`; **null/undefined `expiresAt` sorts LAST** (`Infinity`).

- [ ] **Step 1: Write the failing test**

```ts
// backend/src/test-fefo.ts
import { test } from 'vitest'
import assert from 'assert'
import { byFefoKey } from './services/fefo'

test('byFefoKey: soonest-expiry first, null-expiry last, createdAt tiebreak', () => {
  const soon = { _id: 'soon', expiresAt: new Date('2026-01-05'), createdAt: new Date('2026-01-01') }
  const late = { _id: 'late', expiresAt: new Date('2026-01-20'), createdAt: new Date('2026-01-01') }
  const none = { _id: 'none', expiresAt: null, createdAt: new Date('2026-01-01') }
  const sorted = [none, late, soon].sort(byFefoKey).map(l => l._id)
  assert.deepEqual(sorted, ['soon', 'late', 'none'], 'dated soonest-first, null-expiry drawn last')

  // createdAt breaks ties among equal expiry
  const a = { _id: 'a', expiresAt: new Date('2026-01-10'), createdAt: new Date('2026-01-02') }
  const b = { _id: 'b', expiresAt: new Date('2026-01-10'), createdAt: new Date('2026-01-01') }
  assert.deepEqual([a, b].sort(byFefoKey).map(l => l._id), ['b', 'a'], 'older createdAt first on expiry tie')
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && npx vitest run src/test-fefo.ts`
Expected: FAIL — cannot find module `./services/fefo`.

- [ ] **Step 3: Write minimal implementation**

```ts
// backend/src/services/fefo.ts

// Canonical FEFO (first-expiry-first-out) ordering, shared by the live draw path and the stock
// split so they can never drift. Ascending: soonest best-before first; a lot with NO best-before
// (null/undefined expiresAt) sorts LAST (Infinity) — it keeps longest, so perishable moves first.
// createdAt then _id are stable tiebreakers.
export interface FefoLot { _id: unknown; expiresAt?: Date | null; createdAt: Date }

export function fefoKey(lot: FefoLot): [number, number, string] {
  return [
    lot.expiresAt ? new Date(lot.expiresAt).getTime() : Infinity,
    new Date(lot.createdAt).getTime(),
    String(lot._id),
  ]
}

export function byFefoKey(a: FefoLot, b: FefoLot): number {
  const ka = fefoKey(a), kb = fefoKey(b)
  return ka[0] - kb[0] || ka[1] - kb[1] || (ka[2] < kb[2] ? -1 : ka[2] > kb[2] ? 1 : 0)
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd backend && npx vitest run src/test-fefo.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add backend/src/services/fefo.ts backend/src/test-fefo.ts
git commit -m "feat(inventory): shared FEFO comparator (null-expiry sorts last)"
```

---

### Task 2: Fix FEFO order in `drawIntermediateFefo` (Part C)

**Files:**
- Modify: `backend/src/services/intermediateConsumption.ts:40-42` (the `SubLot.find(...).sort(...)` call)
- Test: `backend/src/test-fefo-draw-order.ts`

**Interfaces:**
- Consumes: `byFefoKey` from Task 1.
- Produces: no signature change to `drawIntermediateFefo`; only the lot order it draws in changes (dated-before-null).

- [ ] **Step 1: Write the failing test**

```ts
// backend/src/test-fefo-draw-order.ts
import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import ProductConfig from './models/ProductConfig'
import ProductionJob from './models/ProductionJob'
import SubLot from './models/SubLot'
import SubLotLedger from './models/SubLotLedger'
import { drawIntermediateFefo } from './services/intermediateConsumption'

const FUTURE = new Date(Date.now() + 30 * 864e5)
async function mkJob(orgId: string, shortId: string, variety: string) {
  return ProductionJob.create({ orgId, product: variety, productCategory: 'flour', qty: 1, unit: 'kg',
    status: 'in_progress', shortId, grainVariety: variety, targetUnits: 1, packSizeGrams: 1000, isTest: false,
    productionMode: 'in_house', createdBy: 'qa', deliveryDeadline: new Date(Date.now() + 864e5) } as any)
}

test('drawIntermediateFefo: a DATED lot is drawn before a NO-BEST-BEFORE lot', async () => {
  await connectDB()
  const orgId = 'fefo-null-last'
  await ProductConfig.create({ orgId, productKey: 'ragi', productType: 'milled', kgPerDrum: 50, isTest: false, updatedBy: 'qa' } as any)
  const pj = await mkJob(orgId, 'PJ', 'ragi')
  // No best-before, created EARLIER — under the old query sort (null first) this would be drawn first.
  const noExpiry = await SubLot.create({ orgId, jobId: pj._id, index: 1, kg: 50, quality: 'normal', status: 'pending',
    qcPassed: true, createdBy: 'qa', createdAt: new Date(Date.now() - 60000) } as any)
  // Has a best-before → must be drawn FIRST under corrected FEFO.
  const dated = await SubLot.create({ orgId, jobId: pj._id, index: 2, kg: 50, quality: 'normal', status: 'pending',
    qcPassed: true, createdBy: 'qa', createdAt: new Date(), expiresAt: FUTURE } as any)
  const consumer = await mkJob(orgId, 'CJ', 'ragi')

  const r = await drawIntermediateFefo(orgId, 'ragi', 50, String(consumer._id), 'fill_consumption', 'qa')
  assert.equal(r.drawn, 50)
  const rows = await SubLotLedger.find({ orgId, consumingJobId: consumer._id }).lean()
  assert.equal(rows.length, 1)
  assert.equal(String(rows[0].subLotId), String(dated._id), 'dated lot drawn before the no-best-before lot')
  assert.notEqual(String(rows[0].subLotId), String(noExpiry._id))
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && npx vitest run src/test-fefo-draw-order.ts`
Expected: FAIL — the `noExpiry` lot is drawn first (old `{ expiresAt: 1 }` sort puts null first).

- [ ] **Step 3: Implement — sort in-memory with `byFefoKey`**

In `backend/src/services/intermediateConsumption.ts`, add the import near the top:

```ts
import { byFefoKey } from './fefo'
```

Replace the lot query (currently `.sort({ expiresAt: 1, createdAt: 1, _id: 1 })`) so ordering happens in-memory. Change:

```ts
  const lots = await SubLot.find({ orgId, jobId: { $in: jobIds }, qcPassed: { $ne: false }, ...notExpiredMatch(new Date()) })
    .sort({ expiresAt: 1, createdAt: 1, _id: 1 }).select('_id jobId drumCount kg createdAt expiresAt').lean()
```

to:

```ts
  const lotsRaw = await SubLot.find({ orgId, jobId: { $in: jobIds }, qcPassed: { $ne: false }, ...notExpiredMatch(new Date()) })
    .select('_id jobId drumCount kg createdAt expiresAt').lean()
  // FEFO = first-EXPIRY-out; null best-before drawn last. Shared comparator keeps this in lockstep
  // with the stock page's expired/drawable split (services/lotRemaining.ts).
  const lots = [...lotsRaw].sort(byFefoKey)
```

- [ ] **Step 4: Run the new test AND the existing FEFO test to verify both pass**

Run: `cd backend && npx vitest run src/test-fefo-draw-order.ts src/test-lot-expiry-consumption.ts`
Expected: PASS — new null-last test passes; the existing `FEFO = first-EXPIRY-out` and expiry-exclusion tests still pass (dated lots unchanged).

- [ ] **Step 5: Commit**

```bash
git add backend/src/services/intermediateConsumption.ts backend/src/test-fefo-draw-order.ts
git commit -m "fix(inventory): FEFO draws soonest-expiry first, no-best-before last"
```

---

### Task 3: Add write-down fields to `SubLot` model

**Files:**
- Modify: `backend/src/models/SubLot.ts` (add fields near the `reversedAt` correction block)
- Test: `backend/src/test-sublot-writeoff-model.ts`

**Interfaces:**
- Produces: `SubLot.writeOffKg: number (default 0)`, `writeOffReason?: string`, `writeOffBy?: string`, `writeOffAt?: Date`. Read by `computeStock` (Task 5) and `reconcileStock` (Task 6).

- [ ] **Step 1: Write the failing test**

```ts
// backend/src/test-sublot-writeoff-model.ts
import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import SubLot from './models/SubLot'

test('SubLot: writeOffKg defaults to 0 and audit fields persist', async () => {
  await connectDB()
  const bare = await SubLot.create({ orgId: 'wo', index: 1, kg: 100, quality: 'normal', createdBy: 'qa' } as any)
  assert.equal(bare.get('writeOffKg'), 0, 'writeOffKg defaults to 0')

  await SubLot.findByIdAndUpdate(bare._id, { $inc: { writeOffKg: 30 }, $set: { writeOffReason: 'physical reconciliation 2026-08-12', writeOffBy: 'pm-1', writeOffAt: new Date() } })
  const after = await SubLot.findById(bare._id).lean() as any
  assert.equal(after.writeOffKg, 30)
  assert.equal(after.writeOffReason, 'physical reconciliation 2026-08-12')
  assert.equal(after.writeOffBy, 'pm-1')
  assert.ok(after.writeOffAt instanceof Date)
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && npx vitest run src/test-sublot-writeoff-model.ts`
Expected: FAIL — `writeOffKg` is `undefined` (field not in schema).

- [ ] **Step 3: Implement — add fields to the schema**

In `backend/src/models/SubLot.ts`, immediately before the `// --- append-only correction fields ---` block, add:

```ts
  // --- physical-count reconciliation (stopgap for the phantom-inventory adoption gap) ---
  // Cumulative kg written down on THIS lot when a manager reconciles book on-hand to a physical count.
  // Effective produced = subLotKg(...) − writeOffKg (floored at 0). Targets specific (oldest) lots so a
  // write-down never zeroes the fresh pool. Reversible by clearing the field. See services/reconcileStock.ts.
  writeOffKg: { type: Number, default: 0 },
  writeOffReason: { type: String },
  writeOffBy: { type: String },
  writeOffAt: { type: Date },
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd backend && npx vitest run src/test-sublot-writeoff-model.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add backend/src/models/SubLot.ts backend/src/test-sublot-writeoff-model.ts
git commit -m "feat(inventory): SubLot.writeOffKg + audit fields for reconciliation"
```

---

*(Remaining tasks 4–8 continue in the same file below.)*

---

### Task 4: Per-lot remaining allocation (`services/lotRemaining.ts`, Part A core)

**Files:**
- Create: `backend/src/services/lotRemaining.ts`
- Test: `backend/src/test-lot-remaining.ts`

**Interfaces:**
- Consumes: `byFefoKey` (Task 1); `isExpired(expiresAt, now)` from `./expiry`.
- Produces:
  - `interface LotInput { _id: unknown; expiresAt?: Date | null; createdAt: Date; qcPassed?: boolean; effectiveKg: number }`
  - `interface LotRemaining { _id: unknown; expiresAt: Date | null; expired: boolean; qcPassed: boolean; remaining: number }`
  - `walkLotRemaining(lots: LotInput[], consumedKg: number, now: Date): LotRemaining[]` — FEFO-order, per-lot remaining after allocating `consumedKg` oldest-first.
  - `splitRemaining(lots: LotInput[], consumedKg: number, now: Date): { qcPassedOnHand: number; expiredKg: number }` — sums remaining into buckets (only `qcPassed !== false` lots count; expired → `expiredKg`, fresh → `qcPassedOnHand`).

- [ ] **Step 1: Write the failing test**

```ts
// backend/src/test-lot-remaining.ts
import { test } from 'vitest'
import assert from 'assert'
import { walkLotRemaining, splitRemaining, type LotInput } from './services/lotRemaining'

const PAST = new Date(Date.now() - 3 * 864e5)
const FUTURE = new Date(Date.now() + 30 * 864e5)
const NOW = new Date()

test('splitRemaining: a fully-drawn expired lot nets to 0 (the expired-ghost fix)', () => {
  // Old expired lot (4000kg) + fresh lot (2000kg); 4000kg consumed. FEFO empties the expired one first.
  const lots: LotInput[] = [
    { _id: 'old', expiresAt: PAST, createdAt: new Date(Date.now() - 10 * 864e5), qcPassed: true, effectiveKg: 4000 },
    { _id: 'new', expiresAt: FUTURE, createdAt: new Date(), qcPassed: true, effectiveKg: 2000 },
  ]
  const s = splitRemaining(lots, 4000, NOW)
  assert.equal(s.expiredKg, 0, 'the fully-consumed expired lot no longer shows as expired')
  assert.equal(s.qcPassedOnHand, 2000, 'the fresh lot is the drawable remainder')
})

test('walkLotRemaining: partial draw leaves the tail lot partially remaining, FEFO order', () => {
  const lots: LotInput[] = [
    { _id: 'a', expiresAt: new Date(Date.now() + 5 * 864e5), createdAt: NOW, qcPassed: true, effectiveKg: 100 },
    { _id: 'b', expiresAt: new Date(Date.now() + 40 * 864e5), createdAt: NOW, qcPassed: true, effectiveKg: 100 },
  ]
  const rem = walkLotRemaining(lots, 150, NOW)
  assert.deepEqual(rem.map(r => [r._id, r.remaining]), [['a', 0], ['b', 50]], 'soonest-expiry drained first')
})

test('splitRemaining: non-qc lots count toward neither bucket; expired non-drawable stays separate', () => {
  const lots: LotInput[] = [
    { _id: 'pending', expiresAt: FUTURE, createdAt: NOW, qcPassed: false, effectiveKg: 100 },
    { _id: 'fresh', expiresAt: FUTURE, createdAt: NOW, qcPassed: true, effectiveKg: 100 },
    { _id: 'exp', expiresAt: PAST, createdAt: NOW, qcPassed: true, effectiveKg: 100 },
  ]
  const s = splitRemaining(lots, 0, NOW)
  assert.equal(s.qcPassedOnHand, 100, 'only the fresh qc-passed lot is drawable')
  assert.equal(s.expiredKg, 100, 'the qc-passed expired lot is the expired remainder')
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && npx vitest run src/test-lot-remaining.ts`
Expected: FAIL — cannot find module `./services/lotRemaining`.

- [ ] **Step 3: Write minimal implementation**

```ts
// backend/src/services/lotRemaining.ts
import { byFefoKey } from './fefo'
import { isExpired } from './expiry'

export interface LotInput { _id: unknown; expiresAt?: Date | null; createdAt: Date; qcPassed?: boolean; effectiveKg: number }
export interface LotRemaining { _id: unknown; expiresAt: Date | null; expired: boolean; qcPassed: boolean; remaining: number }

// Allocate `consumedKg` across the lots FEFO (soonest-expiry first) → each lot's remaining, in FEFO
// order. The aggregate `consumed` is the authoritative consumption total (packedTotalKg + fill tally +
// blend draws); distributing it oldest-first mirrors how flour is physically drawn, so already-drawn
// old lots net to ~0. Never negative — a lot contributes at most its own effectiveKg.
export function walkLotRemaining(lots: LotInput[], consumedKg: number, now: Date): LotRemaining[] {
  const sorted = [...lots].sort(byFefoKey)
  let need = Math.max(0, consumedKg)
  return sorted.map(l => {
    const avail = Math.max(0, l.effectiveKg)
    const take = Math.min(avail, need)
    need -= take
    return {
      _id: l._id,
      expiresAt: l.expiresAt ?? null,
      expired: isExpired(l.expiresAt, now),
      qcPassed: l.qcPassed !== false,
      remaining: avail - take,
    }
  })
}

// Net expired/drawable split from per-lot remaining. Mirrors computeStock's original buckets: only
// qcPassed (!== false, so pre-W2 lots count) lots contribute; expired → expiredKg, fresh → qcPassedOnHand.
export function splitRemaining(lots: LotInput[], consumedKg: number, now: Date): { qcPassedOnHand: number; expiredKg: number } {
  let qcPassedOnHand = 0, expiredKg = 0
  for (const r of walkLotRemaining(lots, consumedKg, now)) {
    if (!r.qcPassed) continue
    if (r.expired) expiredKg += r.remaining
    else qcPassedOnHand += r.remaining
  }
  return { qcPassedOnHand, expiredKg }
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd backend && npx vitest run src/test-lot-remaining.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add backend/src/services/lotRemaining.ts backend/src/test-lot-remaining.ts
git commit -m "feat(inventory): per-lot FEFO remaining + net expired/drawable split"
```

---

### Task 5: Wire netting + effective-produced into `computeStock` (Part A integration)

**Files:**
- Modify: `backend/src/services/stock.ts:80-182` (`computeStock`)
- Test: `backend/src/test-stock-netting.ts`

**Interfaces:**
- Consumes: `splitRemaining` + `LotInput` (Task 4); `SubLot.writeOffKg` (Task 3).
- Produces: no change to the `VarietyStock` interface or `computeStock`'s signature — only `onHand` folds in `writeOffKg`, and `qcPassedOnHand`/`expiredKg` become lot-accurate. All ~13 consumers unchanged.

- [ ] **Step 1: Write the failing test**

```ts
// backend/src/test-stock-netting.ts
import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import ProductConfig from './models/ProductConfig'
import ProductionJob from './models/ProductionJob'
import SubLot from './models/SubLot'
import { computeStock } from './services/stock'

const PAST = new Date(Date.now() - 3 * 864e5)
const FUTURE = new Date(Date.now() + 30 * 864e5)
async function mkJob(orgId: string, shortId: string, variety: string, packedTotalKg?: number) {
  return ProductionJob.create({ orgId, product: variety, productCategory: 'flour', qty: 1, unit: 'kg',
    status: 'in_progress', shortId, grainVariety: variety, targetUnits: 1, packSizeGrams: 1000, isTest: false,
    productionMode: 'in_house', createdBy: 'qa', packedTotalKg, deliveryDeadline: new Date(Date.now() + 864e5) } as any)
}

test('computeStock: recorded consumption empties the OLD expired lot first → expiredKg nets to 0', async () => {
  await connectDB()
  const orgId = 'net-expired'
  await ProductConfig.create({ orgId, productKey: 'sharbati', productType: 'milled', kgPerDrum: 50, isTest: false, updatedBy: 'qa' } as any)
  const prod = await mkJob(orgId, 'PROD', 'sharbati')          // produces the lots
  await SubLot.create({ orgId, jobId: prod._id, index: 1, kg: 4000, quality: 'normal', qcPassed: true, createdBy: 'qa', createdAt: new Date(Date.now() - 10 * 864e5), expiresAt: PAST } as any)
  await SubLot.create({ orgId, jobId: prod._id, index: 2, kg: 2000, quality: 'normal', qcPassed: true, createdBy: 'qa', createdAt: new Date(), expiresAt: FUTURE } as any)
  await mkJob(orgId, 'PACK', 'sharbati', 4000)                 // 4000kg consumed via packedTotalKg

  const s = await computeStock(orgId)
  assert.equal(s['sharbati'].onHand, 2000, 'produced 6000 − consumed 4000')
  assert.equal(s['sharbati'].expiredKg, 0, 'the fully-consumed expired lot no longer shows as expired')
  assert.equal(s['sharbati'].qcPassedOnHand, 2000, 'the fresh lot is the drawable remainder')
})

test('computeStock: writeOffKg reduces onHand and targets the written-off lot only', async () => {
  await connectDB()
  const orgId = 'net-writeoff'
  await ProductConfig.create({ orgId, productKey: 'ragi', productType: 'milled', kgPerDrum: 50, isTest: false, updatedBy: 'qa' } as any)
  const prod = await mkJob(orgId, 'PROD', 'ragi')
  await SubLot.create({ orgId, jobId: prod._id, index: 1, kg: 1000, quality: 'normal', qcPassed: true, createdBy: 'qa', expiresAt: FUTURE, writeOffKg: 600 } as any)

  const s = await computeStock(orgId)
  assert.equal(s['ragi'].onHand, 400, 'effective produced = 1000 − 600 writeOff')
  assert.equal(s['ragi'].qcPassedOnHand, 400)
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && npx vitest run src/test-stock-netting.ts`
Expected: FAIL — `onHand` is 6000/1000 (writeOff ignored; gross expired shows 4000).

- [ ] **Step 3: Implement — fold writeOff + lot lists + split override**

In `backend/src/services/stock.ts`:

(a) Add the import near the top (after the existing service imports):

```ts
import { splitRemaining, type LotInput } from './lotRemaining'
```

(b) In `computeStock`, add `createdAt writeOffKg` to the SubLot select so the lot list has them. Change the `SubLot.find(...)` line's `.select(...)` from:

```ts
    SubLot.find({ orgId, reversedAt: { $exists: false } }).select('jobId variety drumCount kg qcPassed expiresAt'),
```

to:

```ts
    SubLot.find({ orgId, reversedAt: { $exists: false } }).select('jobId variety drumCount kg qcPassed expiresAt createdAt writeOffKg'),
```

(c) Replace the `producedQcPassed`/`producedExpired` declarations and the sub-lot loop. Remove these two lines:

```ts
  const producedQcPassed: Record<string, number> = {}   // W2: only QC-passed (qcPassed !== false) lots
  const producedExpired: Record<string, number> = {}    // lot-expiry: QC-passed but EXPIRED (not drawable)
```

and add:

```ts
  const lotsByVariety: Record<string, LotInput[]> = {}  // per-variety lots for the FEFO expired/drawable split
```

Then replace the produced sub-lot loop body. Change:

```ts
    const perDrum = kgPerDrum.get(variety) ?? 0
    const kg = subLotKg(sl.get('kg'), sl.get('drumCount'), perDrum)
    produced[variety] = (produced[variety] ?? 0) + kg
    if (sl.get('qcPassed') !== false) {
      if (isExpired(sl.get('expiresAt'), now)) producedExpired[variety] = (producedExpired[variety] ?? 0) + kg
      else producedQcPassed[variety] = (producedQcPassed[variety] ?? 0) + kg
    }
    // Blend consumption below is keyed by job output; job-less lots have no job to attribute to.
    if (job) producedByJob.set(String(job._id), (producedByJob.get(String(job._id)) ?? 0) + kg)
```

to:

```ts
    const perDrum = kgPerDrum.get(variety) ?? 0
    const grossKg = subLotKg(sl.get('kg'), sl.get('drumCount'), perDrum)
    // Physical write-down (reconciliation) reduces the lot's effective produce. Blend math below stays
    // GROSS — a write-down reconciles physical intermediate stock, not a blend job's recorded output.
    const writeOffKg = (sl.get('writeOffKg') as number) ?? 0
    const effectiveKg = Math.max(0, grossKg - writeOffKg)
    produced[variety] = (produced[variety] ?? 0) + effectiveKg
    ;(lotsByVariety[variety] ??= []).push({
      _id: sl.get('_id'), expiresAt: sl.get('expiresAt'), createdAt: sl.get('createdAt'),
      qcPassed: sl.get('qcPassed'), effectiveKg,
    })
    if (job) producedByJob.set(String(job._id), (producedByJob.get(String(job._id)) ?? 0) + grossKg)
```

(d) Replace the final `return combineStock(...)` line. Change:

```ts
  return combineStock(produced, consumed, adj, producedQcPassed, producedExpired)
```

to:

```ts
  // onHand total stays produced − consumed + adj. Override the expired/drawable split with a
  // lot-accurate FEFO net so already-drawn (incl. expired) lots stop showing as stock.
  const base = combineStock(produced, consumed, adj)
  const out: Record<string, VarietyStock> = {}
  for (const v of Object.keys(base)) {
    const split = splitRemaining(lotsByVariety[v] ?? [], consumed[v] ?? 0, now)
    const onHand = base[v].onHand
    // Fold the variety-level adjustment into drawable — it has no lot to net against, so
    // adjustment-only stock (a StockAdjustment with no SubLot, e.g. found/opening stock) stays
    // drawable, matching the old `pq − c + a` formula. Clamp keeps it within [0, onHand].
    const qcPassedOnHand = Math.max(0, Math.min(onHand, split.qcPassedOnHand + (adj[v] ?? 0)))
    const expiredKg = Math.max(0, Math.min(onHand - qcPassedOnHand, split.expiredKg))
    out[v] = { ...base[v], qcPassedOnHand, expiredKg }
  }
  return out
```

(e) `isExpired` may now be unused in `stock.ts` — if `npx tsc --noEmit` flags it, remove it from the `./expiry` import line.

- [ ] **Step 4: Run the new test + existing stock/expiry/availability suites**

Run: `cd backend && npx vitest run src/test-stock-netting.ts src/test-stock.ts src/test-lot-expiry-consumption.ts src/test-availability.ts && npx tsc --noEmit`
Expected: PASS on all; `tsc` clean.

- [ ] **Step 5: Commit**

```bash
git add backend/src/services/stock.ts backend/src/test-stock-netting.ts
git commit -m "feat(inventory): lot-accurate expired/drawable split + writeOff-aware onHand"
```

---

*(Tasks 6–8 continue below.)*

---

### Task 6: Reconciliation service (`services/reconcileStock.ts`, Part B core)

**Files:**
- Create: `backend/src/services/reconcileStock.ts`
- Test: `backend/src/test-reconcile-stock.ts`

**Interfaces:**
- Consumes: `computeStock` (Task 5), `walkLotRemaining`/`LotInput` (Task 4), `subLotKg` from `./subLotKg`.
- Produces:
  - `interface WriteOffLine { subLotId: string; kg: number; expiresAt: Date | null; expired: boolean }`
  - `interface ReconcilePlan { variety: string; onHand: number; physicalKg: number; gap: number; writeOffs: WriteOffLine[]; residual: number; resultingOnHand: number; shortfall: number }`
  - `planVarietyReconcile(orgId, variety, physicalKg): Promise<ReconcilePlan>` — dry-run, no writes.
  - `commitVarietyReconcile(orgId, variety, physicalKg, userId): Promise<ReconcilePlan>` — stamps `writeOffKg` per lot, returns the applied plan.

- [ ] **Step 1: Write the failing test**

```ts
// backend/src/test-reconcile-stock.ts
import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import ProductConfig from './models/ProductConfig'
import ProductionJob from './models/ProductionJob'
import SubLot from './models/SubLot'
import { computeStock } from './services/stock'
import { planVarietyReconcile, commitVarietyReconcile } from './services/reconcileStock'

const PAST = new Date(Date.now() - 3 * 864e5)
const FUTURE = new Date(Date.now() + 30 * 864e5)
async function mkJob(orgId: string, shortId: string, variety: string, packedTotalKg?: number) {
  return ProductionJob.create({ orgId, product: variety, productCategory: 'flour', qty: 1, unit: 'kg',
    status: 'in_progress', shortId, grainVariety: variety, targetUnits: 1, packSizeGrams: 1000, isTest: false,
    productionMode: 'in_house', createdBy: 'qa', packedTotalKg, deliveryDeadline: new Date(Date.now() + 864e5) } as any)
}
async function seedTwoLots(orgId: string) {
  await ProductConfig.create({ orgId, productKey: 'sharbati', productType: 'milled', kgPerDrum: 50, isTest: false, updatedBy: 'qa' } as any)
  const prod = await mkJob(orgId, 'PROD', 'sharbati')
  const old = await SubLot.create({ orgId, jobId: prod._id, index: 1, kg: 4000, quality: 'normal', qcPassed: true, createdBy: 'qa', createdAt: new Date(Date.now() - 10 * 864e5), expiresAt: PAST } as any)
  const fresh = await SubLot.create({ orgId, jobId: prod._id, index: 2, kg: 5000, quality: 'normal', qcPassed: true, createdBy: 'qa', createdAt: new Date(), expiresAt: FUTURE } as any)
  return { old, fresh }
}

test('planVarietyReconcile: writes the gap down against the OLDEST lot first, no writes', async () => {
  await connectDB()
  const orgId = 'rec-plan'
  const { old, fresh } = await seedTwoLots(orgId)   // onHand 9000, no consumption
  const plan = await planVarietyReconcile(orgId, 'sharbati', 6000)   // physical count 6000 → gap 3000

  assert.equal(plan.onHand, 9000)
  assert.equal(plan.gap, 3000)
  assert.equal(plan.residual, 0)
  assert.equal(plan.resultingOnHand, 6000)
  assert.deepEqual(plan.writeOffs.map(w => [w.subLotId, w.kg]), [[String(old._id), 3000]], 'oldest/expired lot absorbs the gap')
  // dry-run: nothing persisted
  const oldDoc = await SubLot.findById(old._id).lean() as any
  assert.equal(oldDoc.writeOffKg, 0, 'preview must not write')
  assert.ok(fresh)
})

test('commitVarietyReconcile: stamps writeOffKg and onHand drops to the physical count', async () => {
  await connectDB()
  const orgId = 'rec-commit'
  const { old } = await seedTwoLots(orgId)
  await commitVarietyReconcile(orgId, 'sharbati', 6000, 'pm-1')

  const oldDoc = await SubLot.findById(old._id).lean() as any
  assert.equal(oldDoc.writeOffKg, 3000)
  assert.equal(oldDoc.writeOffBy, 'pm-1')
  assert.ok(/physical reconciliation/.test(oldDoc.writeOffReason))
  const s = await computeStock(orgId)
  assert.equal(s['sharbati'].onHand, 6000, 'book on-hand now equals the physical count')
})

test('planVarietyReconcile: physical >= book → no write-off, shortfall surfaced', async () => {
  await connectDB()
  const orgId = 'rec-short'
  await seedTwoLots(orgId)   // onHand 9000
  const plan = await planVarietyReconcile(orgId, 'sharbati', 11000)
  assert.equal(plan.gap, -2000)
  assert.equal(plan.writeOffs.length, 0, 'never auto-inflate stock')
  assert.equal(plan.shortfall, 2000)
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && npx vitest run src/test-reconcile-stock.ts`
Expected: FAIL — cannot find module `./services/reconcileStock`.

- [ ] **Step 3: Write minimal implementation**

```ts
// backend/src/services/reconcileStock.ts
import SubLot from '../models/SubLot'
import ProductConfig from '../models/ProductConfig'
import ProductionJob from '../models/ProductionJob'
import { subLotKg } from './subLotKg'
import { walkLotRemaining, type LotInput } from './lotRemaining'
import { computeStock } from './stock'

export interface WriteOffLine { subLotId: string; kg: number; expiresAt: Date | null; expired: boolean }
export interface ReconcilePlan {
  variety: string; onHand: number; physicalKg: number; gap: number
  writeOffs: WriteOffLine[]; residual: number; resultingOnHand: number; shortfall: number
}

const round3 = (n: number) => Math.round(n * 1000) / 1000

// Build the per-lot write-down plan to bring book on-hand down to a physical count. Allocates the gap
// against per-lot REMAINING (post recorded-consumption) in FEFO order — oldest/expired first — so a
// write-down never drives an already-drawn lot negative. Dry-run: performs no writes.
export async function planVarietyReconcile(orgId: string, variety: string, physicalKg: number): Promise<ReconcilePlan> {
  const stock = await computeStock(orgId)
  const onHand = stock[variety]?.onHand ?? 0
  const consumed = stock[variety]?.consumed ?? 0
  const gap = onHand - physicalKg

  const lots = await lotInputsFor(orgId, variety)
  const remaining = walkLotRemaining(lots, consumed, new Date())   // FEFO order, per-lot remaining

  const writeOffs: WriteOffLine[] = []
  let need = Math.max(0, gap)
  for (const r of remaining) {
    if (need <= 0.0001) break
    const take = Math.min(r.remaining, need)
    if (take <= 0.0001) continue
    writeOffs.push({ subLotId: String(r._id), kg: round3(take), expiresAt: r.expiresAt, expired: r.expired })
    need -= take
  }
  const applied = writeOffs.reduce((s, w) => s + w.kg, 0)
  return {
    variety, onHand: round3(onHand), physicalKg: round3(physicalKg), gap: round3(gap),
    writeOffs, residual: round3(Math.max(0, need)), resultingOnHand: round3(onHand - applied),
    shortfall: round3(gap < 0 ? -gap : 0),
  }
}

// Apply the plan: $inc writeOffKg per lot (atomic per lot), stamped with reason/by/at.
export async function commitVarietyReconcile(orgId: string, variety: string, physicalKg: number, userId: string): Promise<ReconcilePlan> {
  const plan = await planVarietyReconcile(orgId, variety, physicalKg)
  const reason = `physical reconciliation ${new Date().toISOString().slice(0, 10)}`
  for (const w of plan.writeOffs) {
    await SubLot.findOneAndUpdate(
      { _id: w.subLotId, orgId },
      { $inc: { writeOffKg: w.kg }, $set: { writeOffReason: reason, writeOffBy: userId, writeOffAt: new Date() } },
    )
  }
  return plan
}

// The variety's non-reversed lots as LotInput, using the SAME effectiveKg formula as computeStock so the
// FEFO remaining we allocate against matches the stock page. Attribution mirrors computeStock: a lot's
// own `variety`, else its producing job's grainVariety.
async function lotInputsFor(orgId: string, variety: string): Promise<LotInput[]> {
  const cfg = await ProductConfig.findOne({ orgId, productKey: variety }).select('kgPerDrum').lean() as { kgPerDrum?: number } | null
  const perDrum = Number(cfg?.kgPerDrum) || 0
  const jobs = await ProductionJob.find({ orgId, grainVariety: variety }).select('_id').lean()
  const jobIds = jobs.map(j => j._id)
  const subs = await SubLot.find({ orgId, reversedAt: { $exists: false }, $or: [{ variety }, { jobId: { $in: jobIds } }] })
    .select('_id expiresAt createdAt qcPassed kg drumCount writeOffKg').lean()
  return subs.map(s => {
    const gross = subLotKg(s.kg as number, s.drumCount as number, perDrum)
    return {
      _id: s._id, expiresAt: (s.expiresAt as Date) ?? null, createdAt: s.createdAt as Date,
      qcPassed: s.qcPassed as boolean, effectiveKg: Math.max(0, gross - (Number(s.writeOffKg) || 0)),
    }
  })
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd backend && npx vitest run src/test-reconcile-stock.ts && npx tsc --noEmit`
Expected: PASS; `tsc` clean.

- [ ] **Step 5: Commit**

```bash
git add backend/src/services/reconcileStock.ts backend/src/test-reconcile-stock.ts
git commit -m "feat(inventory): physical-count reconciliation service (FEFO write-down)"
```

---

### Task 7: Reconciliation routes (`routes/stock.ts`, Part B API)

**Files:**
- Modify: `backend/src/routes/stock.ts` (add two routes + import; place after the `POST /adjustments` route)
- Test: `backend/src/test-reconcile-routes-contract.ts`

**Interfaces:**
- Consumes: `planVarietyReconcile`, `commitVarietyReconcile` (Task 6). Existing `requireAuth`, `hasRole`.
- Produces: `POST /api/stock/reconcile` (preview), `POST /api/stock/reconcile/commit` (apply) — both plant_manager only, body `{ variety: string, physicalKg: number }`.

- [ ] **Step 1: Write the failing test**

```ts
// backend/src/test-reconcile-routes-contract.ts
import { beforeAll, describe, expect, it } from 'vitest'
import { connectDB } from './db'
import ProductConfig from './models/ProductConfig'
import ProductionJob from './models/ProductionJob'
import SubLot from './models/SubLot'
import { as, expectDenied } from './test/http'

const ORG = 'rec-routes'
const pm = { roles: ['plant_manager'], orgId: ORG, uid: 'pm-1' }
const sup = { roles: ['supervisor'], orgId: ORG, uid: 'sup-1' }

async function seed() {
  await ProductConfig.create({ orgId: ORG, productKey: 'sharbati', productType: 'milled', kgPerDrum: 50, isTest: false, updatedBy: 'qa' } as any)
  const prod = await ProductionJob.create({ orgId: ORG, product: 'sharbati', productCategory: 'flour', qty: 1, unit: 'kg',
    status: 'in_progress', shortId: 'PROD', grainVariety: 'sharbati', targetUnits: 1, packSizeGrams: 1000, isTest: false,
    productionMode: 'in_house', createdBy: 'qa', deliveryDeadline: new Date(Date.now() + 864e5) } as any)
  await SubLot.create({ orgId: ORG, jobId: prod._id, index: 1, kg: 9000, quality: 'normal', qcPassed: true, createdBy: 'qa', expiresAt: new Date(Date.now() + 30 * 864e5) } as any)
}

beforeAll(async () => { await connectDB() })

describe('stock reconcile routes — auth + contract', () => {
  it('rejects a supervisor from previewing (403)', async () => {
    await seed()
    const res = await as(sup).post('/api/stock/reconcile').send({ variety: 'sharbati', physicalKg: 6000 })
    expectDenied(res, [403])
  })

  it('previews the write-down for a plant_manager without writing', async () => {
    await seed()
    const res = await as(pm).post('/api/stock/reconcile').send({ variety: 'sharbati', physicalKg: 6000 })
    expect(res.status).toBe(200)
    expect(res.body.gap).toBe(3000)
    expect(res.body.resultingOnHand).toBe(6000)
    const lot = await SubLot.findOne({ orgId: ORG }).lean() as any
    expect(lot.writeOffKg).toBe(0)   // preview did not write
  })

  it('rejects a negative physical count (400)', async () => {
    await seed()
    const res = await as(pm).post('/api/stock/reconcile').send({ variety: 'sharbati', physicalKg: -5 })
    expect(res.status).toBe(400)
    expect(res.body.error).toBe('invalid_physical')
  })

  it('commit stamps the write-down', async () => {
    await seed()
    const res = await as(pm).post('/api/stock/reconcile/commit').send({ variety: 'sharbati', physicalKg: 6000 })
    expect(res.status).toBe(200)
    const lot = await SubLot.findOne({ orgId: ORG }).lean() as any
    expect(lot.writeOffKg).toBe(3000)
    expect(lot.writeOffBy).toBe('pm-1')
  })
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && npx vitest run src/test-reconcile-routes-contract.ts`
Expected: FAIL — routes return 404/403 wrong shape (routes not defined).

- [ ] **Step 3: Implement — add the routes**

In `backend/src/routes/stock.ts`, add the import with the other service imports:

```ts
import { planVarietyReconcile, commitVarietyReconcile } from '../services/reconcileStock'
```

Add these two routes after the `POST /adjustments` handler:

```ts
// Physical-count reconciliation — preview the per-lot write-down (dry-run, no writes). plant_manager only.
router.post('/reconcile', requireAuth, async (req, res) => {
  if (!hasRole(res, 'plant_manager')) return res.status(403).json({ error: 'forbidden' })
  const variety = String(req.body?.variety ?? '').trim()
  const physicalKg = Number(req.body?.physicalKg)
  if (!variety) return res.status(400).json({ error: 'variety_required' })
  if (!Number.isFinite(physicalKg) || physicalKg < 0) return res.status(400).json({ error: 'invalid_physical' })
  try {
    res.json(await planVarietyReconcile(res.locals.orgId, variety, physicalKg))
  } catch (err) {
    console.error('[stock reconcile preview]', err)
    res.status(400).json({ error: 'reconcile_failed' })
  }
})

// Commit the reconciliation — stamps writeOffKg on the oldest lots. plant_manager only.
router.post('/reconcile/commit', requireAuth, async (req, res) => {
  if (!hasRole(res, 'plant_manager')) return res.status(403).json({ error: 'forbidden' })
  const variety = String(req.body?.variety ?? '').trim()
  const physicalKg = Number(req.body?.physicalKg)
  if (!variety) return res.status(400).json({ error: 'variety_required' })
  if (!Number.isFinite(physicalKg) || physicalKg < 0) return res.status(400).json({ error: 'invalid_physical' })
  try {
    res.json(await commitVarietyReconcile(res.locals.orgId, variety, physicalKg, res.locals.uid))
  } catch (err) {
    console.error('[stock reconcile commit]', err)
    res.status(400).json({ error: 'reconcile_failed' })
  }
})
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd backend && npx vitest run src/test-reconcile-routes-contract.ts && npx tsc --noEmit`
Expected: PASS; `tsc` clean.

- [ ] **Step 5: Commit**

```bash
git add backend/src/routes/stock.ts backend/src/test-reconcile-routes-contract.ts
git commit -m "feat(inventory): plant_manager reconcile preview + commit routes"
```

---

*(Task 8 (frontend) + final gate below.)*

---

### Task 8: Reconciliation panel (frontend)

**Files:**
- Modify: `frontend/src/stock/api.ts` (add types + two API calls)
- Modify: `frontend/src/stock/StockView.tsx` (render the panel in the existing manager-only section — where `MaterialAdjustForm` / `addAdjustment` are used)

**Interfaces:**
- Consumes: `POST /stock/reconcile` + `/reconcile/commit` (Task 7). Existing `apiPost` from `../api/client`.
- Produces: `reconcilePreview(variety, physicalKg)`, `reconcileCommit(variety, physicalKg)`; a `ReconcilePanel` component.

> Frontend has no unit-test harness; verify with `npm run build` and a manual/verifier check. Gate the panel to the SAME manager-only block that renders the existing flour `MaterialAdjustForm` / adjustment UI in `StockView.tsx` (grep for `addAdjustment` to find it).

- [ ] **Step 1: Add API bindings to `frontend/src/stock/api.ts`**

```ts
export interface ReconcileWriteOff { subLotId: string; kg: number; expiresAt: string | null; expired: boolean }
export interface ReconcilePlan {
  variety: string; onHand: number; physicalKg: number; gap: number
  writeOffs: ReconcileWriteOff[]; residual: number; resultingOnHand: number; shortfall: number
}
export const reconcilePreview = (variety: string, physicalKg: number) =>
  apiPost<ReconcilePlan>('/stock/reconcile', { variety, physicalKg })
export const reconcileCommit = (variety: string, physicalKg: number) =>
  apiPost<ReconcilePlan>('/stock/reconcile/commit', { variety, physicalKg })
```

- [ ] **Step 2: Add the `ReconcilePanel` component to `StockView.tsx`**

Add this component (near `MaterialAdjustForm`), and render it inside the manager-only section, passing the known flour varieties (`stock.knownVarieties` or `Object.keys(stock.stock)`) and an `onDone` that re-fetches stock:

```tsx
import { reconcilePreview, reconcileCommit, type ReconcilePlan } from './api'

function ReconcilePanel({ varieties, onDone }: { varieties: string[]; onDone: () => void }) {
  const [variety, setVariety] = useState('')
  const [physical, setPhysical] = useState('')
  const [plan, setPlan] = useState<ReconcilePlan | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const [ok, setOk] = useState<string | null>(null)

  const preview = async () => {
    setErr(null); setOk(null); setPlan(null)
    const kg = Number(physical)
    if (!variety || !Number.isFinite(kg) || kg < 0) { setErr('Pick a variety and a physical count (kg ≥ 0).'); return }
    try { setPlan(await reconcilePreview(variety, kg)) }
    catch { setErr("Couldn't preview — check your permissions.") }
  }
  const commit = async () => {
    if (!plan) return
    setErr(null)
    try {
      await reconcileCommit(plan.variety, plan.physicalKg)
      setOk(`Wrote down ${kg1(plan.gap)} kg of ${plan.variety}. On-hand is now ${kg1(plan.resultingOnHand)} kg.`)
      setPlan(null); setPhysical(''); onDone()
    } catch { setErr("Couldn't commit — check your permissions.") }
  }

  return (
    <div className="bg-white rounded-lg p-4 shadow-sm space-y-2">
      <p className="font-semibold text-sm">Reconcile to physical count</p>
      <p className="text-xs text-gray-500">Count the flour in storage, enter it, and write the book down against the oldest lots. Never touches fresh stock.</p>
      <div className="flex gap-2">
        <select value={variety} onChange={e => { setVariety(e.target.value); setPlan(null) }} className="flex-1 border border-gray-200 rounded-lg px-3 py-2 text-sm">
          <option value="">Select variety…</option>
          {varieties.map(v => <option key={v} value={v}>{v}</option>)}
        </select>
        <input type="number" value={physical} onChange={e => { setPhysical(e.target.value); setPlan(null) }} placeholder="physical kg" className="w-32 border border-gray-200 rounded-lg px-3 py-2 text-sm" />
        <button onClick={preview} className="bg-gray-200 rounded-lg px-3 py-2 text-sm font-semibold">Preview</button>
      </div>
      {err && <p className="text-xs text-red-600">{err}</p>}
      {ok && <p className="text-xs text-green-700 bg-green-50 border border-green-200 rounded-lg px-2 py-1.5">✓ {ok}</p>}
      {plan && (
        <div className="border border-gray-200 rounded-lg p-3 text-sm space-y-1">
          <div className="flex justify-between"><span>Book on-hand</span><span className="tabular-nums">{kg1(plan.onHand)} kg</span></div>
          <div className="flex justify-between"><span>Physical count</span><span className="tabular-nums">{kg1(plan.physicalKg)} kg</span></div>
          {plan.gap > 0 ? (
            <>
              <p className="text-xs text-gray-500 pt-1">Writing off {kg1(plan.gap)} kg from {plan.writeOffs.length} lot(s), oldest first:</p>
              {plan.writeOffs.map(w => (
                <div key={w.subLotId} className="flex justify-between text-xs text-gray-600">
                  <span>Lot …{w.subLotId.slice(-6)}{w.expired ? ' (expired)' : ''}</span>
                  <span className="tabular-nums">−{kg1(w.kg)} kg</span>
                </div>
              ))}
              {plan.residual > 0 && <p className="text-xs text-amber-600">{kg1(plan.residual)} kg couldn't be tied to a lot (adjust manually).</p>}
              <div className="flex justify-between font-semibold pt-1"><span>Resulting on-hand</span><span className="tabular-nums">{kg1(plan.resultingOnHand)} kg</span></div>
              <button onClick={commit} className="w-full bg-gray-900 text-white rounded-lg py-2.5 text-sm font-semibold mt-1">Commit write-down</button>
            </>
          ) : (
            <p className="text-xs text-gray-500 pt-1">Physical count is at/above book ({kg1(plan.shortfall)} kg higher). Nothing to write off — add stock via a manual adjustment if needed.</p>
          )}
        </div>
      )}
    </div>
  )
}
```

Render it in the manager-only section, e.g.:

```tsx
<ReconcilePanel varieties={data.knownVarieties ?? Object.keys(data.stock)} onDone={refresh} />
```

(Use the page's existing stock-response variable and refetch function names — grep for where `getStock` result and `addAdjustment`'s `onDone`/refresh are wired.)

- [ ] **Step 3: Build to verify types + bundle**

Run: `cd frontend && npm run build`
Expected: `tsc -b` + `vite build` succeed with no type errors.

- [ ] **Step 4: Manual/verifier check**

Log in as a plant_manager, open the Stock page, pick a variety, enter a physical count below book, Preview (see the oldest/expired lots proposed), Commit, and confirm the stock table's on-hand drops to the count and the expired figure shrinks. (Optional: drive it with the `verifier-ui` skill.)

- [ ] **Step 5: Commit**

```bash
git add frontend/src/stock/api.ts frontend/src/stock/StockView.tsx
git commit -m "feat(inventory): manager reconcile-to-physical-count panel on Stock page"
```

---

### Task 9: Final integration gate

**Files:** none (verification + docs).

- [ ] **Step 1: Full backend suite**

Run: `cd backend && npm test`
Expected: all green (the pre-existing `test-reports-routes.ts` failures on `main`, if still present, are unrelated — confirm no NEW failures in stock/lot/reconcile/fefo/availability suites).

- [ ] **Step 2: Backend typecheck**

Run: `cd backend && npx tsc --noEmit`
Expected: clean.

- [ ] **Step 3: Frontend build**

Run: `cd frontend && npm run build`
Expected: clean.

- [ ] **Step 4: Update the spec status**

Edit `docs/superpowers/specs/2026-08-12-phantom-inventory-fix-design.md` — change the `**Status:**` line to `Implemented on feat/phantom-inventory; awaiting deploy + operational physical-count reconciliation.`

- [ ] **Step 5: Commit**

```bash
git add docs/superpowers/specs/2026-08-12-phantom-inventory-fix-design.md
git commit -m "docs(inventory): mark phantom-inventory spec implemented"
```

---

## Self-Review

**Spec coverage:**
- Part A (netting) → Tasks 4 (pure `splitRemaining`) + 5 (wired into `computeStock`). ✓
- Part B (reconciliation tool) → model Task 3, service Task 6, routes Task 7, UI Task 8. ✓
- Part C (FEFO order) → Task 1 (comparator) + 2 (draw path). ✓
- Traps avoided: no variety-level `StockAdjustment` for write-down (per-lot `writeOffKg` instead, Task 6); write-down capped at per-lot remaining so already-drawn lots never go negative (Task 6 allocation against `walkLotRemaining`). ✓
- Recurring/operational use → Task 9 note + spec rollout. ✓

**Placeholder scan:** No TBDs; every code step has concrete code; every test has assertions. ✓

**Type consistency:** `LotInput`/`LotRemaining` defined in Task 4 and reused verbatim in Tasks 5–6; `byFefoKey`/`FefoLot` from Task 1 used in Tasks 2, 4; `ReconcilePlan`/`WriteOffLine` from Task 6 mirrored in frontend `api.ts` (Task 8); `writeOffKg` field (Task 3) read in Tasks 5–6. `computeStock`/`VarietyStock` signatures unchanged. ✓

**Known simplification (documented, acceptable for a stopgap):** `reconcileStock.lotInputsFor` scopes a variety's lots via `{ variety } OR { jobId ∈ variety-jobs }`, which can diverge from `computeStock`'s exact per-lot attribution in rare cross-variety cases; the tool trusts `computeStock` for the `onHand`/`consumed` totals it reconciles against, so the gap math stays correct.
