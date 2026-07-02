# Pack-from-Stock — Plan C (minimal): demand provisioning for blend component flours

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** When a **blend** job is created, auto-create a milling-only job for each intermediate component flour that is short (component demand > current pool), so the component flour gets produced before the blend needs it.

**Architecture:** A blend job (`ProductConfig.productType === 'blend'`) mixes existing flours — it has no milling/sieving of its own. So its component flours must be produced by separate milling jobs. This adds (1) a **milling-only workflow** (the milling+sieving stages of `flourWorkflow`, terminating after the moisture gate — flour lands in the pool as SubLots, nothing gets packed), and (2) a **provisioning hook** inside `createTasksForJob` (the single choke point all job-creation paths call) that, for a blend job, computes each intermediate component's shortfall and creates a milling-only job for it.

**Minimal scope (decided with Tahsin 2026-07-02):** create-on-shortfall only. NO top-up of existing not-started milling jobs (instead: a simple "skip if an open milling-only job for that variety already exists" dedupe guard). The milling job **inherits the blend's `deliveryDeadline`** (no fancy pull-up offset). Nets shortfall against `computeStock` on-hand only. `yieldPct` / gross-up already exist and are unchanged (grain gross-up happens automatically via `consumeInHouseMilling` when the milling job runs).

**Tech Stack:** Express 5 + Mongoose + TS, Vitest.

**Spec:** `docs/superpowers/specs/2026-07-01-pack-from-stock-pool.md` (slice C, minimal). Builds on `feat/pack-from-stock-b2` (HEAD `2834b29`).

## Global Constraints
- Backend `tsc --noEmit` clean before every commit; Vitest: `cd backend && npx vitest run src/<file>.ts`.
- Provisioning is **non-fatal** (try/catch): a provisioning failure must never block the blend job's own task creation.
- **No infinite recursion:** milling-only jobs are `productType 'milled'` (not blend), so creating one won't re-trigger provisioning. Do not weaken this invariant.
- **Dedupe guard:** before creating a milling-only job for variety V, skip if an open (`status` in `pending`/`in_progress`) milling-only job for V already exists.
- Milling-only job field allowlist: explicit fields only (no `...spread`), no `clientSku`/`clientName`/`poNumber`/`sourceAllocations` (it's a to-stock job), `deliveryDeadline` = the blend job's, `productionMode: 'in_house'`, `millingOnly: true`, `grainVariety: V`, `qty` = shortfall kg, `unit: 'kg'`, `shortId` from `assignShortId(orgId, V)`.
- Component demand = `blendJob.qty × fraction` (blend job `qty` is the target flour kg); shortfall = `demand − computeStock(orgId)[V].onHand` (floored at 0).

---

### Task 1: Milling-only workflow + `millingOnly` flag + routing

**Files:**
- Modify: `backend/src/workflows/flour.ts` (add `millingOnlyWorkflow`)
- Modify: `backend/src/models/ProductionJob.ts` (add `millingOnly` field)
- Modify: `backend/src/services/taskEngine.ts` (`createTasksForJob` — route to `millingOnlyWorkflow`)
- Test: `backend/src/test-milling-only.ts`

**Interfaces:**
- Produces: `millingOnlyWorkflow: TaskTemplate[]` (milling+sieving stages only); `ProductionJob.millingOnly: boolean`; a job with `millingOnly:true` gets ONLY milling/sieving tasks (no packing/dispatch), via `createTasksForJob`.

- [ ] **Step 1: Write the failing test**

Create `backend/src/test-milling-only.ts`:

```ts
import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import ProductionJob from './models/ProductionJob'
import Task from './models/Task'
import { createTasksForJob } from './services/taskEngine'
import { millingOnlyWorkflow } from './workflows/flour'

test('millingOnlyWorkflow is milling+sieving only, no packing/dispatch', () => {
  assert.ok(millingOnlyWorkflow.length > 0)
  assert.ok(millingOnlyWorkflow.every(t => t.stage === 'milling' || t.stage === 'sieving'),
    'no packing/dispatch stages')
  assert.ok(millingOnlyWorkflow.some(t => t.taskType === 'miller_milling'))
  assert.ok(millingOnlyWorkflow.some(t => t.taskType === 'siever_sieve_run'))
  assert.ok(!millingOnlyWorkflow.some(t => t.taskType === 'packer_fill_pouches'), 'no fill step')
})

test('createTasksForJob on a millingOnly job creates only milling/sieving tasks', async () => {
  await connectDB()
  const orgId = 'co-millonly'
  const job = await ProductionJob.create({ orgId, product: 'Milling: sharbati', productCategory: 'flour',
    qty: 100, unit: 'kg', status: 'pending', shortId: 'MO-1', grainVariety: 'sharbati',
    deliveryDeadline: new Date(Date.now() + 3 * 864e5), productionMode: 'in_house', millingOnly: true, createdBy: 'qa' } as any)
  await createTasksForJob(String(job._id), orgId, 'flour')
  const types = (await Task.find({ orgId, jobId: job._id }).lean()).map(t => t.taskType)
  assert.ok(types.includes('miller_milling'))
  assert.ok(types.includes('siever_sieve_run'))
  assert.ok(!types.includes('packer_fill_pouches'), 'milling-only job has no fill task')
  assert.ok(!types.includes('packer_box_and_carton'), 'no carton task')
})
```

- [ ] **Step 2: Run it — fails**

Run: `cd backend && npx vitest run src/test-milling-only.ts`
Expected: FAIL — `millingOnlyWorkflow` not exported / `millingOnly` field ignored.

- [ ] **Step 3: Add `millingOnlyWorkflow`**

In `backend/src/workflows/flour.ts`, after `flourWorkflow` is defined, add:

```ts
// Milling-only (make-to-stock): the milling + sieving stages of the flour workflow, terminating after
// the moisture gate + post-run clean. Produces intermediate flour into the pool (SubLots at sieve run);
// NOTHING is packed. Used by demand provisioning to replenish a blend's component flours.
export const millingOnlyWorkflow: TaskTemplate[] =
  flourWorkflow.filter(t => t.stage === 'milling' || t.stage === 'sieving')
```

(Every milling/sieving task's `dependsOn` references only other milling/sieving tasks, so the filtered subset is self-consistent; the `.filter(Boolean)` dependency wiring in `createTasksForJob` drops any dangling refs regardless.)

- [ ] **Step 4: Add the `millingOnly` field**

In `backend/src/models/ProductionJob.ts`, add to the schema (near `productionMode` / `outsourced`):

```ts
  millingOnly: { type: Boolean, default: false },   // make-to-stock milling job (no packing); set by demand provisioning
```

- [ ] **Step 5: Route in `createTasksForJob`**

In `backend/src/services/taskEngine.ts`, at the template-selection line (currently `let template = pcfg?.get('productType') === 'blend' ? blendWorkflow : workflowFor(mode)`), add the milling-only branch FIRST (a milling-only job is never a blend), and import `millingOnlyWorkflow`:

```ts
  let template = job?.get('millingOnly')
    ? millingOnlyWorkflow
    : pcfg?.get('productType') === 'blend' ? blendWorkflow : workflowFor(mode)
```

Add `millingOnlyWorkflow` to the existing `import { ... } from '../workflows/flour'` line.

- [ ] **Step 6: Run test + tsc**

Run: `cd backend && npx vitest run src/test-milling-only.ts` → PASS. `npx tsc --noEmit` clean. Full suite `npx vitest run` green (routing change is additive — a job without `millingOnly` is unaffected).

- [ ] **Step 7: Commit**

```bash
git add backend/src/workflows/flour.ts backend/src/models/ProductionJob.ts backend/src/services/taskEngine.ts backend/src/test-milling-only.ts
git commit -m "feat(provision): milling-only workflow + millingOnly job flag + routing"
```

---

### Task 2: Provision blend component flours on blend-job creation

**Files:**
- Create: `backend/src/services/provisionMilling.ts`
- Modify: `backend/src/services/taskEngine.ts` (`createTasksForJob` — hook after tasks are created, for blend jobs)
- Test: `backend/src/test-provision-blend.ts`

**Interfaces:**
- Consumes: `computeStock` (`services/stock.ts`), `assignShortId` (`services/shortId`), `createTasksForJob` (recursively, for the milling-only job), `ProductConfig.blendRecipe`.
- Produces: `provisionBlendComponents(orgId: string, blendJobId: string, userId: string): Promise<{ created: string[] }>` — for each `intermediate`-kind component short on flour, creates a milling-only job (returns created job ids). Idempotent via the open-milling-only-job dedupe guard.

- [ ] **Step 1: Write the failing test**

Create `backend/src/test-provision-blend.ts`:

```ts
import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import ProductionJob from './models/ProductionJob'
import ProductConfig from './models/ProductConfig'
import Task from './models/Task'
import { createTasksForJob } from './services/taskEngine'
import { assignShortId } from './services/shortId'

async function mkBlendCfg(orgId: string) {
  // Blend 'pancake' = 60% jowar flour + 40% wheat flour (both intermediate).
  await ProductConfig.create({ orgId, productKey: 'pancake', kgPerDrum: 50, productType: 'blend', updatedBy: 'qa',
    blendRecipe: [{ kind: 'intermediate', ref: 'jowar', fraction: 0.6 }, { kind: 'intermediate', ref: 'wheat', fraction: 0.4 }] } as any)
  // Component varieties need a config too (for kgPerDrum when their milling job runs).
  await ProductConfig.create({ orgId, productKey: 'jowar', kgPerDrum: 50, productType: 'milled', updatedBy: 'qa' } as any)
  await ProductConfig.create({ orgId, productKey: 'wheat', kgPerDrum: 50, productType: 'milled', updatedBy: 'qa' } as any)
}

test('creating a blend job provisions milling-only jobs for short components', async () => {
  await connectDB()
  const orgId = 'co-prov'
  await mkBlendCfg(orgId)
  // Blend job needs 100 kg output → 60 kg jowar + 40 kg wheat. No flour in stock → both short.
  const shortId = await assignShortId(orgId, 'pancake')
  const blend = await ProductionJob.create({ orgId, product: 'Pancake Mix', productCategory: 'flour', qty: 100, unit: 'kg',
    status: 'pending', shortId, grainVariety: 'pancake', targetUnits: 100, packSizeGrams: 1000,
    deliveryDeadline: new Date(Date.now() + 5 * 864e5), productionMode: 'in_house', createdBy: 'qa' } as any)
  await createTasksForJob(String(blend._id), orgId, 'flour')  // provisioning fires inside this

  const milling = await ProductionJob.find({ orgId, millingOnly: true }).lean()
  const byVariety = new Map(milling.map(m => [m.grainVariety, m]))
  assert.ok(byVariety.has('jowar'), 'jowar milling job created')
  assert.ok(byVariety.has('wheat'), 'wheat milling job created')
  assert.equal(byVariety.get('jowar')!.qty, 60)   // 100 × 0.6
  assert.equal(byVariety.get('wheat')!.qty, 40)   // 100 × 0.4
  // Milling-only jobs inherit the blend's deadline and have milling tasks.
  const jowarTasks = (await Task.find({ orgId, jobId: byVariety.get('jowar')!._id }).lean()).map(t => t.taskType)
  assert.ok(jowarTasks.includes('miller_milling'))
  assert.ok(!jowarTasks.includes('packer_fill_pouches'))
})

test('provisioning is deduped: a second identical blend job does not double-create milling jobs', async () => {
  await connectDB()
  const orgId = 'co-prov2'
  await mkBlendCfg(orgId)
  for (const n of ['A', 'B']) {
    const shortId = await assignShortId(orgId, 'pancake')
    const blend = await ProductionJob.create({ orgId, product: 'Pancake Mix', productCategory: 'flour', qty: 100, unit: 'kg',
      status: 'pending', shortId, grainVariety: 'pancake', targetUnits: 100, packSizeGrams: 1000,
      deliveryDeadline: new Date(Date.now() + 5 * 864e5), productionMode: 'in_house', createdBy: 'qa' } as any)
    await createTasksForJob(String(blend._id), orgId, 'flour')
  }
  // Still only one open milling job per component (dedupe guard).
  assert.equal(await ProductionJob.countDocuments({ orgId, millingOnly: true, grainVariety: 'jowar' }), 1)
  assert.equal(await ProductionJob.countDocuments({ orgId, millingOnly: true, grainVariety: 'wheat' }), 1)
})
```

- [ ] **Step 2: Run it — fails**

Run: `cd backend && npx vitest run src/test-provision-blend.ts`
Expected: FAIL — no milling jobs created (provisioning not wired).

- [ ] **Step 3: Create the provisioning service**

`backend/src/services/provisionMilling.ts`:

```ts
import ProductionJob from '../models/ProductionJob'
import ProductConfig from '../models/ProductConfig'
import { computeStock } from './stock'
import { assignShortId } from './shortId'

// For a blend job, create a milling-only job for each intermediate component flour that is short
// (component demand > current pool). Minimal: create-on-shortfall, dedupe against open milling-only
// jobs, milling job inherits the blend's deadline. Grain gross-up happens later via consumeInHouseMilling.
// NOTE: caller must invoke createTasksForJob on each returned job id. (Kept out of here to avoid an
// import cycle with taskEngine — the hook in createTasksForJob wires the tasks.)
export async function provisionBlendComponents(
  orgId: string, blendJobId: string, userId: string,
): Promise<{ created: string[] }> {
  const blend = await ProductionJob.findById(blendJobId).lean()
  if (!blend?.grainVariety) return { created: [] }
  const cfg = await ProductConfig.findOne({ orgId, productKey: blend.grainVariety }).select('productType blendRecipe').lean() as
    { productType?: string; blendRecipe?: { kind: string; ref: string; fraction: number }[] } | null
  if (cfg?.productType !== 'blend') return { created: [] }
  const recipe = cfg.blendRecipe ?? []
  const outputKg = Number(blend.qty) || 0
  if (outputKg <= 0) return { created: [] }

  const stock = await computeStock(orgId)
  const created: string[] = []
  for (const c of recipe) {
    if (c.kind !== 'intermediate' || c.fraction <= 0) continue
    const demand = outputKg * c.fraction
    const onHand = stock[c.ref]?.onHand ?? 0
    const shortfall = demand - onHand
    if (shortfall <= 0) continue
    // Dedupe: skip if an open milling-only job for this variety already exists.
    const existing = await ProductionJob.exists({ orgId, millingOnly: true, grainVariety: c.ref, status: { $in: ['pending', 'in_progress'] } })
    if (existing) continue
    const shortId = await assignShortId(orgId, c.ref)
    const job = await ProductionJob.create({
      orgId, shortId, product: `Milling: ${c.ref}`, productCategory: 'flour',
      qty: shortfall, unit: 'kg', grainVariety: c.ref,
      deliveryDeadline: blend.deliveryDeadline, productionMode: 'in_house',
      millingOnly: true, priority: (blend as any).priority ?? 'normal', createdBy: userId,
    })
    created.push(String(job._id))
  }
  return { created }
}
```

- [ ] **Step 4: Hook it in `createTasksForJob`**

In `backend/src/services/taskEngine.ts`, at the END of `createTasksForJob` (after root tasks are unlocked / the function's existing work is done, before it returns), add — importing `provisionBlendComponents` at top:

```ts
  // Demand provisioning: a blend job mills no flour itself, so create milling-only jobs for its short
  // component flours (up front, so they have lead time). Non-fatal + guarded to blends only; the
  // milling-only jobs are productType 'milled' so this never recurses. (pcfg loaded above.)
  if (pcfg?.get('productType') === 'blend') {
    try {
      const { created } = await provisionBlendComponents(orgId, jobId, job?.get('createdBy') ?? 'system')
      for (const mjId of created) await createTasksForJob(mjId, orgId, 'flour')
    } catch (err) { console.error('[provision blend] non-fatal:', err) }
  }
```

Confirm `job` and `pcfg` are in scope at that point (they are — both loaded near the top of the function).

- [ ] **Step 5: Run test + full suite**

Run: `cd backend && npx vitest run src/test-provision-blend.ts` → PASS (2 tests). `npx tsc --noEmit` clean. Full suite `npx vitest run` green — existing blend tests must still pass (they create blend jobs; provisioning now also fires but only creates extra milling jobs, which shouldn't break their assertions — if a blend test counts total jobs or tasks org-wide, scope its assertion to the blend job or flag as plan-mandated).

- [ ] **Step 6: Commit**

```bash
git add backend/src/services/provisionMilling.ts backend/src/services/taskEngine.ts backend/src/test-provision-blend.ts
git commit -m "feat(provision): create milling-only jobs for short blend component flours on blend creation"
```

---

## Final Verification
- [ ] `cd backend && npm test` → all pass (existing + 2 new suites).
- [ ] `cd backend && npx tsc --noEmit` clean.
- [ ] Grep: `provisionBlendComponents` is called from exactly one place (the `createTasksForJob` hook), and the hook is guarded by `productType === 'blend'`.
- [ ] Confirm no import cycle breakage: `provisionMilling.ts` imports `stock`/`shortId`/models only (NOT `taskEngine`); `taskEngine` imports `provisionMilling`. One-directional.
- [ ] Manual (localhost, hand to Tahsin — note blends are dark, so this needs a blend `ProductConfig` to exercise): create a blend job with a short component → a milling-only job for that variety appears with milling/sieving tasks and the blend's deadline; a second identical blend job does not duplicate it.

## Notes & carve-outs (deferred beyond minimal)
- **Top-up of existing not-started milling jobs** (raise their qty instead of the dedupe-skip) — deferred; minimal uses skip-if-exists.
- **Deadline pull-up offset** (milling due strictly before the blend) — deferred; minimal inherits the blend's `deliveryDeadline` (backward scheduling still gives milling earlier per-stage due dates than packing).
- **Net against open milling jobs' expected output** (not just on-hand) — deferred; the dedupe guard covers the common repeat case.
- **Single-grain provisioning** — not needed: single-grain jobs already carry their own milling+sieving.
- **Blends are currently dark in prod** (`productType 'milled'`); this ships inert until a blend product is configured.

## Self-Review
- **Spec coverage (slice C, minimal):** provision component flours on blend creation → Task 2; milling to produce them → Task 1; yield gross-up already exists (unchanged); deadline "pull-up" → minimal = inherit (documented). ✓
- **Placeholder scan:** all steps carry real code; the "scope the assertion or flag" note in Task 2 Step 5 is a concrete conditional, not a TBD. ✓
- **Type consistency:** `provisionBlendComponents(orgId, blendJobId, userId) → {created: string[]}` identical in service def and the hook call; `millingOnly` field name consistent across model, workflow routing, provisioning create, and dedupe guard; `millingOnlyWorkflow` identical in flour.ts export, taskEngine import, and test. ✓
- **Recursion safety:** provisioning creates `millingOnly` (productType 'milled') jobs → hook's `productType === 'blend'` guard is false for them → no recursion. ✓
