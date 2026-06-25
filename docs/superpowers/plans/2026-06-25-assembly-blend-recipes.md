# Assembly-Blend Recipes Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let a finished-goods SKU be an *assembly blend* of multiple intermediate flours plus non-milled additives (e.g. pancake mix = wheat flour + ragi flour + sugar + leavening), with stock drawn down correctly across all components.

**Architecture:** Option A2 — a blend is the *front step* of the packing job (replaces mill+sieve). A new `blender_blend_mix` task consumes the components and produces SubLots of the output variety, which then flow through the normal packing line unchanged. Intermediate-component draw stays **derived** (extended `computeStock`); non-milled additives are debited from raw stock **FEFO** via `RawMaterialLedger`. The blend recipe lives on `ProductConfig` alongside the existing `grainRecipe`, set by an admin.

**Tech Stack:** Express 5 + TypeScript + Mongoose (MongoDB), backend only. Tests: vitest.

## Global Constraints

- Backend TS gate before every commit: `cd backend && npx tsc --noEmit` (strict, commonjs, ES2020).
- `orgId` always from `res.locals.orgId`; `createdBy`/`updatedBy` from `res.locals.uid` — never from `req.body`.
- Firebase Admin v14 modular imports only (not relevant here, but no `import admin from 'firebase-admin'`).
- Mongoose field additions must keep existing defaults intact — `productType` defaults to `'milled'` so every existing config and job behaves exactly as today.
- Intermediate-goods on-hand stays **derived** (no new ledger). Only additives (which are `RawMaterial`s) get ledger rows.
- Cost basis for valuation is **OUT OF SCOPE** (deferred) — do not touch `fgValueReport` / valuation.
- Tests use synthetic, isolated orgs (e.g. `org-blend-*`) so they never touch shared prod data; clean up created docs.
- Test commands: `cd backend && npx vitest run src/<file>.ts`.

---

## File Structure

| File | Change | Responsibility |
|---|---|---|
| `backend/src/models/ProductConfig.ts` | Modify | Add `productType` discriminator + `blendRecipe` (intermediate + additive components). |
| `backend/src/services/rawConsumption.ts` | Modify | Add `consumeBlend` + `drawAdditiveFefo` — FEFO additive debits on blend completion. |
| `backend/src/services/stock.ts` | Modify | `computeStock` subtracts each blend job's intermediate-component draw. |
| `backend/src/services/availability.ts` | Modify | Add `evaluateBlend` — kg-based capacity/shortage for the blend step. |
| `backend/src/workflows/flour.ts` | Modify | Add `blendWorkflow` template + `blender_blend_mix` task. |
| `backend/src/services/taskEngine.ts` | Modify | `createTasksForJob` picks `blendWorkflow` for blend varieties; `applyCompletionEffects` fires `consumeBlend`. |
| `backend/src/routes/tasks.ts` | Modify | Start-gate `blender_blend_mix` on component availability. |
| `backend/src/routes/productConfig.ts` | Modify | `POST /:productKey/blend-recipe` to set `productType` + `blendRecipe`. |
| `backend/src/test-blend-*.ts` | Create | Unit + contract tests per task. |

**Out of scope (follow-up plan):** the React blend-recipe editor on `ProductConfigPage.tsx`, and a `seed-blend-test.ts` seed. The backend is fully usable via the `blend-recipe` API + existing PO/job flow.

---

### Task 1: ProductConfig schema — `productType` + `blendRecipe`

**Files:**
- Modify: `backend/src/models/ProductConfig.ts`
- Test: `backend/src/test-blend-config-model.ts`

**Interfaces:**
- Produces: `ProductConfig.productType: 'milled' | 'blend'` (default `'milled'`); `ProductConfig.blendRecipe: { kind: 'intermediate' | 'additive'; ref: string; fraction: number }[]`. For `intermediate`, `ref` = source variety `productKey`; for `additive`, `ref` = `RawMaterial._id` (string).

- [ ] **Step 1: Write the failing test**

```ts
// backend/src/test-blend-config-model.ts
import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import ProductConfig from './models/ProductConfig'

const ORG = 'org-blend-model'

test('ProductConfig defaults productType=milled; blendRecipe round-trips', async () => {
  await connectDB()
  await ProductConfig.deleteMany({ orgId: ORG })

  const milled = await ProductConfig.create({ orgId: ORG, productKey: 'wheat_sharbati', kgPerDrum: 70, updatedBy: 'qa' })
  assert.equal(milled.get('productType'), 'milled', 'defaults to milled')

  const blend = await ProductConfig.create({
    orgId: ORG, productKey: 'pancake', kgPerDrum: 70, updatedBy: 'qa', productType: 'blend',
    blendRecipe: [
      { kind: 'intermediate', ref: 'wheat_sharbati', fraction: 0.7 },
      { kind: 'additive', ref: '64b2f0000000000000000001', fraction: 0.3 },
    ],
  })
  const reread = await ProductConfig.findById(blend._id).lean() as any
  assert.equal(reread.productType, 'blend')
  assert.equal(reread.blendRecipe.length, 2)
  assert.equal(reread.blendRecipe[0].kind, 'intermediate')
  assert.equal(reread.blendRecipe[0].ref, 'wheat_sharbati')
  assert.equal(reread.blendRecipe[1].fraction, 0.3)

  await ProductConfig.deleteMany({ orgId: ORG })
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && npx vitest run src/test-blend-config-model.ts`
Expected: FAIL — `productType` is `undefined` and `blendRecipe` is stripped (not in schema).

- [ ] **Step 3: Add the fields to the schema**

In `backend/src/models/ProductConfig.ts`, add these two fields to the schema object, right after the existing `grainRecipe` field:

```ts
  // Assembly-blend (Option A): a finished SKU built by mixing existing intermediate flours + non-milled
  // additives (e.g. pancake mix), as opposed to a 'milled' product made from raw grain. Drives the
  // blend task-graph + consumption. Default 'milled' so every existing config is unchanged.
  productType: { type: String, enum: ['milled', 'blend'], default: 'milled' },
  // Components for a productType:'blend'. fraction = share of OUTPUT kg (Σ ≈ 1.0).
  //  - kind 'intermediate': ref = source variety productKey; drawn from the derived flour pool.
  //  - kind 'additive':     ref = RawMaterial _id (string); drawn FEFO from raw stock at blend completion.
  blendRecipe: {
    type: [{
      _id: false,
      kind: { type: String, enum: ['intermediate', 'additive'], required: true },
      ref: { type: String, required: true },
      fraction: { type: Number, required: true },
    }],
    default: [],
  },
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd backend && npx vitest run src/test-blend-config-model.ts`
Expected: PASS

- [ ] **Step 5: tsc + commit**

```bash
cd backend && npx tsc --noEmit
git add backend/src/models/ProductConfig.ts backend/src/test-blend-config-model.ts
git commit -m "feat(blend): add productType + blendRecipe to ProductConfig"
```

---

### Task 2: `consumeBlend` — FEFO additive debits on blend completion

**Files:**
- Modify: `backend/src/services/rawConsumption.ts`
- Test: `backend/src/test-blend-consume.ts`

**Interfaces:**
- Consumes: `ProductConfig.productType/blendRecipe/kgPerDrum` (Task 1); existing `lotRemaining`, `flagDiscrepancy`, `RawMaterialLedger`, `GrainLot`, `ProductConfig` in this file.
- Produces: `export async function consumeBlend(orgId: string, jobId: string, userId: string): Promise<void>`. Writes `RawMaterialLedger` `reason:'consumption'` rows for ADDITIVE components only (intermediate draw is derived in `computeStock`, Task 3). Idempotent per job. Output kg = Σ this job's `SubLot.drumCount` × `kgPerDrum`.

- [ ] **Step 1: Write the failing test**

```ts
// backend/src/test-blend-consume.ts
import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import ProductionJob from './models/ProductionJob'
import ProductConfig from './models/ProductConfig'
import RawMaterial from './models/RawMaterial'
import GrainLot from './models/GrainLot'
import RawMaterialLedger from './models/RawMaterialLedger'
import SubLot from './models/SubLot'
import { consumeBlend } from './services/rawConsumption'

const ORG = 'org-blend-consume'

async function seedAdditive(varietyKey: string, lots: { lotId: string; qty: number; receivedAt: Date }[]) {
  const rm = await RawMaterial.create({ orgId: ORG, name: varietyKey, varietyKey, category: 'additive', createdBy: 'qa' })
  for (const l of lots) {
    await GrainLot.create({ orgId: ORG, rawMaterialId: rm._id, lotId: l.lotId, qtyReceived: l.qty, status: 'open', receivedBy: 'qa', receivedAt: l.receivedAt })
    await RawMaterialLedger.create({ orgId: ORG, rawMaterialId: rm._id, lotId: l.lotId, delta: l.qty, reason: 'receipt', createdBy: 'qa' })
  }
  return rm
}
const remaining = async (lotId: string) =>
  (await RawMaterialLedger.find({ orgId: ORG, lotId }).select('delta').lean()).reduce((s, r) => s + (r.delta as number), 0)

async function cleanup() {
  await Promise.all([
    ProductionJob.deleteMany({ orgId: ORG }), ProductConfig.deleteMany({ orgId: ORG }),
    RawMaterial.deleteMany({ orgId: ORG }), GrainLot.deleteMany({ orgId: ORG }),
    RawMaterialLedger.deleteMany({ orgId: ORG }), SubLot.deleteMany({ orgId: ORG }),
  ])
}

test('consumeBlend debits additives FEFO by output×fraction; idempotent; no intermediate ledger rows', async () => {
  await connectDB()
  await cleanup()

  const sugar = await seedAdditive('sugar', [
    { lotId: 'SUG-1', qty: 30, receivedAt: new Date('2026-01-01') }, // oldest → drawn first
    { lotId: 'SUG-2', qty: 100, receivedAt: new Date('2026-02-01') },
  ])
  // pancake = 0.7 wheat flour (intermediate) + 0.3 sugar (additive); kgPerDrum 50
  await ProductConfig.create({
    orgId: ORG, productKey: 'pancake', kgPerDrum: 50, updatedBy: 'qa', productType: 'blend',
    blendRecipe: [
      { kind: 'intermediate', ref: 'wheat_sharbati', fraction: 0.7 },
      { kind: 'additive', ref: String(sugar._id), fraction: 0.3 },
    ],
  })
  const job = await ProductionJob.create({ orgId: ORG, product: 'Pancake 1kg', productCategory: 'mix', qty: 100, unit: 'kg', grainVariety: 'pancake', productionMode: 'in_house', createdBy: 'qa' })
  await SubLot.create({ orgId: ORG, jobId: job._id, index: 1, drumCount: 2, quality: 'normal', createdBy: 'qa' }) // 2×50 = 100 kg output

  await consumeBlend(ORG, String(job._id), 'qa')

  // sugar needed = 100 × 0.3 = 30 → fully from SUG-1 (oldest)
  assert.equal(await remaining('SUG-1'), 0, 'oldest sugar lot drained first (FEFO)')
  assert.equal(await remaining('SUG-2'), 100, 'newer sugar lot untouched')
  assert.equal((await GrainLot.findOne({ orgId: ORG, lotId: 'SUG-1' }))!.get('status'), 'exhausted')

  // no ledger row for the intermediate component (wheat) — that draw is derived, not written
  const wheatRows = await RawMaterialLedger.find({ orgId: ORG, reason: 'consumption' }).lean()
  assert.ok(wheatRows.every(r => String(r.rawMaterialId) === String(sugar._id)), 'only additive consumption rows exist')

  // idempotent: a second call writes nothing more
  await consumeBlend(ORG, String(job._id), 'qa')
  assert.equal(await remaining('SUG-1'), 0)
  assert.equal(await remaining('SUG-2'), 100)

  await cleanup()
})

test('consumeBlend FEFO spans lots and flags shortfall', async () => {
  await connectDB()
  await cleanup()
  const salt = await seedAdditive('salt', [
    { lotId: 'SAL-1', qty: 5, receivedAt: new Date('2026-01-01') },
    { lotId: 'SAL-2', qty: 8, receivedAt: new Date('2026-02-01') },
  ]) // total 13, need 20 → shortfall 7
  await ProductConfig.create({
    orgId: ORG, productKey: 'saltmix', kgPerDrum: 100, updatedBy: 'qa', productType: 'blend',
    blendRecipe: [{ kind: 'additive', ref: String(salt._id), fraction: 0.2 }],
  })
  const job = await ProductionJob.create({ orgId: ORG, product: 'Saltmix', productCategory: 'mix', qty: 100, unit: 'kg', grainVariety: 'saltmix', productionMode: 'in_house', createdBy: 'qa' })
  await SubLot.create({ orgId: ORG, jobId: job._id, index: 1, drumCount: 1, quality: 'normal', createdBy: 'qa' }) // 100 kg output → need 20 kg salt

  await consumeBlend(ORG, String(job._id), 'qa')
  assert.equal(await remaining('SAL-1'), 0, 'first lot drained')
  assert.equal(await remaining('SAL-2'), 0, 'second lot drained')
  await cleanup()
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && npx vitest run src/test-blend-consume.ts`
Expected: FAIL — `consumeBlend` is not exported.

- [ ] **Step 3: Implement `consumeBlend` + `drawAdditiveFefo`**

In `backend/src/services/rawConsumption.ts`: add `import SubLot from '../models/SubLot'` to the imports block (after the other model imports), then add these two functions at the end of the file:

```ts
// Draw `required` kg of an ADDITIVE RawMaterial from its OPEN lots, oldest-first (FEFO). Writes one
// consumption ledger row per lot touched and exhausts depleted lots. Returns the unmet shortfall (0 if fully drawn).
async function drawAdditiveFefo(orgId: string, rawMaterialId: string, required: number, jobId: string, userId: string): Promise<number> {
  const lots = await GrainLot.find({ orgId, rawMaterialId, status: 'open' }).sort({ receivedAt: 1, createdAt: 1 }).select('lotId').lean()
  let need = required
  for (const lot of lots) {
    if (need <= 0) break
    const avail = await lotRemaining(orgId, lot.lotId as string)
    if (avail <= 0) continue
    const take = Math.min(avail, need)
    await RawMaterialLedger.create({
      orgId, rawMaterialId, lotId: lot.lotId, delta: -take, reason: 'consumption', jobId, createdBy: userId,
    })
    need -= take
    if (avail - take <= 0) {
      await GrainLot.findOneAndUpdate({ orgId, lotId: lot.lotId, status: 'open' }, { $set: { status: 'exhausted' } })
    }
  }
  return Math.max(0, need)
}

// Assembly-blend consumption — fires when a blender_blend_mix task completes. The blend OUTPUT (this
// job's sub-lots × kgPerDrum) drives how much of each component is drawn. INTERMEDIATE components are
// derived in computeStock (no ledger); here we only debit ADDITIVE components from raw stock, FEFO.
// Idempotent: one raw-ledger debit hook per job (matches consumeInHouseMilling / consumeReceivedLot).
export async function consumeBlend(orgId: string, jobId: string, userId: string): Promise<void> {
  const already = await RawMaterialLedger.exists({ orgId, jobId, reason: 'consumption' })
  if (already) return

  const job = await ProductionJob.findOne({ _id: jobId, orgId }).select('grainVariety').lean()
  if (!job?.grainVariety) return
  const cfg = await ProductConfig.findOne({ orgId, productKey: job.grainVariety }).select('productType blendRecipe kgPerDrum').lean() as
    { productType?: string; blendRecipe?: { kind: string; ref: string; fraction: number }[]; kgPerDrum?: number } | null
  if (!cfg || cfg.productType !== 'blend') return
  const recipe = cfg.blendRecipe ?? []
  const kgPerDrum = Number(cfg.kgPerDrum) || 0

  const subs = await SubLot.find({ orgId, jobId }).select('drumCount').lean()
  const outputKg = subs.reduce((s, sl) => s + (Number(sl.drumCount) || 0) * kgPerDrum, 0)
  if (outputKg <= 0) return

  for (const c of recipe) {
    if (c.kind !== 'additive') continue // intermediate draw is derived in computeStock
    const required = outputKg * c.fraction
    if (required <= 0) continue
    const shortfall = await drawAdditiveFefo(orgId, c.ref, required, jobId, userId)
    if (shortfall > 0) {
      await flagDiscrepancy(orgId, jobId, userId, `Blend additive ${c.ref}: short by ${shortfall.toFixed(2)} kg — open lots were insufficient.`)
    }
  }
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd backend && npx vitest run src/test-blend-consume.ts`
Expected: PASS (2 tests)

- [ ] **Step 5: tsc + commit**

```bash
cd backend && npx tsc --noEmit
git add backend/src/services/rawConsumption.ts backend/src/test-blend-consume.ts
git commit -m "feat(blend): consumeBlend with FEFO additive draw"
```

---

### Task 3: `computeStock` subtracts intermediate-component draw

**Files:**
- Modify: `backend/src/services/stock.ts`
- Test: `backend/src/test-blend-stock.ts`

**Interfaces:**
- Consumes: `ProductConfig.productType/blendRecipe` (Task 1).
- Produces: `computeStock(orgId)` unchanged signature, but a blend job now (a) credits `produced[outputVariety]` from its SubLots (already happens) and (b) debits `consumed[componentVariety] += thisJobOutputKg × fraction` for each `intermediate` component.

- [ ] **Step 1: Write the failing test**

```ts
// backend/src/test-blend-stock.ts
import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import ProductionJob from './models/ProductionJob'
import ProductConfig from './models/ProductConfig'
import SubLot from './models/SubLot'
import { computeStock } from './services/stock'

const ORG = 'org-blend-stock'
async function cleanup() {
  await Promise.all([ProductionJob.deleteMany({ orgId: ORG }), ProductConfig.deleteMany({ orgId: ORG }), SubLot.deleteMany({ orgId: ORG })])
}

test('a blend job credits its output variety and debits its intermediate components', async () => {
  await connectDB()
  await cleanup()

  // Configs: two milled flours + one blend (pancake = 0.7 wheat + 0.3 sugar[additive])
  await ProductConfig.create({ orgId: ORG, productKey: 'wheat_sharbati', kgPerDrum: 50, updatedBy: 'qa' })
  await ProductConfig.create({ orgId: ORG, productKey: 'pancake', kgPerDrum: 50, updatedBy: 'qa', productType: 'blend',
    blendRecipe: [{ kind: 'intermediate', ref: 'wheat_sharbati', fraction: 0.7 }, { kind: 'additive', ref: '64b2f0000000000000000001', fraction: 0.3 }] })

  // A wheat milling job produced 200 kg of wheat flour into the pool.
  const wheatJob = await ProductionJob.create({ orgId: ORG, product: 'Wheat 1kg', productCategory: 'flour', qty: 200, unit: 'kg', grainVariety: 'wheat_sharbati', productionMode: 'in_house', createdBy: 'qa' })
  await SubLot.create({ orgId: ORG, jobId: wheatJob._id, index: 1, drumCount: 4, quality: 'normal', createdBy: 'qa' }) // 4×50 = 200

  // A pancake blend job produced 100 kg of mix.
  const blendJob = await ProductionJob.create({ orgId: ORG, product: 'Pancake 1kg', productCategory: 'mix', qty: 100, unit: 'kg', grainVariety: 'pancake', productionMode: 'in_house', createdBy: 'qa' })
  await SubLot.create({ orgId: ORG, jobId: blendJob._id, index: 1, drumCount: 2, quality: 'normal', createdBy: 'qa' }) // 2×50 = 100

  const stock = await computeStock(ORG)
  // wheat: produced 200, consumed 100×0.7=70 by the blend → on-hand 130
  assert.equal(stock['wheat_sharbati'].produced, 200)
  assert.equal(stock['wheat_sharbati'].consumed, 70, 'blend drew 70 kg wheat flour')
  assert.equal(stock['wheat_sharbati'].onHand, 130)
  // pancake: produced 100, none packed yet → on-hand 100
  assert.equal(stock['pancake'].produced, 100)
  assert.equal(stock['pancake'].onHand, 100)

  await cleanup()
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && npx vitest run src/test-blend-stock.ts`
Expected: FAIL — `stock['wheat_sharbati'].consumed` is `0` (blend draw not yet subtracted).

- [ ] **Step 3: Extend `computeStock`**

In `backend/src/services/stock.ts`, inside `computeStock`:

(a) Widen the `ProductConfig` select to load the blend fields. Change:
```ts
    ProductConfig.find({ orgId }).select('productKey kgPerDrum'),
```
to:
```ts
    ProductConfig.find({ orgId }).select('productKey kgPerDrum productType blendRecipe'),
```

(b) After the `kgPerDrum` map, add a blend-recipe map:
```ts
  const blendByVariety = new Map<string, { kind: string; ref: string; fraction: number }[]>(
    kgConfigs
      .filter(c => (c.get('productType') as string) === 'blend')
      .map(c => [c.get('productKey') as string, (c.get('blendRecipe') as { kind: string; ref: string; fraction: number }[]) ?? []]),
  )
```

(c) Replace the "Produced" loop so it also tracks per-job output (needed to apply the recipe per job):
```ts
  // Produced: each sub-lot's drums × kgPerDrum(variety), attributed to its job's variety.
  const producedByJob = new Map<string, number>()
  for (const sl of subs) {
    const job = jobById.get(String(sl.get('jobId')))
    const variety = job?.get('grainVariety') as string | undefined
    if (!variety) continue
    const perDrum = kgPerDrum.get(variety) ?? 0
    const kg = (sl.get('drumCount') as number) * perDrum
    produced[variety] = (produced[variety] ?? 0) + kg
    producedByJob.set(String(job!._id), (producedByJob.get(String(job!._id)) ?? 0) + kg)
  }

  // Blend consumption: each blend job draws its INTERMEDIATE components by recipe fraction × its output.
  // (Additive components are debited to raw stock by consumeBlend, not here.)
  for (const job of jobs) {
    const variety = job.get('grainVariety') as string | undefined
    const recipe = variety ? blendByVariety.get(variety) : undefined
    if (!recipe?.length) continue
    const outputKg = producedByJob.get(String(job._id)) ?? 0
    if (outputKg <= 0) continue
    for (const c of recipe) {
      if (c.kind !== 'intermediate') continue
      consumed[c.ref] = (consumed[c.ref] ?? 0) + outputKg * c.fraction
    }
  }
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd backend && npx vitest run src/test-blend-stock.ts`
Expected: PASS

- [ ] **Step 5: Run the existing stock test (no regression) + tsc + commit**

```bash
cd backend && npx vitest run src/test-stock.ts && npx tsc --noEmit
git add backend/src/services/stock.ts backend/src/test-blend-stock.ts
git commit -m "feat(blend): computeStock debits intermediate-component draw"
```

---

### Task 4: `evaluateBlend` — kg-based capacity/shortage for the blend step

**Files:**
- Modify: `backend/src/services/availability.ts`
- Test: `backend/src/test-blend-availability.ts`

**Interfaces:**
- Consumes: `computeStock` (intermediate pools), `RawMaterialLedger` (additive on-hand), `ProductConfig.blendRecipe/kgPerDrum`, `SubLot` (this job's produced kg).
- Produces: `export interface BlendAvailability { maxKg: number; remaining: number; shortages: { kind: 'intermediate' | 'additive'; refId: string; name: string; required: number; onHand: number; deficit: number }[] }` and `export async function evaluateBlend(orgId: string, job: { _id: any; grainVariety?: string | null; qty?: number | null }): Promise<BlendAvailability>`. `maxKg` = min over components of `floor(onHand / fraction)`; `remaining` = `qty − thisJobProducedKg`.

- [ ] **Step 1: Write the failing test**

```ts
// backend/src/test-blend-availability.ts
import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import ProductionJob from './models/ProductionJob'
import ProductConfig from './models/ProductConfig'
import RawMaterial from './models/RawMaterial'
import GrainLot from './models/GrainLot'
import RawMaterialLedger from './models/RawMaterialLedger'
import SubLot from './models/SubLot'
import { evaluateBlend } from './services/availability'

const ORG = 'org-blend-avail'
async function cleanup() {
  await Promise.all([ProductionJob.deleteMany({ orgId: ORG }), ProductConfig.deleteMany({ orgId: ORG }),
    RawMaterial.deleteMany({ orgId: ORG }), GrainLot.deleteMany({ orgId: ORG }), RawMaterialLedger.deleteMany({ orgId: ORG }), SubLot.deleteMany({ orgId: ORG })])
}

test('evaluateBlend gates on the scarcest component and lists shortages', async () => {
  await connectDB()
  await cleanup()

  // wheat flour pool = 70 kg (one milled job, drumCount 1 × kgPerDrum 70)
  await ProductConfig.create({ orgId: ORG, productKey: 'wheat_sharbati', kgPerDrum: 70, updatedBy: 'qa' })
  const wheatJob = await ProductionJob.create({ orgId: ORG, product: 'W', productCategory: 'flour', qty: 70, unit: 'kg', grainVariety: 'wheat_sharbati', productionMode: 'in_house', createdBy: 'qa' })
  await SubLot.create({ orgId: ORG, jobId: wheatJob._id, index: 1, drumCount: 1, quality: 'normal', createdBy: 'qa' })

  // sugar additive pool = 100 kg
  const sugar = await RawMaterial.create({ orgId: ORG, name: 'sugar', varietyKey: 'sugar', category: 'additive', createdBy: 'qa' })
  await GrainLot.create({ orgId: ORG, rawMaterialId: sugar._id, lotId: 'SUG-1', qtyReceived: 100, status: 'open', receivedBy: 'qa', receivedAt: new Date('2026-01-01') })
  await RawMaterialLedger.create({ orgId: ORG, rawMaterialId: sugar._id, lotId: 'SUG-1', delta: 100, reason: 'receipt', createdBy: 'qa' })

  // pancake = 0.7 wheat + 0.3 sugar; target 200 kg, nothing produced yet
  await ProductConfig.create({ orgId: ORG, productKey: 'pancake', kgPerDrum: 50, updatedBy: 'qa', productType: 'blend',
    blendRecipe: [{ kind: 'intermediate', ref: 'wheat_sharbati', fraction: 0.7 }, { kind: 'additive', ref: String(sugar._id), fraction: 0.3 }] })
  const blendJob = await ProductionJob.create({ orgId: ORG, product: 'Pancake', productCategory: 'mix', qty: 200, unit: 'kg', grainVariety: 'pancake', productionMode: 'in_house', createdBy: 'qa' })

  const a = await evaluateBlend(ORG, { _id: blendJob._id, grainVariety: 'pancake', qty: 200 })
  // wheat: floor(70/0.7)=100 ; sugar: floor(100/0.3)=333 → maxKg = 100 (wheat is the binding constraint)
  assert.equal(a.maxKg, 100)
  assert.equal(a.remaining, 200)
  // shortage: wheat needs 200×0.7=140, on-hand 70 → deficit 70. sugar needs 60, on-hand 100 → ok.
  assert.equal(a.shortages.length, 1)
  assert.equal(a.shortages[0].refId, 'wheat_sharbati')
  assert.equal(a.shortages[0].deficit, 70)

  await cleanup()
})

test('evaluateBlend returns maxKg 0 when a component pool is empty', async () => {
  await connectDB()
  await cleanup()
  await ProductConfig.create({ orgId: ORG, productKey: 'ragi', kgPerDrum: 50, updatedBy: 'qa' }) // no SubLots → pool 0
  await ProductConfig.create({ orgId: ORG, productKey: 'mix2', kgPerDrum: 50, updatedBy: 'qa', productType: 'blend',
    blendRecipe: [{ kind: 'intermediate', ref: 'ragi', fraction: 1.0 }] })
  const job = await ProductionJob.create({ orgId: ORG, product: 'Mix2', productCategory: 'mix', qty: 100, unit: 'kg', grainVariety: 'mix2', productionMode: 'in_house', createdBy: 'qa' })
  const a = await evaluateBlend(ORG, { _id: job._id, grainVariety: 'mix2', qty: 100 })
  assert.equal(a.maxKg, 0)
  assert.equal(a.remaining, 100)
  await cleanup()
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && npx vitest run src/test-blend-availability.ts`
Expected: FAIL — `evaluateBlend` is not exported.

- [ ] **Step 3: Implement `evaluateBlend`**

In `backend/src/services/availability.ts`: add imports `import RawMaterialLedger from '../models/RawMaterialLedger'`, `import ProductConfig from '../models/ProductConfig'`, `import SubLot from '../models/SubLot'` (alongside the existing model imports). Then append:

```ts
export interface BlendAvailability {
  maxKg: number
  remaining: number
  shortages: { kind: 'intermediate' | 'additive'; refId: string; name: string; required: number; onHand: number; deficit: number }[]
}

// Capacity for a blend (assembly) step in KG. To make 1 kg of blend you need `fraction` kg of each
// component, so maxKg = min over components of floor(onHand / fraction). Intermediate components read
// the derived flour pool (computeStock); additive components read raw on-hand (Σ ledger delta).
export async function evaluateBlend(
  orgId: string, job: { _id: mongoose.Types.ObjectId | string; grainVariety?: string | null; qty?: number | null },
): Promise<BlendAvailability> {
  const variety = job.grainVariety ?? undefined
  if (!variety) return { maxKg: 0, remaining: 0, shortages: [] }
  const cfg = await ProductConfig.findOne({ orgId, productKey: variety }).select('blendRecipe kgPerDrum').lean() as
    { blendRecipe?: { kind: string; ref: string; fraction: number }[]; kgPerDrum?: number } | null
  const recipe = cfg?.blendRecipe ?? []
  const kgPerDrum = Number(cfg?.kgPerDrum) || 0

  // remaining = target kg − this job's already-produced output (its sub-lots × kgPerDrum)
  const subs = await SubLot.find({ orgId, jobId: job._id }).select('drumCount').lean()
  const producedKg = subs.reduce((s, sl) => s + (Number(sl.drumCount) || 0) * kgPerDrum, 0)
  const remaining = Math.max(0, (Number(job.qty) || 0) - producedKg)

  if (!recipe.length) return { maxKg: remaining, remaining, shortages: [] }

  const stock = await computeStock(orgId)
  const inputs: { kind: 'intermediate' | 'additive'; ref: string; perKg: number; onHand: number }[] = []
  for (const c of recipe) {
    if (c.kind === 'intermediate') {
      inputs.push({ kind: 'intermediate', ref: c.ref, perKg: c.fraction, onHand: stock[c.ref]?.onHand ?? 0 })
    } else {
      const rows = await RawMaterialLedger.find({ orgId, rawMaterialId: c.ref }).select('delta').lean()
      const onHand = rows.reduce((s, r) => s + (r.delta as number), 0)
      inputs.push({ kind: 'additive', ref: c.ref, perKg: c.fraction, onHand })
    }
  }

  const maxKg = inputs.length
    ? Math.min(...inputs.map(i => (i.perKg > 0 ? Math.floor(i.onHand / i.perKg) : 0)))
    : remaining
  const shortages: BlendAvailability['shortages'] = []
  for (const i of inputs) {
    const required = remaining * i.perKg
    if (i.onHand < required) {
      shortages.push({ kind: i.kind, refId: i.ref, name: i.ref, required, onHand: i.onHand, deficit: required - i.onHand })
    }
  }
  return { maxKg, remaining, shortages }
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd backend && npx vitest run src/test-blend-availability.ts`
Expected: PASS (2 tests)

- [ ] **Step 5: tsc + commit**

```bash
cd backend && npx tsc --noEmit
git add backend/src/services/availability.ts backend/src/test-blend-availability.ts
git commit -m "feat(blend): evaluateBlend kg-based component gating"
```

---

### Task 5: `blendWorkflow` template + `createTasksForJob` selection

**Files:**
- Modify: `backend/src/workflows/flour.ts`
- Modify: `backend/src/services/taskEngine.ts` (`createTasksForJob` only)
- Test: `backend/src/test-blend-workflow.ts`

**Interfaces:**
- Produces: `export const blendWorkflow: TaskTemplate[]` — `blender_blend_mix` (role `miller`, root) → `qm_flour_moisture_test` (dep blend) → the existing packing line. `createTasksForJob` selects `blendWorkflow` when the job's variety `ProductConfig.productType === 'blend'`.
- Note: `blender_blend_mix` is NOT in the frontend `MILL_TYPES`/sieve consolidation sets, so it renders as a normal card (no change needed there).

- [ ] **Step 1: Write the failing test**

```ts
// backend/src/test-blend-workflow.ts
import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import ProductionJob from './models/ProductionJob'
import ProductConfig from './models/ProductConfig'
import Task from './models/Task'
import Organization from './models/Organization'
import { createTasksForJob } from './services/taskEngine'

const ORG = 'org-blend-wf'
async function cleanup() {
  const jobs = await ProductionJob.find({ orgId: ORG }).select('_id')
  await Task.deleteMany({ jobId: { $in: jobs.map(j => j._id) } })
  await Promise.all([ProductionJob.deleteMany({ orgId: ORG }), ProductConfig.deleteMany({ orgId: ORG }), Organization.deleteMany({ slug: ORG })])
}

test('a blend-variety job gets the blend workflow (blender_blend_mix root, no milling/sieving)', async () => {
  await connectDB()
  await cleanup()
  await Organization.create({ slug: ORG, name: 'Blend Test', settings: {} })
  await ProductConfig.create({ orgId: ORG, productKey: 'pancake', kgPerDrum: 50, updatedBy: 'qa', productType: 'blend',
    blendRecipe: [{ kind: 'intermediate', ref: 'wheat_sharbati', fraction: 1.0 }] })
  const job = await ProductionJob.create({ orgId: ORG, product: 'Pancake', productCategory: 'mix', qty: 100, unit: 'kg', grainVariety: 'pancake', productionMode: 'in_house', createdBy: 'qa' })

  await createTasksForJob(String(job._id), ORG, 'mix')
  const tasks = await Task.find({ orgId: ORG, jobId: job._id }).select('taskType status').lean()
  const types = tasks.map(t => t.taskType)

  assert.ok(types.includes('blender_blend_mix'), 'has the blend step')
  assert.ok(!types.includes('miller_milling'), 'no milling')
  assert.ok(!types.includes('siever_sieve_run'), 'no sieving')
  assert.ok(types.includes('packer_fill_pouches'), 'still has the packing line')
  assert.ok(types.includes('packer_box_and_carton'), 'still has carton')
  const blend = tasks.find(t => t.taskType === 'blender_blend_mix')!
  assert.equal(blend.status, 'ready', 'blend step is a root task (unlocked)')

  await cleanup()
})

test('a milled-variety job is unaffected (still milling workflow)', async () => {
  await connectDB()
  await cleanup()
  await Organization.create({ slug: ORG, name: 'Blend Test', settings: {} })
  await ProductConfig.create({ orgId: ORG, productKey: 'wheat_sharbati', kgPerDrum: 70, updatedBy: 'qa' })
  const job = await ProductionJob.create({ orgId: ORG, product: 'Wheat', productCategory: 'flour', qty: 100, unit: 'kg', grainVariety: 'wheat_sharbati', productionMode: 'in_house', createdBy: 'qa' })
  await createTasksForJob(String(job._id), ORG, 'flour')
  const types = (await Task.find({ orgId: ORG, jobId: job._id }).select('taskType').lean()).map(t => t.taskType)
  assert.ok(types.includes('miller_milling'))
  assert.ok(!types.includes('blender_blend_mix'))
  await cleanup()
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && npx vitest run src/test-blend-workflow.ts`
Expected: FAIL — no `blender_blend_mix` task created (blend workflow not wired).

- [ ] **Step 3: Add `blendWorkflow` to `workflows/flour.ts`**

In `backend/src/workflows/flour.ts`, after the `outsourcedWorkflow` definition (before `export type ProductionMode`), add:

```ts
// Assembly-blend (Option A2): a finished SKU mixed from existing intermediate flours + non-milled
// additives (e.g. pancake mix). The blend step REPLACES milling+sieving — it consumes the components
// and produces the output variety's sub-lots — then the normal packing line runs unchanged. The
// intermediate-goods moisture gate is kept (rewired onto the blend output). The blend step's
// component consumption is wired in taskEngine (consumeBlend); selection is by ProductConfig.productType.
const MOISTURE_GATE = flourWorkflow.find(t => t.taskType === 'qm_flour_moisture_test')!
export const blendWorkflow: TaskTemplate[] = [
  { taskType: 'blender_blend_mix', roleRequired: 'miller', sequence: 4, dependsOn: [], displayName: 'Blend & Mix', stage: 'milling' },
  { ...MOISTURE_GATE, dependsOn: ['blender_blend_mix'] },
  ...PACKING_AND_DISPATCH,
]
```

(`PACKING_AND_DISPATCH` already includes `qm_release_batch_code` as a root, the coding/label track, `packer_fill_pouches` (which depends on `qm_flour_moisture_test`), seal, metal, QC2, and carton — so the moisture gate added above satisfies fill's dependency.)

- [ ] **Step 4: Wire selection in `createTasksForJob`**

In `backend/src/services/taskEngine.ts`, first add `blendWorkflow` to the existing import from `../workflows/flour`:
```ts
import { workflowFor, ProductionMode, blendWorkflow } from '../workflows/flour'
```
(adjust to match the current import line — it currently imports `{ workflowFor, ProductionMode }`).

Then, in `createTasksForJob`, replace:
```ts
  let template = workflowFor(mode)
```
with:
```ts
  // A blend variety (ProductConfig.productType==='blend') uses the assembly-blend graph instead of the
  // mode's mill/repack/outsourced graph. pcfg is already loaded above for fillMethod.
  let template = pcfg?.get('productType') === 'blend' ? blendWorkflow : workflowFor(mode)
```

- [ ] **Step 5: Run test to verify it passes**

Run: `cd backend && npx vitest run src/test-blend-workflow.ts`
Expected: PASS (2 tests)

- [ ] **Step 6: Regression (workflow tests) + tsc + commit**

```bash
cd backend && npx vitest run src/test-workflow.ts src/test-ws2-workflow-restructure.ts && npx tsc --noEmit
git add backend/src/workflows/flour.ts backend/src/services/taskEngine.ts backend/src/test-blend-workflow.ts
git commit -m "feat(blend): blendWorkflow + createTasksForJob selection"
```

---

### Task 6: Fire `consumeBlend` on completion + start-gate the blend step

**Files:**
- Modify: `backend/src/services/taskEngine.ts` (`applyCompletionEffects`)
- Modify: `backend/src/routes/tasks.ts` (start handler)
- Test: `backend/src/test-blend-gate.ts`

**Interfaces:**
- Consumes: `consumeBlend` (Task 2), `evaluateBlend` (Task 4).
- Produces: completing a `blender_blend_mix` task calls `consumeBlend` (non-fatal). Starting one returns `409 { error: 'task_blocked_insufficient_material', shortages }` when `maxKg === 0 && remaining > 0`.

- [ ] **Step 1: Write the failing test**

```ts
// backend/src/test-blend-gate.ts
import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import ProductionJob from './models/ProductionJob'
import ProductConfig from './models/ProductConfig'
import { as, makeTask } from './test/http'

const ORG = 'org-blend-gate'
async function cleanup() {
  await Promise.all([ProductionJob.deleteMany({ orgId: ORG }), ProductConfig.deleteMany({ orgId: ORG })])
}

test('starting a blend step is blocked (409) when components are empty', async () => {
  await connectDB()
  await cleanup()
  await ProductConfig.create({ orgId: ORG, productKey: 'ragi', kgPerDrum: 50, updatedBy: 'qa' }) // pool 0 (no sub-lots)
  await ProductConfig.create({ orgId: ORG, productKey: 'mix3', kgPerDrum: 50, updatedBy: 'qa', productType: 'blend',
    blendRecipe: [{ kind: 'intermediate', ref: 'ragi', fraction: 1.0 }] })
  const job = await ProductionJob.create({ orgId: ORG, product: 'Mix3', productCategory: 'mix', qty: 100, unit: 'kg', grainVariety: 'mix3', productionMode: 'in_house', createdBy: 'qa' })
  const task = await makeTask(ORG, { jobId: job._id, taskType: 'blender_blend_mix', roleRequired: 'miller', status: 'ready' })

  const res = await as({ roles: ['miller'], orgId: ORG, uid: 'miller-x' }).post(`/api/tasks/${task._id}/start`)
  assert.equal(res.status, 409)
  assert.equal(res.body.error, 'task_blocked_insufficient_material')
  await cleanup()
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && npx vitest run src/test-blend-gate.ts`
Expected: FAIL — start returns 200 (no blend gate yet).

- [ ] **Step 3: Fire `consumeBlend` on completion**

In `backend/src/services/taskEngine.ts`, add `consumeBlend` to the existing import from `./rawConsumption`:
```ts
import { consumeInHouseMilling, consumeReceivedLot, findOrCreateRawMaterialForVariety, consumeBlend } from './rawConsumption'
```
(adjust to match the current import line).

In `applyCompletionEffects`, after the `miller_milling` block (right before the `packer_box_and_carton` block), add:
```ts
  // Assembly-blend step: draw the additive components from raw stock (intermediate draw is derived in
  // computeStock). Non-fatal — a consumption fault can't block the blend's completion.
  if (task.taskType === 'blender_blend_mix') {
    try { await consumeBlend(task.orgId, String(task.jobId), userId) }
    catch (err) { console.error('[consumeBlend] non-fatal:', err) }
  }
```

- [ ] **Step 4: Add the start gate**

In `backend/src/routes/tasks.ts`, add `evaluateBlend` to the existing import from `../services/availability`:
```ts
import { evaluateTask, evaluateBlend } from '../services/availability'
```
(adjust to match the current import line — it currently imports `{ evaluateTask }`).

In the `POST /:id/start` handler, after the existing skill-gate check (`if (gateErr) return ...`) and before the `await startTask(...)` call, add:
```ts
    // Assembly-blend start gate: don't let a blend begin with no component stock (kg-based, mirrors
    // the packing material gate). Surfaces the scarce component as a shortage list.
    if (task.get('taskType') === 'blender_blend_mix') {
      const job = await ProductionJob.findById(task.get('jobId'))
      if (job) {
        const a = await evaluateBlend(res.locals.orgId, { _id: job._id, grainVariety: job.get('grainVariety'), qty: job.get('qty') })
        if (a.maxKg === 0 && a.remaining > 0) {
          return res.status(409).json({ error: 'task_blocked_insufficient_material', shortages: a.shortages })
        }
      }
    }
```
(`ProductionJob` is already imported in this file.)

- [ ] **Step 5: Run test to verify it passes**

Run: `cd backend && npx vitest run src/test-blend-gate.ts`
Expected: PASS

- [ ] **Step 6: Regression (jobs/tasks contracts) + tsc + commit**

```bash
cd backend && npx vitest run src/test-tasks-routes-contract.ts src/test-merged-snapshot.ts && npx tsc --noEmit
git add backend/src/services/taskEngine.ts backend/src/routes/tasks.ts backend/src/test-blend-gate.ts
git commit -m "feat(blend): consumeBlend on completion + start-gate on components"
```

---

### Task 7: `POST /product-config/:productKey/blend-recipe` admin API

**Files:**
- Modify: `backend/src/routes/productConfig.ts`
- Test: `backend/src/test-blend-recipe-route.ts`

**Interfaces:**
- Consumes: `ProductConfig` schema (Task 1). Roles: same `KG_DRUM_ROLES` (`plant_manager`, `ops_manager`) as `kgPerDrum`.
- Produces: `POST /product-config/:productKey/blend-recipe` body `{ blendRecipe: [{ kind, ref, fraction }] }` → sets `productType:'blend'` + validated `blendRecipe`. Validates: non-empty; each `fraction > 0`; Σ ≈ 1.0 (±0.01); each `intermediate.ref` is an existing `ProductConfig.productKey`; each `additive.ref` is a valid `ObjectId` of an existing `RawMaterial`.

- [ ] **Step 1: Write the failing test**

```ts
// backend/src/test-blend-recipe-route.ts
import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import ProductConfig from './models/ProductConfig'
import RawMaterial from './models/RawMaterial'
import { as } from './test/http'

const ORG = 'org-blend-route'
async function cleanup() {
  await Promise.all([ProductConfig.deleteMany({ orgId: ORG }), RawMaterial.deleteMany({ orgId: ORG })])
}

test('blend-recipe route sets productType+blendRecipe; validates fractions and refs', async () => {
  await connectDB()
  await cleanup()
  await ProductConfig.create({ orgId: ORG, productKey: 'wheat_sharbati', kgPerDrum: 70, updatedBy: 'qa' })
  await ProductConfig.create({ orgId: ORG, productKey: 'pancake', kgPerDrum: 50, updatedBy: 'qa' }) // stub, milled by default
  const sugar = await RawMaterial.create({ orgId: ORG, name: 'sugar', varietyKey: 'sugar', category: 'additive', createdBy: 'qa' })

  const mgr = () => as({ roles: ['ops_manager'], orgId: ORG, uid: 'mgr' })

  // happy path
  const ok = await mgr().post('/api/product-config/pancake/blend-recipe').send({
    blendRecipe: [
      { kind: 'intermediate', ref: 'wheat_sharbati', fraction: 0.7 },
      { kind: 'additive', ref: String(sugar._id), fraction: 0.3 },
    ],
  })
  assert.equal(ok.status, 200)
  const saved = await ProductConfig.findOne({ orgId: ORG, productKey: 'pancake' }).lean() as any
  assert.equal(saved.productType, 'blend')
  assert.equal(saved.blendRecipe.length, 2)

  // fractions don't sum to 1
  const badSum = await mgr().post('/api/product-config/pancake/blend-recipe').send({
    blendRecipe: [{ kind: 'intermediate', ref: 'wheat_sharbati', fraction: 0.5 }],
  })
  assert.equal(badSum.status, 400)

  // unknown intermediate variety
  const badVar = await mgr().post('/api/product-config/pancake/blend-recipe').send({
    blendRecipe: [{ kind: 'intermediate', ref: 'nonexistent', fraction: 1.0 }],
  })
  assert.equal(badVar.status, 400)

  // non-manager forbidden
  const forbidden = await as({ roles: ['packer'], orgId: ORG, uid: 'p' }).post('/api/product-config/pancake/blend-recipe').send({
    blendRecipe: [{ kind: 'intermediate', ref: 'wheat_sharbati', fraction: 1.0 }],
  })
  assert.equal(forbidden.status, 403)

  await cleanup()
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && npx vitest run src/test-blend-recipe-route.ts`
Expected: FAIL — route returns 404 (not defined; `/:productKey/...` POST has no `blend-recipe` handler).

- [ ] **Step 3: Add the route**

In `backend/src/routes/productConfig.ts`, after the `/:productKey/raw-mapping` handler (before `/:productKey/audit`), add:

```ts
// Save the assembly-blend recipe for a product (plant/ops manager only): sets productType='blend' and
// the component list. fraction = share of output kg (Σ ≈ 1.0). intermediate.ref = a known productKey;
// additive.ref = a known RawMaterial _id.
router.post('/:productKey/blend-recipe', requireAuth, async (req, res) => {
  if (!KG_DRUM_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  const raw: unknown = req.body?.blendRecipe
  if (!Array.isArray(raw) || raw.length === 0) return res.status(400).json({ error: 'invalid_value' })

  const recipe: { kind: 'intermediate' | 'additive'; ref: string; fraction: number }[] = []
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') return res.status(400).json({ error: 'invalid_value' })
    const kind = (entry as any).kind
    const fraction = Number((entry as any).fraction)
    const ref = String((entry as any).ref ?? '')
    if (kind !== 'intermediate' && kind !== 'additive') return res.status(400).json({ error: 'invalid_value' })
    if (!Number.isFinite(fraction) || fraction <= 0) return res.status(400).json({ error: 'invalid_value' })
    if (!ref) return res.status(400).json({ error: 'invalid_value' })
    recipe.push({ kind, ref, fraction })
  }
  const sum = recipe.reduce((acc, r) => acc + r.fraction, 0)
  if (Math.abs(sum - 1) > 0.01) return res.status(400).json({ error: 'invalid_value' })

  // Validate refs: intermediate → existing productKey; additive → existing RawMaterial _id.
  for (const c of recipe) {
    if (c.kind === 'intermediate') {
      const exists = await ProductConfig.exists({ orgId: res.locals.orgId, productKey: c.ref })
      if (!exists) return res.status(400).json({ error: 'invalid_value', field: c.ref })
    } else {
      if (!mongoose.Types.ObjectId.isValid(c.ref)) return res.status(400).json({ error: 'invalid_value', field: c.ref })
      const exists = await RawMaterial.exists({ orgId: res.locals.orgId, _id: c.ref })
      if (!exists) return res.status(400).json({ error: 'invalid_value', field: c.ref })
    }
  }

  try {
    const existing = await ProductConfig.findOne({ orgId: res.locals.orgId, productKey: req.params.productKey })
    if (!existing) return res.status(404).json({ error: 'not_found' })
    await ProductConfig.findOneAndUpdate(
      { orgId: res.locals.orgId, productKey: req.params.productKey },
      { $set: { productType: 'blend', blendRecipe: recipe, updatedBy: res.locals.uid } },
    )
    await ConfigAuditLog.create({
      orgId: res.locals.orgId as string, scope: 'product_config', key: req.params.productKey as string,
      param: 'blend_recipe', oldValue: existing.get('blendRecipe') ?? null, newValue: recipe,
      changedBy: (res.locals.displayName || res.locals.uid) as string,
    })
    res.json({ ok: true })
  } catch (err) {
    console.error('[product-config blend-recipe]', err)
    res.status(400).json({ error: 'config_update_failed' })
  }
})
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd backend && npx vitest run src/test-blend-recipe-route.ts`
Expected: PASS

- [ ] **Step 5: Full suite + tsc + commit**

```bash
cd backend && npx tsc --noEmit && npx vitest run
git add backend/src/routes/productConfig.ts backend/src/test-blend-recipe-route.ts
git commit -m "feat(blend): blend-recipe admin API + validation"
```

---

## Self-Review

- **Spec coverage:** schema (T1) → consumption: additives (T2) + intermediate-derived (T3) → gating (T4) → workflow/task graph (T5) → completion hook + start gate (T6) → admin config API (T7). All four original gaps addressed: combine multiple intermediates (T3 + T5), non-milled additives (T2), per-component absolute draw via fractions (T2/T3/T4). FEFO additives (T2), cost basis deferred (untouched), seeded/synthetic test orgs (all tasks). ✅
- **Type consistency:** `blendRecipe` line shape `{ kind, ref, fraction }` identical across T1 schema, T2 `consumeBlend`, T3 `computeStock`, T4 `evaluateBlend`, T7 route. `evaluateBlend` signature/return (`maxKg`, `remaining`, `shortages`) consistent between T4 (def) and T6 (use). `consumeBlend(orgId, jobId, userId)` consistent T2↔T6. ✅
- **Known limitations (carried forward, acceptable for M0):** intermediate draw is recipe×output, not weighed-per-component actuals (same fidelity as `grainRecipe`); blend cost not rolled into FG valuation (deferred); blend output logged via the existing SubLot path (the operator-facing "how many drums" form is the follow-up UI plan).

## Out-of-Scope Follow-ups (separate plans)
1. **Frontend:** blend-recipe editor on `ProductConfigPage.tsx` (component picker: intermediates from `/product-config`, additives from `/raw-materials`; fraction inputs; productType toggle) + "Waiting on components" surfacing for the blend card.
2. **Seed:** `seed-blend-test.ts` — a `pancake` blend variety + components + a client SKU, for browser testing.
3. **Valuation:** intermediate cost basis → blend unit cost rollup into `fgValueReport`.
