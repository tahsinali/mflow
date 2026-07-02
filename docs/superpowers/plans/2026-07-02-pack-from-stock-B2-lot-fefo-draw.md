# Pack-from-Stock — Plan B2: lot-level FEFO intermediate draw + cross-job traceability

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** When a fill (or a blend's intermediate component) consumes intermediate flour, record which specific SubLots it drew — oldest-first (FEFO) — in a new append-only ledger, so a pack that draws from another job's pooled flour (or a blend's component) traces back to the producing job/lot.

**Architecture:** Add a `SubLotLedger` collection (consumption-only, mirrors `RawMaterialLedger`) and a `drawIntermediateFefo` service. Hook the draw at `packer_fill_pouches` completion and inside `consumeBlend` for `intermediate`-kind components. **`computeStock`'s aggregate math is NOT changed** — it keeps deriving variety-level on-hand from SubLots/PackTally as today; the ledger is a purely additive traceability layer whose per-job draw total equals the same filled kg `computeStock` already nets, so the two stay consistent by construction. Traceability (`assembleTrace`) is extended to walk consuming-job → ledger → producing SubLots/jobs.

**Tech Stack:** Express 5 + Mongoose + TS (backend), Vitest. Frontend React 19 + Vite.

**Spec:** `docs/superpowers/specs/2026-07-01-pack-from-stock-pool.md` (slice B2, carved from B). Builds on `feat/pack-from-stock-b` (HEAD `71d3bcb`). **Decided with Tahsin (2026-07-02):** defer QC-release lifecycle (FEFO draws oldest SubLots regardless of status); draw-ledger only (no physical SubLot→MillRun→GrainLot field links).

## Global Constraints
- Backend `tsc --noEmit` clean before every commit; frontend verify with `npm run build`.
- Vitest: `cd backend && npx vitest run src/<file>.ts`.
- **Do NOT modify `computeStock`'s produced/consumed/on-hand math** (`services/stock.ts`). The ledger is traceability only.
- **Draw is idempotent per (consumingJobId, reason)** — re-completing/reprocessing must not double-draw (mirror `consumeBlend`'s `RawMaterialLedger.exists` guard).
- **Soft-block holds:** never throw to block a task. FEFO overflow (pool < required) → the oldest-drawn... no: the LAST lot absorbs the remainder even if its remaining goes negative (mirrors `consumeInHouseMilling`'s overflow), so the ledger draw total always equals the filled kg. If the variety has NO SubLots at all, draw nothing and raise a discrepancy flag (traceability gap) — never fabricate a lot.
- FEFO order = SubLot `createdAt` ascending, tie-break `_id` (spec-decided tie-break = createdAt).
- kg per SubLot = `drumCount × kgPerDrum(variety)`, where `kgPerDrum` comes from `ProductConfig.kgPerDrum` for `productKey === variety` (same source `computeStock` uses).
- New model follows the repo's `isTest`/field-allowlist conventions; ledger `create` uses an explicit field list (no `...req.body`).

---

### Task 1: `SubLotLedger` model + `drawIntermediateFefo` service

**Files:**
- Create: `backend/src/models/SubLotLedger.ts`
- Create: `backend/src/services/intermediateConsumption.ts`
- Test: `backend/src/test-intermediate-fefo.ts`

**Interfaces:**
- Produces:
  - `SubLotLedger` doc `{ orgId, subLotId, producingJobId, consumingJobId, taskId?, variety, kg, reason: 'fill_consumption' | 'blend_intermediate', createdBy }` (timestamps on).
  - `subLotRemainingKg(orgId: string, subLotId: string, producedKg: number): Promise<number>` → `producedKg − Σ ledger.kg` for that subLotId.
  - `drawIntermediateFefo(orgId: string, variety: string, requiredKg: number, consumingJobId: string, reason: 'fill_consumption' | 'blend_intermediate', userId: string, taskId?: string): Promise<{ drawn: number; rows: number; noLots: boolean }>` — idempotent per (consumingJobId, reason); FEFO across the variety's SubLots; last lot absorbs overflow; raises a discrepancy flag + returns `noLots:true` when the variety has zero SubLots.

- [ ] **Step 1: Write the failing test**

Create `backend/src/test-intermediate-fefo.ts`:

```ts
import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import ProductionJob from './models/ProductionJob'
import ProductConfig from './models/ProductConfig'
import SubLot from './models/SubLot'
import SubLotLedger from './models/SubLotLedger'
import { drawIntermediateFefo } from './services/intermediateConsumption'

async function mkJob(orgId: string, shortId: string) {
  return ProductionJob.create({ orgId, product: 'Sharbati Atta', productCategory: 'flour', qty: 1, unit: 'kg',
    status: 'in_progress', shortId, grainVariety: 'sharbati', targetUnits: 1, packSizeGrams: 1000, isTest: false,
    productionMode: 'in_house', createdBy: 'qa', deliveryDeadline: new Date(Date.now() + 864e5) } as any)
}

test('drawIntermediateFefo draws oldest SubLots first, last lot absorbs overflow, idempotent', async () => {
  await connectDB()
  const orgId = 'co-fefo'
  await ProductConfig.create({ orgId, productKey: 'sharbati', productType: 'milled', kgPerDrum: 50, isTest: false } as any)
  const pj = await mkJob(orgId, 'PJ')       // produced 2 lots: 50kg (older) + 50kg
  const older = await SubLot.create({ orgId, jobId: pj._id, index: 1, drumCount: 1, quality: 'normal', status: 'pending', createdBy: 'qa', createdAt: new Date(Date.now() - 60000) } as any)
  const newer = await SubLot.create({ orgId, jobId: pj._id, index: 2, drumCount: 1, quality: 'normal', status: 'pending', createdBy: 'qa', createdAt: new Date() } as any)
  const consumer = await mkJob(orgId, 'CJ')

  // Draw 70kg → older (50, full) then newer (20). Older exhausted first.
  const r = await drawIntermediateFefo(orgId, 'sharbati', 70, String(consumer._id), 'fill_consumption', 'qa')
  assert.equal(r.drawn, 70); assert.equal(r.noLots, false)
  const rows = await SubLotLedger.find({ orgId, consumingJobId: consumer._id, reason: 'fill_consumption' }).sort({ createdAt: 1 }).lean()
  assert.equal(rows.length, 2)
  const byLot = new Map(rows.map(x => [String(x.subLotId), x.kg]))
  assert.equal(byLot.get(String(older._id)), 50)   // oldest fully drawn first
  assert.equal(byLot.get(String(newer._id)), 20)

  // Idempotent: second call for same (job, reason) draws nothing more.
  const r2 = await drawIntermediateFefo(orgId, 'sharbati', 70, String(consumer._id), 'fill_consumption', 'qa')
  assert.equal(r2.drawn, 0)
  assert.equal(await SubLotLedger.countDocuments({ orgId, consumingJobId: consumer._id, reason: 'fill_consumption' }), 2)
})

test('drawIntermediateFefo overflow: pool < required → last lot goes negative, total == required', async () => {
  await connectDB()
  const orgId = 'co-fefo2'
  await ProductConfig.create({ orgId, productKey: 'ragi', productType: 'milled', kgPerDrum: 50, isTest: false } as any)
  const pj = await mkJob(orgId, 'PJ2'); pj.set('grainVariety', 'ragi'); await pj.save()
  const only = await SubLot.create({ orgId, jobId: pj._id, index: 1, drumCount: 1, quality: 'normal', status: 'pending', createdBy: 'qa' } as any)
  const consumer = await mkJob(orgId, 'CJ2'); consumer.set('grainVariety', 'ragi'); await consumer.save()
  const r = await drawIntermediateFefo(orgId, 'ragi', 80, String(consumer._id), 'fill_consumption', 'qa') // only 50 exists
  assert.equal(r.drawn, 80)                                   // total drawn == required (overflow absorbed)
  const rows = await SubLotLedger.find({ orgId, consumingJobId: consumer._id }).lean()
  assert.equal(rows.reduce((s, x) => s + x.kg, 0), 80)        // ledger total == required
  assert.equal(String(rows[0].subLotId), String(only._id))
})

test('drawIntermediateFefo with no SubLots → noLots flag, no rows', async () => {
  await connectDB()
  const orgId = 'co-fefo3'
  const consumer = await mkJob(orgId, 'CJ3'); consumer.set('grainVariety', 'jowar'); await consumer.save()
  const r = await drawIntermediateFefo(orgId, 'jowar', 30, String(consumer._id), 'fill_consumption', 'qa')
  assert.equal(r.noLots, true); assert.equal(r.rows, 0)
  assert.equal(await SubLotLedger.countDocuments({ orgId, consumingJobId: consumer._id }), 0)
})
```

- [ ] **Step 2: Run it — fails**

Run: `cd backend && npx vitest run src/test-intermediate-fefo.ts`
Expected: FAIL — `SubLotLedger` / `drawIntermediateFefo` not found.

- [ ] **Step 3: Create the model**

`backend/src/models/SubLotLedger.ts`:

```ts
import mongoose from 'mongoose'

// Append-only, consumption-only ledger recording which SubLots a fill (or blend intermediate) drew.
// Traceability layer ONLY — does NOT feed computeStock's aggregate on-hand math. kg is a positive
// consumed amount; per-lot remaining is producedKg − Σ kg. Mirrors RawMaterialLedger's role for grain.
const SubLotLedgerSchema = new mongoose.Schema({
  orgId: { type: String, required: true, index: true },
  subLotId: { type: mongoose.Schema.Types.ObjectId, ref: 'SubLot', required: true, index: true },
  producingJobId: { type: mongoose.Schema.Types.ObjectId, ref: 'ProductionJob', required: true },
  consumingJobId: { type: mongoose.Schema.Types.ObjectId, ref: 'ProductionJob', required: true, index: true },
  taskId: { type: mongoose.Schema.Types.ObjectId, ref: 'Task' },
  variety: { type: String, required: true },
  kg: { type: Number, required: true },
  reason: { type: String, enum: ['fill_consumption', 'blend_intermediate'], required: true },
  createdBy: { type: String, required: true },
}, { timestamps: true })

SubLotLedgerSchema.index({ orgId: 1, consumingJobId: 1, reason: 1 })

export default mongoose.models.SubLotLedger || mongoose.model('SubLotLedger', SubLotLedgerSchema)
```

- [ ] **Step 4: Create the service**

`backend/src/services/intermediateConsumption.ts`:

```ts
import ProductConfig from '../models/ProductConfig'
import ProductionJob from '../models/ProductionJob'
import SubLot from '../models/SubLot'
import SubLotLedger from '../models/SubLotLedger'
import { emitFlag } from './flags'

// kg produced by a single SubLot = drumCount × kgPerDrum(variety).
async function kgPerDrumFor(orgId: string, variety: string): Promise<number> {
  const cfg = await ProductConfig.findOne({ orgId, productKey: variety }).select('kgPerDrum').lean() as { kgPerDrum?: number } | null
  return Number(cfg?.kgPerDrum) || 0
}

export async function subLotRemainingKg(orgId: string, subLotId: string, producedKg: number): Promise<number> {
  const rows = await SubLotLedger.find({ orgId, subLotId }).select('kg').lean()
  const drawn = rows.reduce((s, r) => s + (Number(r.kg) || 0), 0)
  return producedKg - drawn
}

// FEFO draw of `requiredKg` intermediate flour of `variety` across the variety's SubLots (any producing
// job), oldest createdAt first. Idempotent per (consumingJobId, reason). Last lot absorbs overflow
// (its remaining may go negative) so the ledger total always equals requiredKg. No SubLots → flag + skip.
export async function drawIntermediateFefo(
  orgId: string, variety: string, requiredKg: number, consumingJobId: string,
  reason: 'fill_consumption' | 'blend_intermediate', userId: string, taskId?: string,
): Promise<{ drawn: number; rows: number; noLots: boolean }> {
  if (requiredKg <= 0) return { drawn: 0, rows: 0, noLots: false }
  const exists = await SubLotLedger.exists({ orgId, consumingJobId, reason })
  if (exists) return { drawn: 0, rows: 0, noLots: false }

  const perDrum = await kgPerDrumFor(orgId, variety)
  const jobs = await ProductionJob.find({ orgId, grainVariety: variety }).select('_id').lean()
  const jobIds = jobs.map(j => j._id)
  const lots = await SubLot.find({ orgId, jobId: { $in: jobIds } }).sort({ createdAt: 1, _id: 1 })
    .select('_id jobId drumCount createdAt').lean()

  if (!lots.length) {
    await emitFlag({ orgId, type: 'traceability_gap', severity: 'warning', audience: ['inventory_manager', 'supervisor', 'ops_manager', 'plant_manager'],
      message: `Filled ${requiredKg.toFixed(1)} kg of ${variety} but no produced lots exist to trace it to`,
      source: 'intermediate_draw', payload: { variety, consumingJobId, requiredKg }, createdBy: 'system' })
    return { drawn: 0, rows: 0, noLots: true }
  }

  let need = requiredKg
  let rows = 0
  for (let i = 0; i < lots.length; i++) {
    if (need <= 0) break
    const lot = lots[i]
    const produced = (Number(lot.drumCount) || 0) * perDrum
    const remaining = await subLotRemainingKg(orgId, String(lot._id), produced)
    const isLast = i === lots.length - 1
    // Take what this lot has; the LAST lot absorbs any remainder (may go negative) so total == requiredKg.
    let take = Math.min(Math.max(0, remaining), need)
    if (isLast && need - take > 0) take = need
    if (take <= 0 && !isLast) continue
    await SubLotLedger.create({ orgId, subLotId: lot._id, producingJobId: lot.jobId, consumingJobId, taskId, variety, kg: take, reason, createdBy: userId })
    rows++
    need -= take
  }
  return { drawn: requiredKg - Math.max(0, need), rows, noLots: false }
}
```

Note: confirm `services/flags.ts` exports `emitFlag` with this signature (the sweep uses it). If the flag `type` union is a TS literal, add `'traceability_gap'` to it (grep `type SystemFlagType` / the `emitFlag` param type). If adding the union member is non-trivial, use an existing appropriate type (e.g. `'discrepancy'`) and note it in the report.

- [ ] **Step 5: Run test to confirm it passes**

Run: `cd backend && npx vitest run src/test-intermediate-fefo.ts`
Expected: PASS (3 tests). Then `npx tsc --noEmit` clean.

- [ ] **Step 6: Commit**

```bash
git add backend/src/models/SubLotLedger.ts backend/src/services/intermediateConsumption.ts backend/src/test-intermediate-fefo.ts
git commit -m "feat(trace): SubLotLedger + drawIntermediateFefo (lot-level FEFO intermediate draw)"
```

---

### Task 2: Hook the draw at fill completion + blend intermediate

**Files:**
- Modify: `backend/src/services/taskEngine.ts` (`applyCompletionEffects` — add a `packer_fill_pouches` branch)
- Modify: `backend/src/services/rawConsumption.ts` (`consumeBlend` — draw intermediate-kind components at lot level)
- Test: `backend/src/test-fill-draw.ts`

**Interfaces:**
- Consumes: `drawIntermediateFefo` (Task 1); `PackTally`, `ProductionJob`.
- Produces: completing a `packer_fill_pouches` task writes `fill_consumption` ledger rows for the job's filled kg; `consumeBlend` writes `blend_intermediate` rows for each intermediate component drawn from its producing variety's lots.

- [ ] **Step 1: Write the failing test**

Create `backend/src/test-fill-draw.ts`:

```ts
import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import ProductionJob from './models/ProductionJob'
import ProductConfig from './models/ProductConfig'
import SubLot from './models/SubLot'
import SubLotLedger from './models/SubLotLedger'
import PackTally from './models/PackTally'
import Task from './models/Task'
import { completeTask } from './services/taskEngine'

test('completing packer_fill_pouches draws filled kg from the variety pool (fill_consumption rows)', async () => {
  await connectDB()
  const orgId = 'co-filldraw'
  await ProductConfig.create({ orgId, productKey: 'sharbati', productType: 'milled', kgPerDrum: 50, isTest: false } as any)
  // Producing job with a 50kg lot.
  const pj = await ProductionJob.create({ orgId, product: 'S', productCategory: 'flour', qty: 1, unit: 'kg', status: 'in_progress',
    shortId: 'PJ', grainVariety: 'sharbati', targetUnits: 1, packSizeGrams: 1000, isTest: false, productionMode: 'in_house', createdBy: 'qa', deliveryDeadline: new Date(Date.now()+864e5) } as any)
  await SubLot.create({ orgId, jobId: pj._id, index: 1, drumCount: 1, quality: 'normal', status: 'pending', createdBy: 'qa' } as any)
  // Consuming job: fill task in progress, 30 units × 1kg tallied = 30kg.
  const cj = await ProductionJob.create({ orgId, product: 'S', productCategory: 'flour', qty: 30, unit: 'kg', status: 'in_progress',
    shortId: 'CJ', grainVariety: 'sharbati', targetUnits: 30, packSizeGrams: 1000, isTest: false, productionMode: 'in_house', createdBy: 'qa', deliveryDeadline: new Date(Date.now()+864e5) } as any)
  const fill = await Task.create({ orgId, jobId: cj._id, taskType: 'packer_fill_pouches', roleRequired: 'packer', sequence: 23, status: 'in_progress', assignedTo: 'u1' })
  await PackTally.create({ orgId, jobId: cj._id, taskType: 'packer_fill_pouches', count: 30, createdBy: 'u1' } as any)

  await completeTask(String(fill._id), {}, 'u1', 'U1')

  const rows = await SubLotLedger.find({ orgId, consumingJobId: cj._id, reason: 'fill_consumption' }).lean()
  assert.ok(rows.length >= 1, 'fill wrote at least one draw row')
  assert.equal(rows.reduce((s, r) => s + r.kg, 0), 30, 'drew exactly the filled kg')
})
```

- [ ] **Step 2: Run it — fails**

Run: `cd backend && npx vitest run src/test-fill-draw.ts`
Expected: FAIL — no ledger rows (draw not hooked yet).

- [ ] **Step 3: Hook the fill draw in `applyCompletionEffects`**

In `backend/src/services/taskEngine.ts`, locate `applyCompletionEffects`. Add an import at top: `import { drawIntermediateFefo } from './intermediateConsumption'`. Add a branch alongside the other `task.taskType === ...` completion effects (near the `blender_blend_mix` / `packer_box_and_carton` handling), guarded so it only runs for in-house flour fills (repack/outsourced fills draw raw material, not the flour pool — mirror `evaluateTask`'s branch):

```ts
    // Lot-level FEFO traceability draw: record which intermediate-flour SubLots this fill consumed.
    // In-house only (repack/outsourced fills draw raw material, not the flour pool). Non-fatal +
    // idempotent (drawIntermediateFefo guards on consumingJobId+reason).
    if (task.taskType === 'packer_fill_pouches') {
      try {
        const j = await ProductionJob.findById(task.jobId).select('grainVariety packSizeGrams productionMode').lean() as
          { grainVariety?: string; packSizeGrams?: number; productionMode?: string } | null
        if (j?.grainVariety && j.packSizeGrams && j.productionMode !== 'repack' && j.productionMode !== 'outsourced') {
          const tallies = await PackTally.find({ orgId: task.orgId, jobId: task.jobId, taskType: 'packer_fill_pouches' }).select('count').lean()
          const units = tallies.reduce((s, t) => s + (Number(t.count) || 0), 0)
          const filledKg = (units * Number(j.packSizeGrams)) / 1000
          await drawIntermediateFefo(task.orgId, j.grainVariety, filledKg, String(task.jobId), 'fill_consumption', userId, String(task._id))
        }
      } catch (err) { console.error('[intermediate draw] non-fatal:', err) }
    }
```

Confirm `PackTally` and `ProductionJob` are already imported in taskEngine.ts (they are used elsewhere); add only if missing.

- [ ] **Step 4: Draw the blend intermediate component in `consumeBlend`**

In `backend/src/services/rawConsumption.ts`, inside `consumeBlend`'s recipe loop, the `intermediate`-kind components are currently skipped (`if (c.kind !== 'additive') continue`). Add a lot-level draw for them (keep additives as-is). Import `drawIntermediateFefo` at top. Change the loop body to:

```ts
  for (const c of recipe) {
    if (c.fraction <= 0) continue
    const required = outputKg * c.fraction
    if (required <= 0) continue
    if (c.kind === 'additive') {
      const shortfall = await drawAdditiveFefo(orgId, c.ref, required, jobId, userId)
      if (shortfall > 0) {
        await flagDiscrepancy(orgId, jobId, userId, `Blend additive ${c.ref}: short by ${shortfall.toFixed(2)} kg — open lots were insufficient.`)
      }
    } else if (c.kind === 'intermediate') {
      // Lot-level traceability: record which producing-variety SubLots this blend's component drew.
      // (computeStock still derives the aggregate intermediate consumption; this is the trace layer.)
      await drawIntermediateFefo(orgId, c.ref, required, jobId, 'blend_intermediate', userId)
    }
  }
```

Note: `consumeBlend`'s idempotency guard is `RawMaterialLedger.exists({ orgId, jobId, reason: 'consumption' })` at the top — a blend with ONLY intermediate components (no additives) would write no RawMaterialLedger row, so that guard wouldn't prevent a re-draw. `drawIntermediateFefo`'s own `(consumingJobId, reason)` guard covers the intermediate rows, so blend intermediate draws are still idempotent. Do not change the additive guard.

- [ ] **Step 5: Run tests + full suite**

Run: `cd backend && npx vitest run src/test-fill-draw.ts` → PASS. Then `npx tsc --noEmit` clean. Then `npx vitest run` → full suite green (no regression; existing `consumeBlend` / blend tests must still pass — if a blend test asserted zero ledger rows for intermediate-only blends, update it to expect the new `blend_intermediate` rows and flag as plan-mandated).

- [ ] **Step 6: Commit**

```bash
git add backend/src/services/taskEngine.ts backend/src/services/rawConsumption.ts backend/src/test-fill-draw.ts
git commit -m "feat(trace): draw intermediate SubLots FEFO at fill completion + blend intermediate"
```

---

### Task 3: Walk the draw in traceability (`assembleTrace` + response)

**Files:**
- Modify: `backend/src/services/traceAssembly.ts` (`assembleTrace`)
- Test: `backend/src/test-trace-draw.ts`

**Interfaces:**
- Consumes: `SubLotLedger` (Task 1).
- Produces: `assembleTrace`'s return gains two arrays: `flourDrawnFrom` (rows where this job is the CONSUMER — which lots/producing-jobs its flour came from) and `flourDrawnBy` (rows where this job PRODUCED lots that other jobs drew — closes the forward/cross-job link).

- [ ] **Step 1: Write the failing test**

Create `backend/src/test-trace-draw.ts`:

```ts
import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import ProductionJob from './models/ProductionJob'
import SubLot from './models/SubLot'
import SubLotLedger from './models/SubLotLedger'
import { assembleTrace } from './services/traceAssembly'

test('assembleTrace surfaces cross-job flour draws (consumer sees source lots; producer sees who drew)', async () => {
  await connectDB()
  const orgId = 'co-tracedraw'
  const prod = await ProductionJob.create({ orgId, product: 'S', productCategory: 'flour', qty: 1, unit: 'kg', status: 'completed',
    shortId: 'PROD', batchCode: 'BC-PROD', grainVariety: 'sharbati', targetUnits: 1, packSizeGrams: 1000, isTest: false, productionMode: 'in_house', createdBy: 'qa', deliveryDeadline: new Date(Date.now()+864e5) } as any)
  const lot = await SubLot.create({ orgId, jobId: prod._id, index: 1, drumCount: 1, quality: 'normal', status: 'pending', createdBy: 'qa' } as any)
  const cons = await ProductionJob.create({ orgId, product: 'S', productCategory: 'flour', qty: 1, unit: 'kg', status: 'completed',
    shortId: 'CONS', batchCode: 'BC-CONS', grainVariety: 'sharbati', targetUnits: 1, packSizeGrams: 1000, isTest: false, productionMode: 'in_house', createdBy: 'qa', deliveryDeadline: new Date(Date.now()+864e5) } as any)
  await SubLotLedger.create({ orgId, subLotId: lot._id, producingJobId: prod._id, consumingJobId: cons._id, variety: 'sharbati', kg: 40, reason: 'fill_consumption', createdBy: 'qa' } as any)

  const consTrace = await assembleTrace(orgId, 'BC-CONS')
  assert.ok(consTrace, 'consumer trace resolves')
  assert.equal((consTrace as any).flourDrawnFrom.length, 1, 'consumer sees the source lot it drew from')
  assert.equal((consTrace as any).flourDrawnFrom[0].kg, 40)

  const prodTrace = await assembleTrace(orgId, 'BC-PROD')
  assert.equal((prodTrace as any).flourDrawnBy.length, 1, 'producer sees the job that drew its lot')
})
```

- [ ] **Step 2: Run it — fails**

Run: `cd backend && npx vitest run src/test-trace-draw.ts`
Expected: FAIL — `flourDrawnFrom` / `flourDrawnBy` undefined.

- [ ] **Step 3: Extend `assembleTrace`**

In `backend/src/services/traceAssembly.ts`, add `SubLotLedger` to the imports and to the parallel fan-out (it already `Promise.all`s job-scoped queries by `jobId`). Add:

```ts
    SubLotLedger.find({ orgId, consumingJobId: jobId }).sort({ createdAt: 1 }).lean(),  // flour this job DREW
    SubLotLedger.find({ orgId, producingJobId: jobId }).sort({ createdAt: 1 }).lean(),  // this job's lots drawn BY others
```

Destructure the two new results (e.g. `drawnFromRows`, `drawnByRows`). Then in the assembled return object add:

```ts
    flourDrawnFrom: drawnFromRows.map(r => ({ subLotId: String(r.subLotId), producingJobId: String(r.producingJobId), variety: r.variety, kg: r.kg, reason: r.reason })),
    flourDrawnBy: drawnByRows.map(r => ({ subLotId: String(r.subLotId), consumingJobId: String(r.consumingJobId), variety: r.variety, kg: r.kg, reason: r.reason })),
```

Match the file's existing style for the projection (it maps other arrays similarly). Do not change existing fields.

- [ ] **Step 4: Run test + full suite**

Run: `cd backend && npx vitest run src/test-trace-draw.ts` → PASS. Then `npx tsc --noEmit` clean; `npx vitest run` full suite green (the existing `assembleTrace` test must still pass — new fields are additive).

- [ ] **Step 5: Commit**

```bash
git add backend/src/services/traceAssembly.ts backend/src/test-trace-draw.ts
git commit -m "feat(trace): assembleTrace walks cross-job flour draws (drawnFrom + drawnBy)"
```

---

## Final Verification
- [ ] `cd backend && npm test` → all pass (existing + 3 new suites).
- [ ] `cd backend && npx tsc --noEmit` clean.
- [ ] Confirm `computeStock` (`services/stock.ts`) was NOT modified (git diff shows no change there) — the ledger is traceability-only.
- [ ] Grep that `drawIntermediateFefo` is invoked in exactly two places (fill completion + blend intermediate) and both pass a distinct `reason`.
- [ ] Manual (localhost, hand to Tahsin): complete a fill on a job whose variety has produced lots → the trace page/response shows `flourDrawnFrom`; the producing job's trace shows `flourDrawnBy`.

## Notes & carve-outs
- **Frontend trace rendering** of `flourDrawnFrom`/`flourDrawnBy` is intentionally minimal/deferred — the backend projection is the deliverable; add a trace-page section only if a trace UI exists and it's cheap (flag to Tahsin). The PDF (`GET /trace/:code/pdf`) need not render the new arrays in this slice.
- **QC-release lifecycle** (SubLot pending→released/held, pool = QC'd flour) — deferred (Tahsin, 2026-07-02), belongs to a later QC-depth slice.
- **Physical SubLot→MillRun→GrainLot field links** — deferred; the back-chain stays job-scoped as today.
- **Consistency invariant (narrowed after final review):** the `fill_consumption` ledger draw records flour drawn **at fill** (Σ fill PackTally × packSize). This equals `computeStock`'s netted consumption **pre-carton**. Post-carton, `computeStock` switches to `packedTotalKg` (cartoned units), so if fewer units are cartoned than filled (e.g. pouches damaged in box & carton) the ledger (flour actually drawn at fill) will read higher than `computeStock`'s cartoned figure. This is intentional and the ledger is the *more* correct intermediate-flour number — the damaged pouches are a finished-goods loss, not an intermediate reconciliation. We deliberately do NOT move the draw to carton (that would understate intermediate consumption and touch the frozen `computeStock`). The `blend_intermediate` leg matches `computeStock`'s recipe-derived intermediate consumption by construction (both = Σ SubLot.drumCount × kgPerDrum × fraction). The last-lot-absorbs-overflow rule keeps the draw total == filled kg even when the pool is short.

## Self-Review
- **Spec coverage (slice B2, per decisions):** lot-level FEFO draw → Task 1+2; cross-job/blend traceability → Task 3; FEFO tie-break createdAt → Task 1 sort; soft-block/negative via last-lot overflow → Task 1 + constraint; QC-release + physical chain explicitly deferred. ✓
- **Placeholder scan:** all steps carry real code; the one conditional ("if `emitFlag` type union is strict, add member or reuse `'discrepancy'`") is a concrete either/or with a named fallback, not a TBD. ✓
- **Type consistency:** `drawIntermediateFefo(orgId, variety, requiredKg, consumingJobId, reason, userId, taskId?)` signature identical in Task 1 def and Task 2 call sites; `SubLotLedger` field names (`subLotId/producingJobId/consumingJobId/variety/kg/reason`) identical across model, service, and trace. ✓
