# M5 Slice 4a — In-House Consumption + Product→Raw Mapping/Integrity Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Auto-deduct raw-material stock when an `in_house` job mills (single-grain whole, blend split by recipe), driven by a product→raw mapping that prefers explicit ObjectId refs over the variety string-match, with the catalog's `varietyKey` entered via dropdown (not free text).

**Architecture:** A pure resolver (`resolveMapping`) reads `ProductConfig` and returns how a job's raw material(s) are found; a DB orchestrator (`consumeInHouseMilling`) runs at `miller_milling` completion inside `applyCompletionEffects`, reads the lot(s) the QM declared at `qm_grain_inspection`, writes append-only `consumption` rows to `RawMaterialLedger`, exhausts depleted lots, and flags discrepancies instead of silently proceeding. The mapping/integrity layer (config fields, resolver precedence, varietyKey dropdown, product→raw editor, unmatched-variety warning) is mode-agnostic and lands here; the repack/outsourced *debit hook* is deferred (see "Slice 4b — Deferred").

**Tech Stack:** Express 5 + TypeScript + Mongoose; React 19 + Vite + Tailwind v4; Vitest (`src/**/test-*.ts`, `vitest run`).

## Global Constraints

- `orgId` always from `res.locals.orgId`; `createdBy`/`updatedBy` from `res.locals.uid` — NEVER from `req.body`.
- Explicit field allowlists on all `Model.create()`/`$set` — no `...req.body` spreads.
- Append-only ledger: remaining/on-hand are DERIVED (`Σ delta`); never store a running balance.
- Opaque error codes to client; details `console.error` server-side only.
- Backend verify: `cd backend && npx tsc --noEmit && npm test`. Frontend verify: `cd frontend && npm run build` (NOT `tsc --noEmit`).
- Test file naming: `backend/src/test-<name>.ts` (vitest `include: src/**/test-*.ts`). DB tests call `await connectDB()`; pure tests don't.
- Flag type for any consumption fault = `stock_discrepancy`, `source: 'consumption'`, `severity: 'warning'`, `audience: ['inventory_manager']`.
- Idempotency rule: `in_house` has exactly one debit hook (`miller_milling`), so "a `consumption` ledger row already exists for this `jobId`" ⇒ already debited ⇒ skip.

---

## Slice 4b — Deferred (separate slice; do NOT build here)

**The current repack/outsourced workflow graphs in `workflows/flour.ts` are wrong** (Tahsin, 2026-06-22) — the two modes are effectively swapped, and fixing them is a **production-mode** concern upstream of (and separable from) raw-material consumption. Corrected model, mapped to real task types:

- **repack** = intermediate goods (bulk flour received, packed in-house). Starts at the intermediate-goods quality check and runs the packing line: `qm_flour_moisture_test` ("Intermediate Goods Quality Check", seq 16) → `qm_release_batch_code` → print/code/`packer_fill_pouches`/seal → `qm_metal_detection` → `qm_qc_gate_2` → `packer_box_and_carton` → `dispatcher_dispatch`. **Debit at `packer_fill_pouches`** (packed weight). Current code (`flour.ts:71-75`, receive → incoming-QC → box → dispatch, no packing line) is wrong — it omits the whole packing line.
- **outsourced** = finished sealed goods received. Starts at **QC Gate 2** (post-seal): `qm_qc_gate_2` (seq 26) → `packer_box_and_carton` → `dispatcher_dispatch`. **Debit at `dispatcher_dispatch`** (dispatched weight). Current code (`flour.ts:58-63`, receive → incoming-QC → full packing → dispatch) is wrong — it re-runs packing on already-packed goods.

**Consumption modeling implication (open decision):** both corrected modes consume *already-processed* stock (intermediate flour / finished pouches), not raw grain. MFlow already tracks that as per-variety intermediate-goods stock (`StockAdjustment`/`StockView`, keyed by `grainVariety`); `inventory_receive_goods` already writes an `outsourced_receipt` *into* it (`taskEngine.ts:282-292`). So repack/outsourced consumption most likely becomes a **`StockAdjustment` (−) row against the existing variety stock** at fill/dispatch — NOT a `RawMaterialLedger` debit, and **NOT requiring a `ProductConfig.rawMaterialId` link or a `RawMaterial` catalog entry** (the variety string already keys the stock). If confirmed, the resolver's `direct`/`unconfigured` branches (Task 2) are 4b-only and likely get dropped.

**Also note — dispatch path split:** the M6 Challan "Dispatch" button calls `completeDispatchTask` (`taskEngine.ts:170`), which does **not** run `applyCompletionEffects`. Any dispatch-time debit (outsourced) must also hook `completeDispatchTask`, or it never fires for Challan-dispatched jobs.

4b sequence, once the modeling is confirmed: (1) rewrite repack/outsourced graphs in `flour.ts` + regenerate task tests; (2) add the `StockAdjustment` consumption row at the mode's trigger task. This plan (4a) covers only `in_house` grain→flour milling, which genuinely *is* a raw-material draw and is unaffected.

---

## File Structure

- `backend/src/models/ProductConfig.ts` — **modify**: add `rawMaterialId` (1:1) + `grainRecipe` (blend) fields.
- `backend/src/services/rawConsumption.ts` — **create**: pure `resolveMapping`, `splitBlend`; DB `consumeInHouseMilling`, `declaredLotsForJob`.
- `backend/src/services/taskEngine.ts` — **modify** `applyCompletionEffects`: call `consumeInHouseMilling` after the `miller_milling` rollup.
- `backend/src/routes/productConfig.ts` — **modify**: `POST /:productKey/raw-mapping` to save the mapping; extend `GET /` to expose mapping + `unmatchedVarieties`.
- `backend/src/routes/rawMaterials.ts` — **modify**: `GET /trace/lot/:lotId` (forward) + `GET /trace/batch/:batchCode` (backward).
- `frontend/src/rawmaterials/RawMaterialsConfigPage.tsx` — **modify**: `varietyKey` free-text → dropdown over product keys.
- `frontend/src/config/ProductConfigPage.tsx` — **modify**: add product→raw editor (1:1 picker + recipe rows).
- `frontend/src/tasks/forms/GrainInspectionForm.tsx` — **modify**: declare a lot per component (dropdown of open lots).
- Test files: `test-raw-consumption.ts` (pure), `test-raw-consumption-milling.ts` (DB), `test-product-config-raw-mapping.ts` (DB/route), `test-raw-trace.ts` (DB).

---

### Task 1: ProductConfig mapping fields

**Files:**
- Modify: `backend/src/models/ProductConfig.ts`
- Test: `backend/src/test-product-config-raw-mapping.ts`

**Interfaces:**
- Produces: `ProductConfig.rawMaterialId?: ObjectId`, `ProductConfig.grainRecipe?: { rawMaterialId: ObjectId; fraction: number }[]`.

- [ ] **Step 1: Write the failing test**

```ts
// backend/src/test-product-config-raw-mapping.ts
import { test } from 'vitest'
import assert from 'assert'
import mongoose from 'mongoose'
import { connectDB } from './db'
import ProductConfig from './models/ProductConfig'

test('ProductConfig persists rawMaterialId + grainRecipe', async () => {
  await connectDB()
  const a = new mongoose.Types.ObjectId(), b = new mongoose.Types.ObjectId()
  await ProductConfig.create({ orgId: 'qa', productKey: 'multigrain', kgPerDrum: 70, updatedBy: 'qa',
    grainRecipe: [{ rawMaterialId: a, fraction: 0.6 }, { rawMaterialId: b, fraction: 0.4 }] })
  await ProductConfig.create({ orgId: 'qa', productKey: 'turmeric', kgPerDrum: 50, updatedBy: 'qa',
    rawMaterialId: a })
  const blend = await ProductConfig.findOne({ orgId: 'qa', productKey: 'multigrain' }).lean()
  assert.equal(blend!.grainRecipe!.length, 2)
  assert.equal(blend!.grainRecipe![0].fraction, 0.6)
  const direct = await ProductConfig.findOne({ orgId: 'qa', productKey: 'turmeric' }).lean()
  assert.equal(String(direct!.rawMaterialId), String(a))
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && npx vitest run src/test-product-config-raw-mapping.ts`
Expected: FAIL — `grainRecipe`/`rawMaterialId` stripped (not in schema), `blend.grainRecipe` is undefined.

- [ ] **Step 3: Add the fields**

In `backend/src/models/ProductConfig.ts`, inside the schema object after `needsReview`:

```ts
  // M5 Slice 4 — product→raw mapping (at most one populated; both absent = in_house single-grain).
  rawMaterialId: { type: mongoose.Schema.Types.ObjectId, ref: 'RawMaterial' }, // repack/outsourced 1:1
  grainRecipe: [{
    _id: false,
    rawMaterialId: { type: mongoose.Schema.Types.ObjectId, ref: 'RawMaterial', required: true },
    fraction: { type: Number, required: true },                                // in_house blend; Σ ≈ 1
  }],
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd backend && npx vitest run src/test-product-config-raw-mapping.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add backend/src/models/ProductConfig.ts backend/src/test-product-config-raw-mapping.ts
git commit -m "feat(m5): ProductConfig raw-material mapping fields (rawMaterialId + grainRecipe)"
```

---

### Task 2: `resolveMapping` — precedence resolver (pure)

**Files:**
- Create: `backend/src/services/rawConsumption.ts`
- Test: `backend/src/test-raw-consumption.ts`

**Interfaces:**
- Produces:
  ```ts
  export type Mapping =
    | { kind: 'single' }                                              // in_house single-grain, variety match
    | { kind: 'blend'; components: { rawMaterialId: string; fraction: number }[] }
    | { kind: 'direct'; rawMaterialId: string }                       // repack/outsourced 1:1
    | { kind: 'unconfigured' }                                        // repack/outsourced with no link → flag
  export function resolveMapping(
    cfg: { rawMaterialId?: unknown; grainRecipe?: { rawMaterialId: unknown; fraction: number }[] } | null,
    mode: 'in_house' | 'outsourced' | 'repack',
  ): Mapping
  ```

- [ ] **Step 1: Write the failing test**

```ts
// backend/src/test-raw-consumption.ts
import { test } from 'vitest'
import assert from 'assert'
import { resolveMapping } from './services/rawConsumption'

test('blend recipe wins (precedence 1)', () => {
  const m = resolveMapping({ grainRecipe: [{ rawMaterialId: 'a', fraction: 0.6 }, { rawMaterialId: 'b', fraction: 0.4 }] }, 'in_house')
  assert.deepEqual(m, { kind: 'blend', components: [{ rawMaterialId: 'a', fraction: 0.6 }, { rawMaterialId: 'b', fraction: 0.4 }] })
})
test('explicit rawMaterialId → direct (precedence 2)', () => {
  assert.deepEqual(resolveMapping({ rawMaterialId: 'x' }, 'repack'), { kind: 'direct', rawMaterialId: 'x' })
})
test('in_house with neither → single (variety match)', () => {
  assert.deepEqual(resolveMapping(null, 'in_house'), { kind: 'single' })
  assert.deepEqual(resolveMapping({}, 'in_house'), { kind: 'single' })
})
test('repack/outsourced with neither → unconfigured', () => {
  assert.deepEqual(resolveMapping(null, 'repack'), { kind: 'unconfigured' })
  assert.deepEqual(resolveMapping({}, 'outsourced'), { kind: 'unconfigured' })
})
test('empty recipe array is ignored', () => {
  assert.deepEqual(resolveMapping({ grainRecipe: [] }, 'in_house'), { kind: 'single' })
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && npx vitest run src/test-raw-consumption.ts`
Expected: FAIL — module `./services/rawConsumption` not found.

- [ ] **Step 3: Write minimal implementation**

```ts
// backend/src/services/rawConsumption.ts
export type Mapping =
  | { kind: 'single' }
  | { kind: 'blend'; components: { rawMaterialId: string; fraction: number }[] }
  | { kind: 'direct'; rawMaterialId: string }
  | { kind: 'unconfigured' }

// Precedence: grainRecipe (blend) → rawMaterialId (direct) → in_house single-grain → unconfigured.
export function resolveMapping(
  cfg: { rawMaterialId?: unknown; grainRecipe?: { rawMaterialId: unknown; fraction: number }[] } | null,
  mode: 'in_house' | 'outsourced' | 'repack',
): Mapping {
  const recipe = cfg?.grainRecipe
  if (recipe && recipe.length > 0) {
    return { kind: 'blend', components: recipe.map(c => ({ rawMaterialId: String(c.rawMaterialId), fraction: Number(c.fraction) })) }
  }
  if (cfg?.rawMaterialId) return { kind: 'direct', rawMaterialId: String(cfg.rawMaterialId) }
  if (mode === 'in_house') return { kind: 'single' }
  return { kind: 'unconfigured' }
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd backend && npx vitest run src/test-raw-consumption.ts`
Expected: PASS (5 tests).

- [ ] **Step 5: Commit**

```bash
git add backend/src/services/rawConsumption.ts backend/src/test-raw-consumption.ts
git commit -m "feat(m5): resolveMapping precedence resolver (recipe→direct→single→unconfigured)"
```

---

### Task 3: `splitBlend` — allocate milled qty across declared lots (pure)

**Files:**
- Modify: `backend/src/services/rawConsumption.ts`
- Test: `backend/src/test-raw-consumption.ts`

**Interfaces:**
- Consumes: `Mapping` (Task 2).
- Produces:
  ```ts
  export interface DeclaredLot { lotId: string; rawMaterialId: string }
  export interface Debit { lotId: string; rawMaterialId: string; qty: number }
  // Maps each blend component (by rawMaterialId) to its declared lot and qty = milledTotalKg × fraction.
  // Returns { debits, missing } — missing = component rawMaterialIds with no declared lot.
  export function splitBlend(
    milledTotalKg: number,
    components: { rawMaterialId: string; fraction: number }[],
    declared: DeclaredLot[],
  ): { debits: Debit[]; missing: string[] }
  ```

- [ ] **Step 1: Write the failing test**

```ts
// append to backend/src/test-raw-consumption.ts
import { splitBlend } from './services/rawConsumption'

test('splitBlend maps each component to its declared lot by rawMaterialId', () => {
  const r = splitBlend(100, [{ rawMaterialId: 'a', fraction: 0.6 }, { rawMaterialId: 'b', fraction: 0.4 }],
    [{ lotId: 'L-A', rawMaterialId: 'a' }, { lotId: 'L-B', rawMaterialId: 'b' }])
  assert.deepEqual(r.missing, [])
  assert.deepEqual(r.debits, [
    { lotId: 'L-A', rawMaterialId: 'a', qty: 60 },
    { lotId: 'L-B', rawMaterialId: 'b', qty: 40 },
  ])
})
test('splitBlend reports a component with no declared lot as missing', () => {
  const r = splitBlend(100, [{ rawMaterialId: 'a', fraction: 0.6 }, { rawMaterialId: 'b', fraction: 0.4 }],
    [{ lotId: 'L-A', rawMaterialId: 'a' }])
  assert.deepEqual(r.missing, ['b'])
  assert.deepEqual(r.debits, [{ lotId: 'L-A', rawMaterialId: 'a', qty: 60 }])
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && npx vitest run src/test-raw-consumption.ts`
Expected: FAIL — `splitBlend` not exported.

- [ ] **Step 3: Add the implementation**

Append to `backend/src/services/rawConsumption.ts`:

```ts
export interface DeclaredLot { lotId: string; rawMaterialId: string }
export interface Debit { lotId: string; rawMaterialId: string; qty: number }

export function splitBlend(
  milledTotalKg: number,
  components: { rawMaterialId: string; fraction: number }[],
  declared: DeclaredLot[],
): { debits: Debit[]; missing: string[] } {
  const byMaterial = new Map(declared.map(d => [d.rawMaterialId, d.lotId]))
  const debits: Debit[] = []
  const missing: string[] = []
  for (const c of components) {
    const lotId = byMaterial.get(c.rawMaterialId)
    if (!lotId) { missing.push(c.rawMaterialId); continue }
    debits.push({ lotId, rawMaterialId: c.rawMaterialId, qty: milledTotalKg * c.fraction })
  }
  return { debits, missing }
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd backend && npx vitest run src/test-raw-consumption.ts`
Expected: PASS (7 tests total).

- [ ] **Step 5: Commit**

```bash
git add backend/src/services/rawConsumption.ts backend/src/test-raw-consumption.ts
git commit -m "feat(m5): splitBlend allocates milled qty across declared blend lots"
```

---

### Task 4: `declaredLotsForJob` + `consumeInHouseMilling` — DB orchestrator

**Files:**
- Modify: `backend/src/services/rawConsumption.ts`
- Test (create): `backend/src/test-raw-consumption-milling.ts`

**Interfaces:**
- Consumes: `resolveMapping` (Task 2), `splitBlend` (Task 3), `DeclaredLot` (Task 3).
- Produces:
  ```ts
  // Reads the lots the QM declared at qm_grain_inspection (completionData.declaredLots: [{lotId, rawMaterialId}]).
  export async function declaredLotsForJob(orgId: string, jobId: string): Promise<DeclaredLot[]>
  // Runs at miller_milling completion: debits the declared lot(s) by milled qty, exhausts depleted lots,
  // flags discrepancies. Idempotent (skips if a consumption row already exists for the job). in_house only.
  export async function consumeInHouseMilling(orgId: string, jobId: string, userId: string): Promise<void>
  ```

**Behavior contract:**
- **Idempotency:** if any `RawMaterialLedger` row with `{ orgId, jobId, reason: 'consumption' }` exists ⇒ already debited ⇒ return immediately.
- Re-reads `ProductionJob` for `milledTotalKg`, `grainVariety`, `productionMode`. If `productionMode !== 'in_house'` or `milledTotalKg` not a positive finite number ⇒ return (no-op).
- Resolves `ProductConfig` for the job's `grainVariety` → `resolveMapping(cfg, 'in_house')`.
  - `single`: require exactly one declared lot. If `declared.length !== 1` ⇒ emit `stock_discrepancy` flag, return (no debit). Else debit `milledTotalKg` from that one lot.
  - `blend`: `splitBlend(milledTotalKg, mapping.components, declared)`; write the matched `debits`; if `missing.length > 0` emit a `stock_discrepancy` flag naming the missing materials (still write the matched debits).
  - `direct` / `unconfigured`: no-op (Slice 4b territory; `miller_milling` should never reach these for in_house, defensive).
- For each debit: create `RawMaterialLedger` `{ orgId, rawMaterialId, lotId, delta: -qty, reason: 'consumption', jobId, createdBy: userId }`.
- After writing debits, recompute each affected lot's remaining (`Σ delta` for its `lotId`). If `remaining <= 0` set its `GrainLot.status = 'exhausted'`. If `remaining < 0` also emit a `stock_discrepancy` over-consumption flag.
- Flag shape (per Global Constraints): `emitFlag({ orgId, type: 'stock_discrepancy', source: 'consumption', severity: 'warning', audience: ['inventory_manager'], message, payload: { jobId }, createdBy: userId })`.

- [ ] **Step 1: Write the failing test**

```ts
// backend/src/test-raw-consumption-milling.ts
import { test } from 'vitest'
import assert from 'assert'
import mongoose from 'mongoose'
import { connectDB } from './db'
import RawMaterial from './models/RawMaterial'
import GrainLot from './models/GrainLot'
import RawMaterialLedger from './models/RawMaterialLedger'
import ProductConfig from './models/ProductConfig'
import ProductionJob from './models/ProductionJob'
import Task from './models/Task'
import SystemFlag from './models/SystemFlag'
import { consumeInHouseMilling } from './services/rawConsumption'

// Helper: seed a raw material + an open lot with a receipt ledger row of `qty` kg.
async function seedLot(orgId: string, varietyKey: string, lotId: string, qty: number) {
  const rm = await RawMaterial.create({ orgId, name: varietyKey, varietyKey, createdBy: 'qa' })
  await GrainLot.create({ orgId, rawMaterialId: rm._id, lotId, qtyReceived: qty, status: 'open', receivedBy: 'qa' })
  await RawMaterialLedger.create({ orgId, rawMaterialId: rm._id, lotId, delta: qty, reason: 'receipt', createdBy: 'qa' })
  return rm._id
}
async function seedJob(orgId: string, grainVariety: string, milledTotalKg: number, declaredLots: unknown[]) {
  const job = await ProductionJob.create({ orgId, product: grainVariety, grainVariety, productionMode: 'in_house', milledTotalKg, createdBy: 'qa' })
  await Task.create({ orgId, jobId: job._id, taskType: 'qm_grain_inspection', roleRequired: 'quality_manager', sequence: 2, status: 'done', completionData: { declaredLots } })
  return job
}

test('single-grain in_house: debits the one declared lot by milled total, exhausts when depleted', async () => {
  await connectDB()
  const orgId = 'qa-c4-single'
  const rmId = await seedLot(orgId, 'ragi', 'GRN-RAGI-1', 100)
  const job = await seedJob(orgId, 'ragi', 100, [{ lotId: 'GRN-RAGI-1', rawMaterialId: String(rmId) }])
  await ProductConfig.create({ orgId, productKey: 'ragi', kgPerDrum: 70, updatedBy: 'qa' })

  await consumeInHouseMilling(orgId, String(job._id), 'qa')

  const rows = await RawMaterialLedger.find({ orgId, jobId: job._id, reason: 'consumption' }).lean()
  assert.equal(rows.length, 1)
  assert.equal(rows[0].delta, -100)
  assert.equal(rows[0].lotId, 'GRN-RAGI-1')
  const lot = await GrainLot.findOne({ orgId, lotId: 'GRN-RAGI-1' }).lean()
  assert.equal(lot!.status, 'exhausted')
})

test('idempotent: a second call writes no new consumption rows', async () => {
  await connectDB()
  const orgId = 'qa-c4-idem'
  const rmId = await seedLot(orgId, 'ragi', 'GRN-RAGI-2', 200)
  const job = await seedJob(orgId, 'ragi', 100, [{ lotId: 'GRN-RAGI-2', rawMaterialId: String(rmId) }])
  await ProductConfig.create({ orgId, productKey: 'ragi', kgPerDrum: 70, updatedBy: 'qa' })

  await consumeInHouseMilling(orgId, String(job._id), 'qa')
  await consumeInHouseMilling(orgId, String(job._id), 'qa')

  const rows = await RawMaterialLedger.find({ orgId, jobId: job._id, reason: 'consumption' }).lean()
  assert.equal(rows.length, 1)
})

test('blend: splits milled total across declared lots by recipe fraction', async () => {
  await connectDB()
  const orgId = 'qa-c4-blend'
  const a = await seedLot(orgId, 'wheat', 'GRN-W-1', 100)
  const b = await seedLot(orgId, 'ragi', 'GRN-R-1', 100)
  const job = await seedJob(orgId, 'multigrain', 100, [
    { lotId: 'GRN-W-1', rawMaterialId: String(a) }, { lotId: 'GRN-R-1', rawMaterialId: String(b) }])
  await ProductConfig.create({ orgId, productKey: 'multigrain', kgPerDrum: 70, updatedBy: 'qa',
    grainRecipe: [{ rawMaterialId: a, fraction: 0.6 }, { rawMaterialId: b, fraction: 0.4 }] })

  await consumeInHouseMilling(orgId, String(job._id), 'qa')

  const rows = await RawMaterialLedger.find({ orgId, jobId: job._id, reason: 'consumption' }).sort({ lotId: 1 }).lean()
  assert.equal(rows.length, 2)
  const byLot = Object.fromEntries(rows.map(r => [r.lotId, r.delta]))
  assert.equal(byLot['GRN-W-1'], -60)
  assert.equal(byLot['GRN-R-1'], -40)
})

test('single with wrong declared-lot count emits a discrepancy flag and debits nothing', async () => {
  await connectDB()
  const orgId = 'qa-c4-flag'
  await seedLot(orgId, 'ragi', 'GRN-RAGI-3', 100)
  const job = await seedJob(orgId, 'ragi', 100, []) // no declared lots
  await ProductConfig.create({ orgId, productKey: 'ragi', kgPerDrum: 70, updatedBy: 'qa' })

  await consumeInHouseMilling(orgId, String(job._id), 'qa')

  const rows = await RawMaterialLedger.find({ orgId, jobId: job._id, reason: 'consumption' }).lean()
  assert.equal(rows.length, 0)
  const flag = await SystemFlag.findOne({ orgId, type: 'stock_discrepancy', 'payload.jobId': String(job._id) }).lean()
  assert.ok(flag, 'expected a stock_discrepancy flag')
  assert.equal(flag!.source, 'consumption')
  assert.equal(flag!.severity, 'warning')
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && npx vitest run src/test-raw-consumption-milling.ts`
Expected: FAIL — `consumeInHouseMilling` not exported.

- [ ] **Step 3: Add the implementation**

Append to `backend/src/services/rawConsumption.ts`:

```ts
import RawMaterialLedger from '../models/RawMaterialLedger'
import GrainLot from '../models/GrainLot'
import ProductConfig from '../models/ProductConfig'
import ProductionJob from '../models/ProductionJob'
import Task from '../models/Task'
import { emitFlag } from './flags'

export async function declaredLotsForJob(orgId: string, jobId: string): Promise<DeclaredLot[]> {
  const insp = await Task.findOne({ orgId, jobId, taskType: 'qm_grain_inspection' }).select('completionData').lean()
  const raw = (insp?.completionData as { declaredLots?: unknown })?.declaredLots
  if (!Array.isArray(raw)) return []
  return raw
    .map(d => ({ lotId: String((d as { lotId?: unknown }).lotId ?? ''), rawMaterialId: String((d as { rawMaterialId?: unknown }).rawMaterialId ?? '') }))
    .filter(d => d.lotId && d.rawMaterialId)
}

async function lotRemaining(orgId: string, lotId: string): Promise<number> {
  const rows = await RawMaterialLedger.find({ orgId, lotId }).select('delta').lean()
  return rows.reduce((sum, r) => sum + (r.delta as number), 0)
}

async function flagDiscrepancy(orgId: string, jobId: string, userId: string, message: string) {
  await emitFlag({
    orgId, type: 'stock_discrepancy', source: 'consumption', severity: 'warning',
    audience: ['inventory_manager'], message, payload: { jobId }, createdBy: userId,
  })
}

export async function consumeInHouseMilling(orgId: string, jobId: string, userId: string): Promise<void> {
  // Idempotency: one debit hook per in_house job.
  const already = await RawMaterialLedger.exists({ orgId, jobId, reason: 'consumption' })
  if (already) return

  const job = await ProductionJob.findOne({ _id: jobId, orgId }).select('milledTotalKg grainVariety productionMode').lean()
  if (!job) return
  const mode = (job.productionMode as string) ?? 'in_house'
  if (mode !== 'in_house') return
  const milledTotalKg = Number(job.milledTotalKg)
  if (!Number.isFinite(milledTotalKg) || milledTotalKg <= 0) return

  const cfg = await ProductConfig.findOne({ orgId, productKey: job.grainVariety }).select('rawMaterialId grainRecipe').lean()
  const mapping = resolveMapping(cfg as { rawMaterialId?: unknown; grainRecipe?: { rawMaterialId: unknown; fraction: number }[] } | null, 'in_house')
  const declared = await declaredLotsForJob(orgId, jobId)

  let debits: Debit[] = []
  if (mapping.kind === 'single') {
    if (declared.length !== 1) {
      await flagDiscrepancy(orgId, jobId, userId, `In-house milling consumed ${milledTotalKg} kg but ${declared.length} lot(s) were declared at grain inspection — expected exactly 1. No stock was deducted.`)
      return
    }
    debits = [{ lotId: declared[0].lotId, rawMaterialId: declared[0].rawMaterialId, qty: milledTotalKg }]
  } else if (mapping.kind === 'blend') {
    const r = splitBlend(milledTotalKg, mapping.components, declared)
    debits = r.debits
    if (r.missing.length > 0) {
      await flagDiscrepancy(orgId, jobId, userId, `Blend milling: no lot declared for material(s) ${r.missing.join(', ')} — those portions were not deducted.`)
    }
  } else {
    return // direct / unconfigured → Slice 4b
  }

  for (const d of debits) {
    await RawMaterialLedger.create({
      orgId, rawMaterialId: d.rawMaterialId, lotId: d.lotId, delta: -d.qty,
      reason: 'consumption', jobId, createdBy: userId,
    })
  }

  // Exhaust depleted lots; flag over-consumption.
  for (const lotId of [...new Set(debits.map(d => d.lotId))]) {
    const remaining = await lotRemaining(orgId, lotId)
    if (remaining <= 0) {
      await GrainLot.findOneAndUpdate({ orgId, lotId, status: 'open' }, { $set: { status: 'exhausted' } })
    }
    if (remaining < 0) {
      await flagDiscrepancy(orgId, jobId, userId, `Lot ${lotId} over-consumed by ${Math.abs(remaining)} kg — on-hand is negative. Verify declared lots / milled quantity.`)
    }
  }
}
```

> **Implementer note:** `RawMaterialLedger.create` does NOT set `rawMaterialId` from a Mongoose doc in the blend test — pass the string from the declared lot. Cast as needed; the schema field is an ObjectId ref and accepts a 24-char hex string.

- [ ] **Step 4: Run test to verify it passes**

Run: `cd backend && npx vitest run src/test-raw-consumption-milling.ts`
Expected: PASS (4 tests).

- [ ] **Step 5: Commit**

```bash
git add backend/src/services/rawConsumption.ts backend/src/test-raw-consumption-milling.ts
git commit -m "feat(m5): consumeInHouseMilling debits declared lots at milling (single+blend, idempotent)"
```

---

### Task 5: taskEngine hook — fire consumption at `miller_milling` completion

**Files:**
- Modify: `backend/src/services/taskEngine.ts`
- Test: extend `backend/src/test-raw-consumption-milling.ts` (integration via `completeTask`) — OR a focused unit asserting the hook is invoked. Use the integration approach below.

**Context:** `applyCompletionEffects` (taskEngine.ts ~line 185) already does the `miller_milling` rollup that persists `ProductionJob.milledTotalKg` (lines 189-196). The consumption call goes immediately after that update, inside the same `if (task.taskType === 'miller_milling')` block, so `milledTotalKg` is already written when `consumeInHouseMilling` re-reads the job. It must be **non-fatal** (a consumption failure cannot block milling completion) — mirror the existing `maybeCompletePo` try/catch pattern in `completeDispatchTask` (line 174).

- [ ] **Step 1: Write the failing test**

```ts
// append to backend/src/test-raw-consumption-milling.ts
import { completeTask } from './services/taskEngine'   // adjust to the real exported entry if different
import MillRun from './models/MillRun'

test('completing miller_milling triggers consumption end-to-end', async () => {
  await connectDB()
  const orgId = 'qa-c5-e2e'
  const rmId = await seedLot(orgId, 'ragi', 'GRN-E2E-1', 100)
  const job = await ProductionJob.create({ orgId, product: 'ragi', grainVariety: 'ragi', productionMode: 'in_house', createdBy: 'qa' })
  await Task.create({ orgId, jobId: job._id, taskType: 'qm_grain_inspection', roleRequired: 'quality_manager', sequence: 2, status: 'done', completionData: { declaredLots: [{ lotId: 'GRN-E2E-1', rawMaterialId: String(rmId) }] } })
  await MillRun.create({ orgId, jobId: job._id, hopperLoads: [{ kg: 80 }] })
  const milling = await Task.create({ orgId, jobId: job._id, taskType: 'miller_milling', roleRequired: 'miller', sequence: 10, status: 'in_progress' })

  await completeTask(orgId, String(milling._id), 'miller-uid', { result: 'pass' })

  const rows = await RawMaterialLedger.find({ orgId, jobId: job._id, reason: 'consumption' }).lean()
  assert.equal(rows.length, 1)
  assert.equal(rows[0].delta, -80)
})
```

> **Implementer note:** verify `completeTask`'s real signature/exports against taskEngine.ts before writing — the Explore reference shows `completeTask` calls `applyCompletionEffects` at line 163, and `MillRun.hopperLoads` is `[{ kg }]`. Adjust the seed (claimed-by/assignment fields, dependency unlocking) to whatever `completeTask` requires to accept the completion; if completeTask demands a fuller task graph, fall back to asserting the hook by calling the milling rollup path directly and document why.

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && npx vitest run src/test-raw-consumption-milling.ts`
Expected: FAIL — no consumption row (hook not wired).

- [ ] **Step 3: Wire the hook**

In `backend/src/services/taskEngine.ts`, at the top with the other service imports:
```ts
import { consumeInHouseMilling } from './rawConsumption'
```
Inside `applyCompletionEffects`, in the existing `if (task.taskType === 'miller_milling') { … }` block, **after** the `ProductionJob.findByIdAndUpdate(task.jobId, { milledTotalKg })` line:
```ts
  try { await consumeInHouseMilling(task.orgId, String(task.jobId), userId) }
  catch (err) { console.error('[consumeInHouseMilling] non-fatal:', err) }
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd backend && npx vitest run src/test-raw-consumption-milling.ts` then full `npm test`.
Expected: PASS; no regressions.

- [ ] **Step 5: Commit**

```bash
git add backend/src/services/taskEngine.ts backend/src/test-raw-consumption-milling.ts
git commit -m "feat(m5): fire consumeInHouseMilling at miller_milling completion (non-fatal)"
```

---

### Task 6: `productConfig` route — save raw-mapping + expose mapping & unmatched varieties

**Files:**
- Modify: `backend/src/routes/productConfig.ts`
- Test (create): `backend/src/test-product-config-raw-mapping-route.ts`

**Interfaces:**
- `POST /product-config/:productKey/raw-mapping` — body is **exactly one** of:
  - `{ rawMaterialId: string }` (1:1 direct), or
  - `{ grainRecipe: [{ rawMaterialId: string, fraction: number }, …] }` (blend; fractions must each be `> 0` and sum to `≈ 1`, tolerance `±0.01`), or
  - `{}` / `{ clear: true }` to remove both (revert to single-grain variety match).
  - Setting a recipe clears `rawMaterialId` and vice-versa (at most one populated — Task 1 invariant). Saving `{}` unsets both.
- Role gating: reuse `KG_DRUM_ROLES` (`['plant_manager','ops_manager']`) — same as `POST /:productKey`. Validate; opaque `400 invalid_value` on bad input.
- Extend `GET /product-config` (the list route) response: keep returning the configs, and add a sibling field. Change the handler to return `{ configs, unmatchedVarieties }` where `unmatchedVarieties: string[]` = productKeys of configs that have **no** `grainRecipe`, **no** `rawMaterialId`, **and** no `RawMaterial` in the org whose `varietyKey === productKey` (i.e. single-grain products with no raw material set up — consumption has nothing to map). **This changes the response shape** — the FE (Task 9) must read `.configs`; flag this as a coordinated change.

> **Pre-flight note for controller:** `GET /product-config` currently returns a bare array (Explore ref item 6). Wrapping it in `{ configs, unmatchedVarieties }` is a breaking response-shape change touched by both this task and Task 9. Confirm no other FE caller reads `/product-config` as a bare array before this lands (grep `product-config` in frontend). If other callers exist, prefer a separate `GET /product-config/unmatched` endpoint instead and leave the list route untouched.

- [ ] **Step 1: Write the failing test**

```ts
// backend/src/test-product-config-raw-mapping-route.ts
import { test } from 'vitest'
import assert from 'assert'
import mongoose from 'mongoose'
import { connectDB } from './db'
import { createApp } from './app'          // adjust to the real createApp seam used by other route tests
import request from 'supertest'
import { tokenFor } from './test-helpers'  // adjust to the real auth-mock helper (see existing route tests)
import ProductConfig from './models/ProductConfig'
import RawMaterial from './models/RawMaterial'

// Follow the EXACT harness conventions of an existing route test (e.g. test for raw-materials or vendor-invoices):
// createApp(), the firebase-admin/auth mock, and the token/role factory. Mirror them rather than inventing.

test('POST raw-mapping saves a blend recipe (fractions sum to 1)', async () => {
  await connectDB()
  const app = createApp()
  const orgId = 'qa-c6-blend'
  await ProductConfig.create({ orgId, productKey: 'multigrain', kgPerDrum: 70, updatedBy: 'qa' })
  const a = String(new mongoose.Types.ObjectId()), b = String(new mongoose.Types.ObjectId())
  const res = await request(app).post('/api/product-config/multigrain/raw-mapping')
    .set('Authorization', `Bearer ${tokenFor({ orgId, uid: 'pm', roles: ['plant_manager'] })}`)
    .send({ grainRecipe: [{ rawMaterialId: a, fraction: 0.6 }, { rawMaterialId: b, fraction: 0.4 }] })
  assert.equal(res.status, 200)
  const cfg = await ProductConfig.findOne({ orgId, productKey: 'multigrain' }).lean()
  assert.equal(cfg!.grainRecipe!.length, 2)
  assert.equal(cfg!.rawMaterialId, undefined)
})

test('blend fractions not summing to 1 → 400', async () => {
  await connectDB()
  const app = createApp()
  const orgId = 'qa-c6-bad'
  await ProductConfig.create({ orgId, productKey: 'multigrain', kgPerDrum: 70, updatedBy: 'qa' })
  const a = String(new mongoose.Types.ObjectId())
  const res = await request(app).post('/api/product-config/multigrain/raw-mapping')
    .set('Authorization', `Bearer ${tokenFor({ orgId, uid: 'pm', roles: ['plant_manager'] })}`)
    .send({ grainRecipe: [{ rawMaterialId: a, fraction: 0.5 }] })
  assert.equal(res.status, 400)
})

test('non-manager role → 403', async () => {
  await connectDB()
  const app = createApp()
  const orgId = 'qa-c6-role'
  await ProductConfig.create({ orgId, productKey: 'ragi', kgPerDrum: 70, updatedBy: 'qa' })
  const res = await request(app).post('/api/product-config/ragi/raw-mapping')
    .set('Authorization', `Bearer ${tokenFor({ orgId, uid: 'm', roles: ['miller'] })}`)
    .send({ rawMaterialId: String(new mongoose.Types.ObjectId()) })
  assert.equal(res.status, 403)
})

test('GET /product-config flags single-grain products with no matching RawMaterial as unmatched', async () => {
  await connectDB()
  const app = createApp()
  const orgId = 'qa-c6-unmatched'
  await ProductConfig.create({ orgId, productKey: 'ragi', kgPerDrum: 70, updatedBy: 'qa' })       // no raw material → unmatched
  await ProductConfig.create({ orgId, productKey: 'wheat', kgPerDrum: 70, updatedBy: 'qa' })
  await RawMaterial.create({ orgId, name: 'Wheat', varietyKey: 'wheat', createdBy: 'qa' })         // wheat is matched
  const res = await request(app).get('/api/product-config')
    .set('Authorization', `Bearer ${tokenFor({ orgId, uid: 'pm', roles: ['plant_manager'] })}`)
  assert.equal(res.status, 200)
  assert.ok(res.body.unmatchedVarieties.includes('ragi'))
  assert.ok(!res.body.unmatchedVarieties.includes('wheat'))
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && npx vitest run src/test-product-config-raw-mapping-route.ts`
Expected: FAIL — route 404 / response has no `unmatchedVarieties`.

- [ ] **Step 3: Implement the route + list extension**

In `backend/src/routes/productConfig.ts`:
- Add the `POST /:productKey/raw-mapping` handler (gated by `KG_DRUM_ROLES`, `orgId`/`uid` from `res.locals`). Validate the body into an explicit `$set`/`$unset` (NO `...req.body`): blend → `$set: { grainRecipe }, $unset: { rawMaterialId: '' }`; direct → `$set: { rawMaterialId }, $unset: { grainRecipe: '' }`; clear → `$unset: { grainRecipe: '', rawMaterialId: '' }`. Coerce fractions with `Number()`; reject non-finite, `≤0`, or sum outside `1 ± 0.01`. Reject `rawMaterialId` that isn't a valid ObjectId. Write a `ConfigAuditLog` row (`param: 'raw_mapping'`) mirroring the existing audit pattern.
- Change the `GET /` handler to compute `unmatchedVarieties` and return `{ configs, unmatchedVarieties }`:
  ```ts
  const configs = await ProductConfig.find({ orgId: res.locals.orgId }).sort({ productKey: 1 })
  const materials = await RawMaterial.find({ orgId: res.locals.orgId, active: true }).select('varietyKey').lean()
  const varietyKeys = new Set(materials.map(m => m.varietyKey))
  const unmatchedVarieties = configs
    .filter(c => !c.grainRecipe?.length && !c.rawMaterialId && !varietyKeys.has(c.productKey))
    .map(c => c.productKey)
  res.json({ configs, unmatchedVarieties })
  ```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd backend && npx vitest run src/test-product-config-raw-mapping-route.ts` then `npx tsc --noEmit` + full `npm test`.
Expected: PASS; no regressions (watch for other route tests asserting the old bare-array `GET /product-config` shape — update them if the grep in Step 0 found callers).

- [ ] **Step 5: Commit**

```bash
git add backend/src/routes/productConfig.ts backend/src/test-product-config-raw-mapping-route.ts
git commit -m "feat(m5): product-config raw-mapping route + unmatchedVarieties on list"
```

---

### Task 7: `rawMaterials` trace routes — forward (lot→jobs) + backward (batch→jobs)

**Files:**
- Modify: `backend/src/routes/rawMaterials.ts`
- Test (create): `backend/src/test-raw-trace.ts`

**Interfaces:**
- `GET /raw-materials/trace/lot/:lotId` (forward) — given a `lotId`, return the lot + every job that consumed from it:
  `{ lotId, rawMaterialId, supplierBatchRef, status, consumedBy: [{ jobId, qty, at }] }` where `consumedBy` derives from `RawMaterialLedger` rows `{ orgId, lotId, reason: 'consumption' }` (qty = `-delta`, at = `createdAt`).
- `GET /raw-materials/trace/batch/:batchCode` (backward) — given a supplier batch ref, find the `GrainLot`(s) with `supplierBatchRef === batchCode`, then their consumption: `{ batchCode, lots: [{ lotId, rawMaterialId, status, consumedBy: [...] }] }`.
- Role gating: reuse `READ_ROLES`. `orgId` from `res.locals.orgId`. 404 (`not_found`) when no lot / no batch matches in-org. Cross-org rows must never surface (every query filtered by `orgId`).

- [ ] **Step 1: Write the failing test**

```ts
// backend/src/test-raw-trace.ts
import { test } from 'vitest'
import assert from 'assert'
import mongoose from 'mongoose'
import { connectDB } from './db'
import { createApp } from './app'         // adjust to real seam
import request from 'supertest'
import { tokenFor } from './test-helpers' // adjust to real helper
import GrainLot from './models/GrainLot'
import RawMaterialLedger from './models/RawMaterialLedger'

async function seedConsumedLot(orgId: string, lotId: string, batch: string, jobId: mongoose.Types.ObjectId) {
  const rmId = new mongoose.Types.ObjectId()
  await GrainLot.create({ orgId, rawMaterialId: rmId, lotId, supplierBatchRef: batch, qtyReceived: 100, status: 'exhausted', receivedBy: 'qa' })
  await RawMaterialLedger.create({ orgId, rawMaterialId: rmId, lotId, delta: 100, reason: 'receipt', createdBy: 'qa' })
  await RawMaterialLedger.create({ orgId, rawMaterialId: rmId, lotId, delta: -100, reason: 'consumption', jobId, createdBy: 'qa' })
  return rmId
}

test('forward trace: lot → consuming jobs', async () => {
  await connectDB()
  const app = createApp()
  const orgId = 'qa-c7-fwd'
  const jobId = new mongoose.Types.ObjectId()
  await seedConsumedLot(orgId, 'GRN-T-1', 'SUP-BATCH-9', jobId)
  const res = await request(app).get('/api/raw-materials/trace/lot/GRN-T-1')
    .set('Authorization', `Bearer ${tokenFor({ orgId, uid: 'inv', roles: ['inventory_manager'] })}`)
  assert.equal(res.status, 200)
  assert.equal(res.body.consumedBy.length, 1)
  assert.equal(String(res.body.consumedBy[0].jobId), String(jobId))
  assert.equal(res.body.consumedBy[0].qty, 100)
})

test('backward trace: supplier batch → lots → jobs', async () => {
  await connectDB()
  const app = createApp()
  const orgId = 'qa-c7-bwd'
  const jobId = new mongoose.Types.ObjectId()
  await seedConsumedLot(orgId, 'GRN-T-2', 'SUP-BATCH-X', jobId)
  const res = await request(app).get('/api/raw-materials/trace/batch/SUP-BATCH-X')
    .set('Authorization', `Bearer ${tokenFor({ orgId, uid: 'inv', roles: ['inventory_manager'] })}`)
  assert.equal(res.status, 200)
  assert.equal(res.body.lots.length, 1)
  assert.equal(res.body.lots[0].consumedBy.length, 1)
})

test('unknown lot → 404, cross-org lot not found', async () => {
  await connectDB()
  const app = createApp()
  const jobId = new mongoose.Types.ObjectId()
  await seedConsumedLot('other-org', 'GRN-T-3', 'SUP-Z', jobId)
  const res = await request(app).get('/api/raw-materials/trace/lot/GRN-T-3')
    .set('Authorization', `Bearer ${tokenFor({ orgId: 'qa-c7-iso', uid: 'inv', roles: ['inventory_manager'] })}`)
  assert.equal(res.status, 404)
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && npx vitest run src/test-raw-trace.ts`
Expected: FAIL — routes 404 for the valid in-org cases (not yet implemented).

- [ ] **Step 3: Implement the routes**

Add to `backend/src/routes/rawMaterials.ts` (gated by `READ_ROLES`, `orgId` from `res.locals`). Build `consumedBy` from consumption ledger rows: `{ jobId, qty: -delta, at: createdAt }`. Forward route 404s when no `GrainLot` with that `lotId` exists in-org; backward route 404s when no `GrainLot` matches `supplierBatchRef`. **Mind route ordering** — declare `/trace/...` routes before any existing `/:param` catch-alls (per the CLAUDE.md route-shadowing lesson).

- [ ] **Step 4: Run test to verify it passes**

Run: `cd backend && npx vitest run src/test-raw-trace.ts` then `npx tsc --noEmit`.
Expected: PASS (3 tests).

- [ ] **Step 5: Commit**

```bash
git add backend/src/routes/rawMaterials.ts backend/src/test-raw-trace.ts
git commit -m "feat(m5): raw-material lot/batch traceability routes (forward + backward)"
```

---

### Task 8 (FE): `RawMaterialsConfigPage` — varietyKey free-text → product-key dropdown

**Files:**
- Modify: `frontend/src/rawmaterials/RawMaterialsConfigPage.tsx`

**Goal:** Replace the free-text `varietyKey` `<input>` (lines ~84-86) with a `<select>` populated from the org's product keys, so a raw material's variety always matches a real product. Keep a free-text fallback option only if the existing data model needs it; otherwise dropdown-only.

**Verification:** frontend builds (`cd frontend && npm run build`) — NOT a unit test (per Global Constraints).

- [ ] **Step 1: Load product keys**
  In the page's `load()`, also fetch product configs and extract keys. **Use the Task 6 response shape** (`{ configs }` → `.configs.map(c => c.productKey)`); if Task 6's grep found other bare-array readers and you kept the list route unchanged, read accordingly. Sort + dedupe.

- [ ] **Step 2: Swap the input for a select**
  Replace the `varietyKey` input with a `<select>` over the product keys (same label/classes). Default to empty/"Select a product". Preserve `form.varietyKey` state wiring.

- [ ] **Step 3: Verify the build**
  Run: `cd frontend && npm run build`. Expected: clean (`tsc -b && vite build`).

- [ ] **Step 4: Commit**
```bash
git add frontend/src/rawmaterials/RawMaterialsConfigPage.tsx
git commit -m "feat(m5): varietyKey is a product-key dropdown on Raw Materials Config"
```

---

### Task 9 (FE): `ProductConfigPage` — product→raw mapping editor

**Files:**
- Modify: `frontend/src/config/ProductConfigPage.tsx`

**Goal:** Per product config, let a manager set EITHER a 1:1 raw material (`rawMaterialId`) OR a blend recipe (rows of `{ rawMaterialId, fraction }`). Save via `POST /product-config/:productKey/raw-mapping`. Surface `unmatchedVarieties` (from the extended `GET`) as an inline warning badge on those rows.

**Verification:** frontend builds.

- [ ] **Step 1: Adapt to the new list response**
  `load()` now reads `{ configs, unmatchedVarieties }` (Task 6). Update `apiGet<…>('/product-config')` typing to `{ configs: Cfg[]; unmatchedVarieties: string[] }` and set both. The `Cfg` interface gains optional `rawMaterialId?: string` and `grainRecipe?: { rawMaterialId: string; fraction: number }[]`.

- [ ] **Step 2: Fetch raw materials for the picker**
  Add `apiGet<{ items: RawMaterial[] }>('/raw-materials')` (mirror RawMaterialsConfigPage) to populate the material `<select>`(s). Minimal `RawMaterial` type: `{ _id, name, varietyKey }`.

- [ ] **Step 3: Mapping editor UI**
  Per config row (or in its expanded editor): a mode toggle (None / Single / Blend). Single = one material `<select>`. Blend = repeatable rows of (material `<select>` + fraction number input) with add/remove; show the running fraction sum and block save unless `≈ 1`. On save call `apiPost('/product-config/${key}/raw-mapping', body)` with the matching body shape (`{ rawMaterialId }` | `{ grainRecipe }` | `{}`), then `load()`.

- [ ] **Step 4: Unmatched warning**
  For products in `unmatchedVarieties`, show an inline amber "No raw material mapped — milling won't deduct stock" hint.

- [ ] **Step 5: Verify the build**
  Run: `cd frontend && npm run build`. Expected: clean.

- [ ] **Step 6: Commit**
```bash
git add frontend/src/config/ProductConfigPage.tsx
git commit -m "feat(m5): product→raw mapping editor (1:1 + blend recipe) on Product Config"
```

---

### Task 10 (FE): `GrainInspectionForm` — declare milled lot(s)

**Files:**
- Modify: `frontend/src/tasks/forms/GrainInspectionForm.tsx`
- Modify (if needed): `frontend/src/api` raw-materials client for an open-lots fetch.

**Goal:** Let the QM declare which open lot(s) feed this job, captured into `completionData.declaredLots: [{ lotId, rawMaterialId }]` — exactly what `declaredLotsForJob` (Task 4) reads. Single-grain = one declaration; blend = one per component. Keep the form simple: a repeatable list of lot pickers (default one row), each a `<select>` over open lots; derive `rawMaterialId` from the chosen lot.

**Verification:** frontend builds.

- [ ] **Step 1: Fetch open lots**
  On mount, `apiGet<{ lots: Lot[] }>('/raw-materials/lots?status=open')` (the route exists per Explore ref item 7). `Lot` minimally `{ _id, lotId, rawMaterialId, supplierBatchRef? }` plus a display name (raw material name/variety if the endpoint returns it; otherwise show `lotId`).

- [ ] **Step 2: Lot-declaration UI**
  Add a "Lots milled" section: repeatable rows (add/remove, default one), each a `<select>` of open lots labeled by `lotId` (+ batch ref/material if available). Store selected lots in component state.

- [ ] **Step 3: Include in submit**
  Extend the existing `submit()` `onSubmit({ … })` payload with `declaredLots: selected.map(l => ({ lotId: l.lotId, rawMaterialId: String(l.rawMaterialId) }))`. Do not break the existing QC fields (nums/odour/sensory/result/method). Restore prior declarations from `priorBag(task)` like the other fields.

- [ ] **Step 4: Verify the build**
  Run: `cd frontend && npm run build`. Expected: clean.

- [ ] **Step 5: Commit**
```bash
git add frontend/src/tasks/forms/GrainInspectionForm.tsx frontend/src/api
git commit -m "feat(m5): declare milled lot(s) at grain inspection (feeds consumption)"
```

---

## Task Summary (10 tasks)

| # | Task | Layer | Verify |
|---|------|-------|--------|
| 1 | ProductConfig mapping fields | model | vitest |
| 2 | `resolveMapping` precedence resolver | pure | vitest |
| 3 | `splitBlend` allocation | pure | vitest |
| 4 | `declaredLotsForJob` + `consumeInHouseMilling` | service (DB) | vitest |
| 5 | taskEngine `miller_milling` hook | integration | vitest + full suite |
| 6 | product-config raw-mapping route + unmatchedVarieties | route | vitest + tsc |
| 7 | lot/batch trace routes | route | vitest + tsc |
| 8 | varietyKey dropdown | FE | build |
| 9 | product→raw mapping editor | FE | build |
| 10 | declare milled lots at grain inspection | FE | build |

**Cross-task coordination flags:**
- Tasks 6 + 9: `GET /product-config` response shape changes (bare array → `{ configs, unmatchedVarieties }`). Grep FE callers before Task 6; both tasks must agree.
- Tasks 4 + 10: `completionData.declaredLots: [{ lotId, rawMaterialId }]` is the contract between the grain-inspection form (writer) and consumption (reader). Field names must match exactly.
- Task 5 depends on 4; Tasks 8/9 depend on 6; Task 10 depends on the open-lots route (exists) and the Task 4 contract.
