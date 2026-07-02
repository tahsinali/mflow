# Pack-from-Stock — Plan B: parallelized stock-gated filling + checkout allocation

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Filling stops waiting on *its own job's* milling/sieving and instead runs as a parallel step that draws from the shared intermediate-flour pool — with checkout-aware availability so a started fill's flour is subtracted from what the next fill sees.

**Architecture:** Two changes on top of Plan A (soft-block). (1) Remove `qm_flour_moisture_test` from the fill task's `dependsOn` in the workflow templates so fill unlocks on coding+labels alone (like batch-coding is already parallelized) — the pool flour it draws was already QC-released by its producing job. (2) Make the flour-availability number *checkout-aware*: available = `computeStock(variety).onHand − Σ(in-progress fill tasks' still-owed flour for that variety)`, derived (no reservation store). Plan A's soft warning + negative-stock alarm already handle shortfall; this slice just decouples the gate and makes the shown availability honest.

**Tech Stack:** Express 5 + Mongoose + TS (backend), React 19 + Vite (frontend), Vitest.

**Spec:** `docs/superpowers/specs/2026-07-01-pack-from-stock-pool.md` (slice B of the pool work; lot-level FEFO draw is carved into slice **B2**). Builds on Plan A (`feat/pack-from-stock-a`).

## Global Constraints

- Backend `tsc --noEmit` clean before every commit; frontend verify with `npm run build`.
- Vitest: `cd backend && npx vitest run src/<file>.ts`.
- Never hard-block (Plan A holds) — this slice only changes *when fill unlocks* and *how available flour is computed*.
- Checkout is **derived** (no new reservation collection): available = on-hand − in-progress-fill commitments, recomputed per read.
- A fill's still-owed flour for checkout = `(targetUnits − alreadyTallied) × packSizeGrams / 1000` for that job's variety, summed over `in_progress` `packer_fill_pouches` tasks (excluding the job being evaluated).
- Fill parallelization drops only the `qm_flour_moisture_test` dependency; keep `packer_code_all_pouches` + `packer_apply_labels` deps (coding/labels must precede fill). Apply to every workflow variant that has a fill step (in_house/repack/outsourced) — the QC dep only exists where sieving does (in_house).
- Lot-level FEFO draw / traceability is OUT OF SCOPE here (slice B2) — consumption stays derived (`computeStock`) for now.

---

### Task 1: Checkout-aware available flour

**Files:**
- Modify: `backend/src/services/availability.ts` (the `packer_fill_pouches` flour input in `evaluateTask`)
- Test: `backend/src/test-checkout-availability.ts` (create)

**Interfaces:**
- Consumes: `computeStock(orgId)` (per-variety `onHand`); `Task` (in-progress fills), `ProductionJob` (targetUnits/packSizeGrams), `PackTally` (already tallied).
- Produces: for an in_house fill, the flour input's `onHand` in `evaluateTask` is reduced by other in-progress fills' still-owed flour of the same variety (checkout). Exported helper `committedFlourKg(orgId, variety, exceptJobId): Promise<number>`.

- [ ] **Step 1: Write the failing test**

Create `backend/src/test-checkout-availability.ts`:

```ts
import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import ProductionJob from './models/ProductionJob'
import Task from './models/Task'
import { committedFlourKg } from './services/availability'

test('committedFlourKg sums other in-progress fills\' still-owed flour, excluding the evaluated job', async () => {
  await connectDB()
  const orgId = 'co-avail'
  // Job A: 300 units × 1kg, in-progress fill, nothing tallied → owes 300 kg of sharbati
  const a = await ProductionJob.create({ orgId, product: 'P', productCategory: 'flour', qty: 300, unit: 'kg',
    status: 'in_progress', shortId: 'A', grainVariety: 'sharbati', targetUnits: 300, packSizeGrams: 1000, isTest: false, productionMode: 'in_house', createdBy: 'qa' } as any)
  await Task.create({ orgId, jobId: a._id, taskType: 'packer_fill_pouches', roleRequired: 'packer', sequence: 1, status: 'in_progress', assignedTo: 'p' })
  const b = await ProductionJob.create({ orgId, product: 'P', productCategory: 'flour', qty: 100, unit: 'kg',
    status: 'in_progress', shortId: 'B', grainVariety: 'sharbati', targetUnits: 100, packSizeGrams: 1000, isTest: false, productionMode: 'in_house', createdBy: 'qa' } as any)
  await Task.create({ orgId, jobId: b._id, taskType: 'packer_fill_pouches', roleRequired: 'packer', sequence: 1, status: 'in_progress', assignedTo: 'p' })

  // Evaluating B: A's 300 kg is committed; B's own is excluded.
  assert.equal(await committedFlourKg(orgId, 'sharbati', String(b._id)), 300)
  // Evaluating A: B's 100 kg committed.
  assert.equal(await committedFlourKg(orgId, 'sharbati', String(a._id)), 100)
  // Different variety → 0.
  assert.equal(await committedFlourKg(orgId, 'ragi', String(a._id)), 0)
})
```

- [ ] **Step 2: Run it — fails**

Run: `cd backend && npx vitest run src/test-checkout-availability.ts`
Expected: FAIL — `committedFlourKg` not exported.

- [ ] **Step 3: Implement `committedFlourKg` + use it in `evaluateTask`**

In `backend/src/services/availability.ts`, add the helper (near the other async orchestrators):

```ts
// Checkout: flour (kg) already committed to OTHER in-progress fills of this variety, so a new fill's
// available pool is on-hand minus this. Still-owed = (targetUnits − tallied) × packSize, per job.
export async function committedFlourKg(orgId: string, variety: string, exceptJobId: string): Promise<number> {
  const fills = await Task.find({ orgId, taskType: 'packer_fill_pouches', status: 'in_progress' }).select('jobId').lean()
  const jobIds = fills.map(f => String(f.jobId)).filter(id => id !== exceptJobId)
  if (!jobIds.length) return 0
  const jobs = await ProductionJob.find({ _id: { $in: jobIds }, orgId, grainVariety: variety })
    .select('_id targetUnits packSizeGrams').lean()
  let committed = 0
  for (const j of jobs) {
    const tallies = await PackTally.find({ orgId, jobId: j._id, taskType: 'packer_fill_pouches' }).select('count').lean()
    const tallied = tallies.reduce((s, t) => s + (Number(t.count) || 0), 0)
    const owed = Math.max(0, (Number(j.targetUnits) || 0) - tallied)
    committed += (owed * (Number(j.packSizeGrams) || 0)) / 1000
  }
  return committed
}
```

Add `import Task from '../models/Task'` if not already imported in availability.ts.

Then, in `evaluateTask`, where the in_house fill flour input's `onHand` is set from `computeStock`, subtract the checkout:

```ts
    } else {
      const stock = await computeStock(orgId)
      const gross = stock[job.grainVariety]?.onHand ?? 0
      const committed = await committedFlourKg(orgId, job.grainVariety, String(job._id))
      onHand = gross - committed
    }
```

(Leave the repack/outsourced raw-material branch unchanged.)

- [ ] **Step 4: Run test to confirm it passes**

Run: `cd backend && npx vitest run src/test-checkout-availability.ts`
Expected: PASS. Then `npx tsc --noEmit` clean and `npx vitest run src/test-availability.ts` (existing availability tests) still pass.

- [ ] **Step 5: Commit**

```bash
git add backend/src/services/availability.ts backend/src/test-checkout-availability.ts
git commit -m "feat(stock): checkout-aware flour availability (subtract in-progress fill commitments)"
```

---

### Task 2: Parallelize the fill gate (drop the in-job sieving/QC dependency)

**Files:**
- Modify: `backend/src/workflows/flour.ts` (fill task `dependsOn` in each variant)
- Test: `backend/src/test-fill-parallel.ts` (create)

**Interfaces:**
- Consumes: `createTasksForJob` (unchanged); the workflow templates.
- Produces: a job's `packer_fill_pouches` becomes `ready` once `packer_code_all_pouches` + `packer_apply_labels` are done, WITHOUT waiting for `qm_flour_moisture_test` (this job's sieving QC).

- [ ] **Step 1: Write the failing test**

Create `backend/src/test-fill-parallel.ts`:

```ts
import { test } from 'vitest'
import assert from 'assert'
import { flourWorkflow } from './workflows/flour'

test('in_house fill no longer depends on this job\'s moisture/sieving QC', () => {
  const fill = flourWorkflow.find(t => t.taskType === 'packer_fill_pouches')!
  assert.ok(fill, 'fill task exists')
  assert.ok(!fill.dependsOn.includes('qm_flour_moisture_test'), 'fill must not wait on this job\'s sieving QC')
  // still gated on coding + labels
  assert.ok(fill.dependsOn.includes('packer_code_all_pouches'))
  assert.ok(fill.dependsOn.includes('packer_apply_labels'))
})
```

- [ ] **Step 2: Run it — fails**

Run: `cd backend && npx vitest run src/test-fill-parallel.ts`
Expected: FAIL — fill still lists `qm_flour_moisture_test`.

- [ ] **Step 3: Drop the QC dep from the fill task**

In `backend/src/workflows/flour.ts`, change the fill task line from:

```ts
  { taskType: 'packer_fill_pouches', roleRequired: 'packer', sequence: 23, dependsOn: ['packer_code_all_pouches', 'packer_apply_labels', 'qm_flour_moisture_test'], displayName: 'Fill Pouches/Jars', stage: 'packing' },
```

to:

```ts
  { taskType: 'packer_fill_pouches', roleRequired: 'packer', sequence: 23, dependsOn: ['packer_code_all_pouches', 'packer_apply_labels'], displayName: 'Fill Pouches/Jars', stage: 'packing' },
```

Check the repack/outsourced/blend variants (derived from base tasks lower in the file): if any of them re-declare the fill task's `dependsOn` including `qm_flour_moisture_test`, drop it there too. (The blend workflow's fill likely already omits it since blends have no sieving; verify and match.)

- [ ] **Step 4: Run test to confirm it passes**

Run: `cd backend && npx vitest run src/test-fill-parallel.ts`
Expected: PASS. Then `npx tsc --noEmit` clean and `npx vitest run src/test-task-availability.ts src/test-gating.ts` (workflow/graph tests) still pass — if any asserts the old fill dep, update it to the new parallelized dep (flag as a plan-mandated test change).

- [ ] **Step 5: Commit**

```bash
git add backend/src/workflows/flour.ts backend/src/test-fill-parallel.ts
git commit -m "feat(stock): parallelize fill — unlock on coding+labels, not this job's sieving QC"
```

---

## Final Verification
- [ ] `cd backend && npm test` → all pass (existing + 2 new suites); update any test that hard-asserted the old fill dep or non-checkout availability (flag each).
- [ ] `cd backend && npx tsc --noEmit` clean; `cd frontend && npm run build` clean (no FE change expected — Plan A's shortage warning already renders; it now reflects checkout-aware availability).
- [ ] Manual (localhost, hand to Tahsin): with flour in stock for a variety, a job's Fill card is actionable once coding+labels are done even before that job's own sieving QC; starting one job's fill reduces the availability another job's fill card shows for the same variety.

## Notes & carve-outs
- **B2 (next slice): lot-level FEFO draw + traceability.** Today intermediate consumption is *derived* (`computeStock`: produced − consumed-from-tallies). Making the pack trace to a specific SubLot → milling run → grain lot is a model change (explicit SubLot consumption records, FEFO selection at fill completion, and reconciling `computeStock`'s consumed side). Deferred to its own plan.
- **C (after B2): demand provisioning** (per-product yield %, up-front milling top-up/create, deadline pull-up).
- No FE change in this slice; the fill card's shortage warning (Plan A) now shows checkout-aware numbers automatically via `evaluateTask`.

## Self-Review
- **Spec coverage (slice B):** parallelized filling → Task 2; checkout allocation → Task 1; warn-not-block already shipped in Plan A. Lot-draw explicitly carved to B2. ✓
- **Placeholder scan:** Task 2 Step 3 asks to "check variants" — concrete (drop `qm_flour_moisture_test` where present); not a TBD. ✓
- **Type consistency:** `committedFlourKg(orgId, variety, exceptJobId): Promise<number>` used in `evaluateTask`'s flour branch; still-owed formula matches the checkout constraint. ✓
