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
