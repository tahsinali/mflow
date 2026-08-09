# Plan-Driven Milling & Sieving — Implementation Plan (v1: structural reframe)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Detach milling/sieving from the per-PO job graph so flour exists as first-class, fungible, standalone inventory produced against a manager's plain daily plan — leaving packing/QC/dispatch PO-driven and drawing from the shared flour pool (which already works).

**Architecture:** Flour lots stop being stamped to a customer job. `SubLot` gains a direct `variety` + `grainLotId` and its `jobId` becomes optional; `computeStock` dual-reads variety (`subLot.variety ?? job.grainVariety`) so old job-stamped flour and new standalone flour coexist and drain naturally — no purge, no big-bang migration. A new `ProductionPlan` (mutable manager intention) and a siever "production run" surface (append-only fact) replace the per-job mill/sieve tasks for **new** flour jobs; in-flight jobs keep their old graph. Packing's availability gate (`evaluateTask` → `qcPassedOnHand`) is unchanged — new flour flows into the pool automatically.

**Tech Stack:** Express 5 + TypeScript + Mongoose (backend); React 19 + Vite + Tailwind v4 (frontend); Firebase Auth custom claims (role/orgId). Tests: repo `test-*.ts` route-contract style (supertest + firebase-auth mock + factories).

## Global Constraints

- **Security (never break):** `orgId` from `res.locals.orgId` only (never `req.body`); `createdBy`/`updatedBy` from `res.locals.uid`; explicit field allowlists on every `Model.create()` (no `...req.body` spreads); atomic `findOneAndUpdate` with condition filters (no blind updates); role check on both start and complete of any task route; opaque error codes to client, details logged server-side only.
- **Append-only rule (load-bearing for this feature):** *Intentions* (the plan) are editable in place. *Facts* (a production run/SubLot, a grain draw, a QC verdict) are append-only — corrected via reversal + corrected entry, never silently rewritten. A correction that collides with a downstream fact (flour already drawn) MUST surface the collision, never drive a lot negative.
- **Day-key:** all "day" values are IST `yyyy-mm-dd` strings, computed the same way `claimCoverageDigestDay`/`lastComplianceDigestOn` already do (reuse the existing IST day-key helper — do not invent a new one; find it via the coverage digest code in `backend/src/services/coverageDigest.ts`).
- **`isTest` reality:** `ProductionJob.isTest` does NOT exist as a schema field (silently stripped). New standalone flour is org-scoped test data via `orgIsTest(orgId)` (pilot mode), NOT a per-row flag — match the existing pattern; do not add a per-SubLot `isTest`.
- **`kgPerDrum` reality:** lives on `ProductConfig`, applied at read time via `backend/src/services/subLotKg.ts` (`subLotKg(kg, drumCount, kgPerDrum)`). Do not add it to SubLot.
- **TypeScript gates:** backend `cd backend && npx tsc --noEmit` before every commit; frontend `cd frontend && npm run build` (NOT `tsc --noEmit` — the build's `tsc -b` is stricter). Firebase Admin v14 modular imports only.
- **Out of scope for v1 (explicit fast-follows, do NOT build):** the "today's target" proposal engine, the demand rollup, shortage/coverage warnings + alarm + digest integration, board urgency date-walk, plan-edit notifications, blends as a second plan line-type, per-run mill temperature/cleaning process log migration, audit-trail (old→new) on plan edits.

## Two flagged sub-decisions (defaults chosen; veto at plan review)

- **Consumption-time grain check (default: KEEP, folded in).** MillStory's "two grain checks by design" (receipt-time on `GrainLot.qc` + consumption-time) means dropping the job-start grain check would lose a designed safety gate. Default: the siever's production entry captures a light `grainCondition {odourOk, visualOk, note}` when declaring the grain lot. If vetoed, drop the field and rely on receipt-time `GrainLot.qc` only.
- **Mill process HACCP log (default: NOT carried on the new entry).** The new siever card is deliberately "dead simple" (grain lot, grain used, flour out, choker). The elaborate per-run `MillRun` temperature/cleaning log is not part of it; temperature HACCP is assumed preserved by the existing floor-wide 45-min mill check (`POST /millRuns/check`). If that check is insufficient, the process log must be re-homed — flag before Phase 3.

---

## File Structure

**Backend — create:**
- `backend/src/models/ProductionPlan.ts` — mutable daily manager intention (`{orgId, day, lines:[{variety,targetKg}], createdBy, updatedBy}`).
- `backend/src/routes/plan.ts` — manager plan read/upsert + derived progress.
- `backend/src/routes/production.ts` — siever production-run create/correct; QM release/hold; held disposition. (All non-job, plan-driven.)
- `backend/src/services/production.ts` — production-run write (SubLot + grain draw), correction/collision logic, QC group flip, held disposition. The one service that holds the append-only invariant.
- Tests: `backend/src/test-production-run.ts`, `test-production-correction.ts`, `test-production-qc.ts`, `test-plan.ts`, `test-flour-pool-jobless.ts`, `test-packing-draws-jobless.ts`.

**Backend — modify:**
- `backend/src/models/SubLot.ts` — `jobId` → optional; add `variety`, `grainLotId`, `grainUsedKg`, `plannedForDay`, `reversedAt`, `reversedBy`, `correctionOf`.
- `backend/src/services/stock.ts` — `computeStock` dual-reads variety; excludes reversed SubLots.
- `backend/src/workflows/flour.ts` — new `packingOnlyWorkflow` (production tasks removed); `workflowFor` routes new in-house flour jobs to it.
- `backend/src/services/taskEngine.ts` — QC flip is no longer job-keyed for new flour (handled in production service); confirm `createTasksForJob` picks the trimmed workflow.
- `backend/src/index.ts` / route registration file — mount `plan.ts` and `production.ts`.

**Frontend — create:**
- `frontend/src/pages/PlanBoard.tsx` — manager: per-variety target list, editable, shows derived "done / to go".
- `frontend/src/pages/ProductionRun.tsx` — siever: per-grain-lot entry card.
- `frontend/src/pages/FlourQcQueue.tsx` — QM: release/hold today's day-variety lots.
- `frontend/src/pages/FlourHeld.tsx` — QM: held disposition (release-with-correction / discard).

**Frontend — modify:**
- routing/menu file(s) — add the four surfaces by role.
- siever/QM role routing — production surfaces replace the removed per-job task cards for flour.

This structure keeps the append-only invariant in ONE service (`services/production.ts`); routes stay thin.

---

## Phase 1 — Flour becomes standalone inventory (data model + pool rewire)

This phase alone must leave the app fully working (old job-stamped flour still pools & packs). No new surfaces yet — just the schema and the pool read that make standalone flour *possible*.

### Task 1: Evolve `SubLot` to support job-less, variety-keyed flour lots

**Files:**
- Modify: `backend/src/models/SubLot.ts:3-30`
- Test: `backend/src/test-flour-pool-jobless.ts` (created here, extended in Task 2)

**Interfaces:**
- Consumes: nothing (schema task).
- Produces: `SubLot` fields `variety?: string`, `grainLotId?: ObjectId`, `grainUsedKg?: number`, `plannedForDay?: string`, `reversedAt?: Date`, `reversedBy?: string`, `correctionOf?: ObjectId`; `jobId` becomes `required: false`. All later tasks rely on these names/types.

- [ ] **Step 1: Write the failing test**

```ts
// backend/src/test-flour-pool-jobless.ts
import mongoose from 'mongoose'
import { SubLot } from './models/SubLot'

async function testJoblessSubLotSaves() {
  // A production-side flour lot has NO jobId, but carries variety + grain provenance directly.
  const doc = await SubLot.create({
    orgId: 'test-org',
    variety: 'sharbati',
    grainLotId: new mongoose.Types.ObjectId(),
    grainUsedKg: 1120,
    kg: 980,
    chokerKg: 140,
    quality: 'normal',
    plannedForDay: '2026-08-09',
    createdBy: 'siever-uid',
  })
  if (doc.jobId) throw new Error('expected jobId to be absent')
  if (doc.variety !== 'sharbati') throw new Error('variety not persisted')
  if (doc.grainUsedKg !== 1120) throw new Error('grainUsedKg not persisted')
  if (doc.reversedAt) throw new Error('new lot should not be reversed')
  console.log('PASS: jobless SubLot saves with direct variety + provenance')
}
// (wire into the file's runner following the repo's test-*.ts convention)
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && npx ts-node src/test-flour-pool-jobless.ts`
Expected: FAIL — `jobId` required validation error (and unknown fields `variety`/`grainUsedKg` stripped).

- [ ] **Step 3: Edit the schema**

In `backend/src/models/SubLot.ts`, change `jobId` to `required: false` and add the new fields alongside the existing ones (keep `index`, `kg`, `drumCount`, `quality`, `chokerKg`, `notes`, `status`, `qcPassed`, `expiresAt`, `createdBy` unchanged):

```ts
    jobId: { type: mongoose.Schema.Types.ObjectId, ref: 'ProductionJob', required: false, index: true },
    // --- plan-driven flour (job-less) fields ---
    variety: { type: String, index: true },              // grainVariety; direct on the lot, no job join
    grainLotId: { type: mongoose.Schema.Types.ObjectId, ref: 'GrainLot' },
    grainUsedKg: { type: Number },                        // mass-balance: grain in
    plannedForDay: { type: String },                      // IST yyyy-mm-dd this was milled toward (advisory)
    // --- append-only correction fields ---
    reversedAt: { type: Date },
    reversedBy: { type: String },
    correctionOf: { type: mongoose.Schema.Types.ObjectId, ref: 'SubLot' },
```

Add a compound index for the pool read: `subLotSchema.index({ orgId, variety, plannedForDay })`.

- [ ] **Step 4: Run test to verify it passes**

Run: `cd backend && npx ts-node src/test-flour-pool-jobless.ts`
Expected: PASS.

- [ ] **Step 5: `tsc` + commit**

```bash
cd backend && npx tsc --noEmit
git add backend/src/models/SubLot.ts backend/src/test-flour-pool-jobless.ts
git commit -m "feat(flour): SubLot supports job-less variety-keyed lots + correction fields"
```

---

### Task 2: `computeStock` dual-reads variety and excludes reversed lots

**Files:**
- Modify: `backend/src/services/stock.ts:80-178` (`computeStock`, the SubLot→job join at ~:112-124)
- Test: `backend/src/test-flour-pool-jobless.ts` (extend)

**Interfaces:**
- Consumes: `SubLot.variety`, `SubLot.reversedAt` (Task 1).
- Produces: `computeStock(orgId)` unchanged signature; a job-less SubLot with `variety:'X'` now contributes to `stock['X'].onHand`/`qcPassedOnHand` exactly as a job-stamped one does; reversed SubLots contribute nothing.

- [ ] **Step 1: Write the failing test** (append to `test-flour-pool-jobless.ts`)

```ts
import { computeStock } from './services/stock'

async function testJoblessFlourPools() {
  const orgId = 'test-pool-org'
  await SubLot.deleteMany({ orgId })
  // job-less, QC-passed, not expired → must appear as drawable Sharbati
  await SubLot.create({ orgId, variety: 'sharbati', kg: 980, quality: 'normal',
    qcPassed: true, expiresAt: new Date(Date.now() + 30*864e5), createdBy: 'u' })
  // a reversed lot must NOT count
  await SubLot.create({ orgId, variety: 'sharbati', kg: 500, quality: 'normal',
    qcPassed: true, expiresAt: new Date(Date.now() + 30*864e5),
    reversedAt: new Date(), reversedBy: 'u', createdBy: 'u' })
  const stock = await computeStock(orgId)
  if ((stock['sharbati']?.qcPassedOnHand ?? 0) !== 980)
    throw new Error(`expected 980 drawable, got ${stock['sharbati']?.qcPassedOnHand}`)
  console.log('PASS: job-less flour pools by direct variety; reversed excluded')
}
```

- [ ] **Step 2: Run to verify it fails**

Run: `cd backend && npx ts-node src/test-flour-pool-jobless.ts`
Expected: FAIL — job-less lot ignored (variety comes only from a job join today), so `qcPassedOnHand` is 0 (and/or reversed lot counted).

- [ ] **Step 3: Edit `computeStock`**

In the SubLot iteration (~`stock.ts:112-124`): (a) filter out reversed lots at the query or in-loop; (b) resolve variety as `subLot.variety ?? job?.grainVariety`. Sketch:

```ts
  // exclude reversed (corrected) lots from all pool math
  const subLots = await SubLot.find({ orgId, reversedAt: { $exists: false } }).lean()
  for (const sl of subLots) {
    // NEW: prefer the lot's own variety; fall back to the producing job (legacy job-stamped lots)
    const variety = sl.variety ?? jobsById.get(String(sl.jobId))?.grainVariety
    if (!variety) continue
    // ...existing produced / producedQcPassed / producedExpired accounting keyed by `variety`...
  }
```

Keep every other line (the `subLotKg` read, `qcPassed !== false && !expired` gate, expired bucket) identical. Only variety-resolution and the reversed exclusion change.

- [ ] **Step 4: Run to verify it passes**

Run: `cd backend && npx ts-node src/test-flour-pool-jobless.ts`
Expected: PASS (both cases).

- [ ] **Step 5: Regression + commit**

```bash
cd backend && npx ts-node src/test-checkout-availability.ts && npx ts-node src/test-w2-qc-gate.ts && npx ts-node src/test-lot-expiry-consumption.ts && npx tsc --noEmit
git add backend/src/services/stock.ts backend/src/test-flour-pool-jobless.ts
git commit -m "feat(flour): computeStock dual-reads lot variety, excludes reversed lots"
```

---

## Phase 2 — The daily plan (manager intention)

A plain, editable list. No proposals, no warnings (fast-follow). Progress is derived, never stored.

### Task 3: `ProductionPlan` model

**Files:**
- Create: `backend/src/models/ProductionPlan.ts`
- Test: `backend/src/test-plan.ts`

**Interfaces:**
- Produces: `ProductionPlan` doc `{ orgId, day: string, lines: [{ variety: string, targetKg: number }], createdBy, updatedBy }`, unique on `{orgId, day}`. Later tasks upsert by `{orgId, day}` and read `lines`.

- [ ] **Step 1: Write the failing test**

```ts
// backend/src/test-plan.ts
import { ProductionPlan } from './models/ProductionPlan'

async function testPlanUpsertUniquePerDay() {
  const orgId = 'test-plan-org', day = '2026-08-09'
  await ProductionPlan.deleteMany({ orgId })
  await ProductionPlan.create({ orgId, day, lines: [{ variety: 'sharbati', targetKg: 3000 }], createdBy: 'm', updatedBy: 'm' })
  // second create for same day must violate the unique index
  let threw = false
  try { await ProductionPlan.create({ orgId, day, lines: [], createdBy: 'm', updatedBy: 'm' }) }
  catch { threw = true }
  if (!threw) throw new Error('expected unique {orgId,day} violation')
  console.log('PASS: one plan per org per day')
}
```

- [ ] **Step 2: Run to verify it fails**

Run: `cd backend && npx ts-node src/test-plan.ts`
Expected: FAIL — module `./models/ProductionPlan` not found.

- [ ] **Step 3: Create the model**

```ts
// backend/src/models/ProductionPlan.ts
import mongoose from 'mongoose'

const lineSchema = new mongoose.Schema({
  variety: { type: String, required: true },
  targetKg: { type: Number, required: true, min: 0 },
}, { _id: false })

const productionPlanSchema = new mongoose.Schema({
  orgId: { type: String, required: true, index: true },
  day: { type: String, required: true },           // IST yyyy-mm-dd
  lines: { type: [lineSchema], default: [] },
  createdBy: { type: String, required: true },
  updatedBy: { type: String, required: true },
}, { timestamps: true })

productionPlanSchema.index({ orgId, day }, { unique: true })

export const ProductionPlan = mongoose.model('ProductionPlan', productionPlanSchema)
```

- [ ] **Step 4: Run to verify it passes**

Run: `cd backend && npx ts-node src/test-plan.ts`
Expected: PASS.

- [ ] **Step 5: `tsc` + commit**

```bash
cd backend && npx tsc --noEmit
git add backend/src/models/ProductionPlan.ts backend/src/test-plan.ts
git commit -m "feat(plan): ProductionPlan model (one mutable plan per org per day)"
```

---

### Task 4: Plan routes — read (with derived progress) + upsert

**Files:**
- Create: `backend/src/routes/plan.ts`
- Modify: route registration file (where other routers mount, e.g. `backend/src/index.ts` or the app setup) — mount at `/plan`
- Test: `backend/src/test-plan.ts` (extend)

**Interfaces:**
- Consumes: `ProductionPlan` (Task 3); `computeStock` (Task 2) for derived progress; IST day-key helper; milled-variety list from `ProductConfig` (`productType:'milled'`).
- Produces: `GET /plan?day=YYYY-MM-DD` → `{ day, lines:[{variety,targetKg}], progress:{[variety]:{ producedKg, toGoKg }}, varieties:[{key,name}] }`; `PUT /plan` body `{ day, lines:[{variety,targetKg}] }` → upserts, returns same shape. Progress `producedKg` = Σ non-reversed SubLot.kg for `{orgId, variety, plannedForDay:day}`; `toGoKg = max(0, targetKg − producedKg)`.

- [ ] **Step 1: Write the failing test** (append to `test-plan.ts`; follow the repo's supertest + firebase-auth-mock harness used by `test-coverage-*.ts`)

```ts
// as plant_manager: PUT then GET returns lines + derived progress
async function testPlanPutThenGet(app) {
  const day = '2026-08-09'
  await request(app).put('/plan').set(managerAuth)
    .send({ day, lines: [{ variety: 'sharbati', targetKg: 3000 }] }).expect(200)
  // record 980 kg made toward it (job-less SubLot)
  await SubLot.create({ orgId, variety: 'sharbati', kg: 980, quality: 'normal',
    plannedForDay: day, qcPassed: true, expiresAt: new Date(Date.now()+30*864e5), createdBy: 'u' })
  const res = await request(app).get(`/plan?day=${day}`).set(managerAuth).expect(200)
  if (res.body.progress.sharbati.producedKg !== 980) throw new Error('producedKg wrong')
  if (res.body.progress.sharbati.toGoKg !== 2020) throw new Error('toGoKg wrong')
  console.log('PASS: plan upsert + derived progress')
}
```

- [ ] **Step 2: Run to verify it fails**

Run: `cd backend && npx ts-node src/test-plan.ts`
Expected: FAIL — `/plan` returns 404 (router not mounted).

- [ ] **Step 3: Implement the router**

```ts
// backend/src/routes/plan.ts
import { Router } from 'express'
import { ProductionPlan } from '../models/ProductionPlan'
import { SubLot } from '../models/SubLot'
import { ProductConfig } from '../models/ProductConfig'
import { requireRole } from '../middleware/... '   // reuse existing role middleware
import { istDayKey } from '../services/coverageDigest'  // or wherever the IST helper lives

const router = Router()
const PLANNER_ROLES = ['plant_manager', 'ops_manager', 'supervisor']

async function progressFor(orgId: string, day: string) {
  const lots = await SubLot.find({ orgId, plannedForDay: day, reversedAt: { $exists: false } }).lean()
  const byVariety: Record<string, number> = {}
  for (const l of lots) if (l.variety) byVariety[l.variety] = (byVariety[l.variety] ?? 0) + (l.kg ?? 0)
  return byVariety
}

router.get('/plan', requireRole(PLANNER_ROLES), async (req, res) => {
  const orgId = res.locals.orgId
  const day = String(req.query.day || istDayKey(new Date()))
  const plan = await ProductionPlan.findOne({ orgId, day }).lean()
  const produced = await progressFor(orgId, day)
  const configs = await ProductConfig.find({ orgId, productType: 'milled' }).lean()
  const lines = plan?.lines ?? []
  const progress: Record<string, { producedKg: number; toGoKg: number }> = {}
  for (const line of lines) {
    const p = produced[line.variety] ?? 0
    progress[line.variety] = { producedKg: p, toGoKg: Math.max(0, line.targetKg - p) }
  }
  res.json({ day, lines, progress, varieties: configs.map(c => ({ key: c.productKey, name: c.name })) })
})

router.put('/plan', requireRole(PLANNER_ROLES), async (req, res) => {
  const orgId = res.locals.orgId, uid = res.locals.uid
  const day = String(req.body.day)
  const rawLines = Array.isArray(req.body.lines) ? req.body.lines : []
  // explicit allowlist — no spreads
  const lines = rawLines.map((l: any) => ({ variety: String(l.variety), targetKg: Number(l.targetKg) }))
    .filter(l => l.variety && Number.isFinite(l.targetKg) && l.targetKg >= 0)
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return res.status(400).json({ error: 'bad_day' })
  await ProductionPlan.findOneAndUpdate(
    { orgId, day },
    { $set: { lines, updatedBy: uid }, $setOnInsert: { orgId, day, createdBy: uid } },
    { upsert: true, new: true },
  )
  const produced = await progressFor(orgId, day)
  const progress: Record<string, { producedKg: number; toGoKg: number }> = {}
  for (const line of lines) {
    const p = produced[line.variety] ?? 0
    progress[line.variety] = { producedKg: p, toGoKg: Math.max(0, line.targetKg - p) }
  }
  res.json({ day, lines, progress })
})

export default router
```

Mount it where the other routers register: `app.use('/plan', planRouter)`.

- [ ] **Step 4: Run to verify it passes**

Run: `cd backend && npx ts-node src/test-plan.ts`
Expected: PASS.

- [ ] **Step 5: `tsc` + commit**

```bash
cd backend && npx tsc --noEmit
git add backend/src/routes/plan.ts backend/src/test-plan.ts backend/src/index.ts
git commit -m "feat(plan): GET/PUT /plan with derived per-variety progress"
```

---

### Task 5: Manager plan board UI

**Files:**
- Create: `frontend/src/pages/PlanBoard.tsx`
- Modify: routing/menu file(s) — add "Mill Plan" for planner roles
- Test: manual via `verifier-ui` skill (Playwright, plant_manager login)

**Interfaces:**
- Consumes: `GET /plan`, `PUT /plan` (Task 4).
- Produces: a manager surface at `/plan` (or menu route) — editable per-variety `targetKg` rows, each showing `producedKg` done and `toGoKg`. No warnings/nudges.

- [ ] **Step 1: Build the board component**

Fetch `GET /plan?day=<today>` on mount. Render one row per plan line: variety name, an editable `targetKg` number input, and read-only "N kg done · M kg to go" from `progress`. An "Add variety" control appends a row (variety from the `varieties` dropdown, target 0). A "Save plan" button PUTs the full `lines` array. Keep rows stable (no reordering) — match [[mflow_floor_ui_stability]]. Tailwind v4 styling consistent with existing pages.

- [ ] **Step 2: Wire routing + menu**

Add the route and a menu entry gated to planner roles (follow the existing menu IA / role-routing pattern). Confirm non-planner roles don't see it.

- [ ] **Step 3: Build + verify**

Run: `cd frontend && npm run build`
Expected: build passes (`tsc -b && vite build`).

- [ ] **Step 4: Manual verify with verifier-ui**

Invoke the `verifier-ui` skill: log in as `tahsin@millstory.in` (plant_manager), set a Sharbati target, save, reload, confirm it persists and progress reads 0 done / target to-go.

- [ ] **Step 5: Commit**

```bash
cd frontend && npm run build
git add frontend/src/pages/PlanBoard.tsx frontend/src/<routing/menu files>
git commit -m "feat(plan): manager Mill Plan board (editable targets + derived progress)"
```

---

## Phase 3 — Production recording (siever surface + the append-only core)

The siever records what was actually made, **per grain lot**. Each entry is a fact: one grain lot → flour out + choker, creating a job-less SubLot and deducting grain. Corrections use reversal, and a correction that collides with a downstream flour draw is refused.

### Task 6: Production-run service + route — create a job-less flour lot and deduct grain

**Files:**
- Create: `backend/src/services/production.ts`
- Create: `backend/src/routes/production.ts` (mount at `/production`)
- Test: `backend/src/test-production-run.ts`

**Interfaces:**
- Consumes: `SubLot` (Task 1); `GrainLot` + `RawMaterialLedger` + `RawMaterial` (existing); `ProductConfig` for `shelfLifeDays`/`kgPerDrum`; the existing grain-draw/expiry helpers in `backend/src/services/rawConsumption.ts` (`drawAdditiveFefo` for FEFO suggestion, `notExpiredMatch`) — reuse, don't reimplement.
- Produces: `recordProductionRun(orgId, uid, input)` where `input = { variety, grainLotId, grainUsedKg, flourKg, drumCount?, chokerKg, quality?, plannedForDay, grainCondition? }` → creates one `SubLot` `{ orgId, variety, grainLotId, grainUsedKg, kg: flourKg, chokerKg, quality, plannedForDay, qcPassed: false, status: 'pending', expiresAt, createdBy }` and writes a `RawMaterialLedger` consumption row `{ rawMaterialId: grainLot.rawMaterialId, lotId: grainLot.lotId, delta: -grainUsedKg, reason: 'consumption', createdBy }`; flips the GrainLot to `exhausted` if depleted; returns the created SubLot. `expiresAt = now + ProductConfig(variety).shelfLifeDays`. Route `POST /production/runs` (role: `siever`) calls it; `GET /production/grain-lots?variety=` returns open, non-expired GrainLots for that variety FEFO-ordered (suggested first).

- [ ] **Step 1: Write the failing test**

```ts
// backend/src/test-production-run.ts — supertest harness as in test-coverage-*.ts
async function testRecordRunCreatesLotAndDeductsGrain(app) {
  const orgId = 'test-prod-org'
  const grainLot = await seedOpenGrainLot(orgId, 'sharbati', 2000)  // helper: GrainLot + receipt ledger
  await request(app).post('/production/runs').set(sieverAuth).send({
    variety: 'sharbati', grainLotId: String(grainLot._id),
    grainUsedKg: 1120, flourKg: 980, chokerKg: 140, quality: 'normal', plannedForDay: '2026-08-09',
  }).expect(200)
  const lots = await SubLot.find({ orgId, variety: 'sharbati' }).lean()
  if (lots.length !== 1 || lots[0].kg !== 980) throw new Error('flour lot not created')
  if (lots[0].jobId) throw new Error('production lot must be job-less')
  if (lots[0].qcPassed !== false) throw new Error('new lot must await QC')
  const remaining = await grainRemainingKg(orgId, grainLot.lotId)  // Σ ledger delta
  if (remaining !== 880) throw new Error(`grain not deducted: ${remaining}`)
  console.log('PASS: run creates job-less flour lot + deducts grain')
}

async function testRunRejectsOverdrawOfGrain(app) {
  const grainLot = await seedOpenGrainLot('test-prod-org2', 'ragi', 100)
  await request(app).post('/production/runs').set(sieverAuth).send({
    variety: 'ragi', grainLotId: String(grainLot._id), grainUsedKg: 500, flourKg: 440, chokerKg: 60,
  }).expect(409)  // grain_insufficient
  console.log('PASS: run refuses to overdraw a grain lot')
}
```

- [ ] **Step 2: Run to verify it fails**

Run: `cd backend && npx ts-node src/test-production-run.ts`
Expected: FAIL — `/production/runs` 404.

- [ ] **Step 3: Implement the service + route**

`services/production.ts` — `recordProductionRun`: validate the grain lot belongs to the org, is `open`/not-expired, and `grainUsedKg <= grainRemaining` (else throw `grain_insufficient` → 409); resolve variety's `shelfLifeDays` from `ProductConfig`; create the SubLot (explicit allowlist) and the negative `RawMaterialLedger` row in that order; mark GrainLot `exhausted` when remaining hits 0. `routes/production.ts` — thin: role-gate `siever`, pull `orgId`/`uid` from `res.locals`, map an explicit allowlist from `req.body`, call the service, translate thrown codes to `409`/`400` with opaque codes. `GET /production/grain-lots?variety=` uses the same FEFO ordering as `drawAdditiveFefo` (sort `{receivedAt:1, createdAt:1}`, `status:'open'`, `notExpiredMatch(now)`), filtered to the variety's `rawMaterialId`.

- [ ] **Step 4: Run to verify it passes**

Run: `cd backend && npx ts-node src/test-production-run.ts`
Expected: PASS (both cases).

- [ ] **Step 5: `tsc` + commit**

```bash
cd backend && npx tsc --noEmit
git add backend/src/services/production.ts backend/src/routes/production.ts backend/src/test-production-run.ts backend/src/index.ts
git commit -m "feat(production): siever run records job-less flour lot + FEFO grain draw"
```

---

### Task 7: Siever production card UI (per grain lot)

**Files:**
- Create: `frontend/src/pages/ProductionRun.tsx`
- Modify: siever role routing/menu
- Test: manual via `verifier-ui` (siever login)

**Interfaces:**
- Consumes: `GET /production/grain-lots?variety=`, `POST /production/runs` (Task 6); `GET /plan` (today's targets, for context).
- Produces: siever surface — pick variety (from today's plan), grain lot (FEFO-defaulted to first suggested), enter grain used (kg), sieved flour out (kg or drums), choker (kg); optional `grainCondition` toggle (see flagged sub-decision). "Save this lot" posts a run; "New grain lot" resets the grain-lot picker for the next lot of the same variety.

- [ ] **Step 1: Build the card** — one entry per grain lot; show a live mass-balance hint (grain in = flour + choker) as read-only reassurance, not a hard block. Keep it dead simple per the spec. Rows/inputs stable.

- [ ] **Step 2: Wire siever routing + menu** — the production card replaces the old per-job `siever_sieve_run` task card for new flour (old in-flight task cards remain for legacy jobs — do not remove their handlers).

- [ ] **Step 3: Build + verify** — `cd frontend && npm run build` → passes.

- [ ] **Step 4: Manual verify** — `verifier-ui` as `siever@millstory.in`: record a Sharbati lot (1120 grain → 980 flour, 140 choker); confirm it appears in stock as `pend` and the plan board's "done" ticks up.

- [ ] **Step 5: Commit**

```bash
cd frontend && npm run build
git add frontend/src/pages/ProductionRun.tsx frontend/src/<siever routing>
git commit -m "feat(production): siever per-grain-lot production card"
```

---

### Task 8: Correction path — reversal + corrected entry, with downstream-collision refusal

**Files:**
- Modify: `backend/src/services/production.ts` (add `correctProductionRun`)
- Modify: `backend/src/routes/production.ts` (add `POST /production/runs/:id/correct`)
- Test: `backend/src/test-production-correction.ts`

**Interfaces:**
- Consumes: `SubLot` (`reversedAt`/`correctionOf` from Task 1); `subLotRemainingKg` from `backend/src/services/intermediateConsumption.ts:15-19` (drawn = produced − remaining); `RawMaterialLedger`.
- Produces: `correctProductionRun(orgId, uid, subLotId, corrected)` where `corrected = { grainUsedKg, flourKg, chokerKg }`. Rule (spec §5.5): compute `drawnKg = produced − subLotRemainingKg(lot)`; **if `corrected.flourKg < drawnKg` → throw `correction_collision` (409)** with `{ drawnKg, requested: corrected.flourKg }`. Otherwise: stamp original `reversedAt/reversedBy`, reverse its grain draw (positive `RawMaterialLedger` delta `+original.grainUsedKg`, reason `receipt_reversal`), then create a corrected SubLot `{ ...corrected fields, correctionOf: original._id, plannedForDay/variety/grainLotId copied, qcPassed: original.qcPassed, status: original.status }` and its fresh negative grain draw. Returns the corrected SubLot.

- [ ] **Step 1: Write the failing test**

```ts
// backend/src/test-production-correction.ts
async function testCorrectionSucceedsWhenNoDraw(app) {
  const lot = await seedProductionLot(orgId, 'sharbati', { flourKg: 800, grainUsedKg: 915 })
  await request(app).post(`/production/runs/${lot._id}/correct`).set(sieverAuth)
    .send({ flourKg: 80, grainUsedKg: 92, chokerKg: 12 }).expect(200)
  const orig = await SubLot.findById(lot._id).lean()
  if (!orig.reversedAt) throw new Error('original not marked reversed')
  const corrected = await SubLot.findOne({ orgId, correctionOf: lot._id }).lean()
  if (corrected.kg !== 80) throw new Error('corrected value wrong')
  console.log('PASS: correction reverses original + posts corrected entry')
}

async function testCorrectionCollisionRefused(app) {
  const lot = await seedProductionLot(orgId, 'sharbati', { flourKg: 800, grainUsedKg: 915 })
  await drawFromLot(orgId, lot._id, 500)   // packing already drew 500 kg
  const res = await request(app).post(`/production/runs/${lot._id}/correct`).set(sieverAuth)
    .send({ flourKg: 80, grainUsedKg: 92, chokerKg: 12 }).expect(409)
  if (res.body.error !== 'correction_collision') throw new Error('expected collision code')
  const orig = await SubLot.findById(lot._id).lean()
  if (orig.reversedAt) throw new Error('collision must NOT reverse the original')
  console.log('PASS: correction below drawn amount is refused, nothing mutated')
}
```

- [ ] **Step 2: Run to verify it fails**

Run: `cd backend && npx ts-node src/test-production-correction.ts`
Expected: FAIL — endpoint 404.

- [ ] **Step 3: Implement `correctProductionRun`** exactly as the interface describes. Do the collision check FIRST and return before any mutation (so a refused correction leaves the world untouched). Guard idempotency: refuse correcting an already-`reversedAt` lot (`already_corrected`, 409).

- [ ] **Step 4: Run to verify it passes**

Run: `cd backend && npx ts-node src/test-production-correction.ts`
Expected: PASS (both cases).

- [ ] **Step 5: `tsc` + commit**

```bash
cd backend && npx tsc --noEmit
git add backend/src/services/production.ts backend/src/routes/production.ts backend/src/test-production-correction.ts
git commit -m "feat(production): run correction via reversal; refuse collisions with drawn flour"
```

---

## Phase 4 — QC release & held disposition (QM surface)

A day-variety's flour passes or holds together (spec §11: no mid-day cuts in v1). QC operates on the group, not one lot.

### Task 9: QC release/hold a day-variety group

**Files:**
- Modify: `backend/src/services/production.ts` (add `releaseFlourGroup`, `holdFlourGroup`)
- Modify: `backend/src/routes/production.ts` (add `GET /production/qc-queue`, `POST /production/qc/release`, `POST /production/qc/hold`)
- Test: `backend/src/test-production-qc.ts`

**Interfaces:**
- Consumes: `SubLot` (Task 1). Note the OLD job-keyed flip (`taskEngine.ts:630-632` `SubLot.updateMany({orgId,jobId},{qcPassed:true})`) stays for legacy jobs; the NEW flip is group-keyed.
- Produces: `releaseFlourGroup(orgId, uid, {variety, day, moisturePct})` → `SubLot.updateMany({orgId, variety, plannedForDay: day, status:'pending', reversedAt:{$exists:false}}, {$set:{qcPassed:true, status:'released'}})`. `holdFlourGroup(orgId, uid, {variety, day, reason})` → same filter, `{$set:{status:'held', qcPassed:false, holdReason:reason}}`. `GET /production/qc-queue?day=` → groups `{variety, day, lotCount, totalKg}` where any SubLot is `status:'pending'`. All role: `quality_manager`. Held lots are excluded from the pool because `qcPassed:false` (already true in `computeStock`); confirm no reliance on `status`.

- [ ] **Step 1: Write the failing test**

```ts
// backend/src/test-production-qc.ts
async function testReleaseMakesGroupDrawable(app) {
  const day = '2026-08-09'
  await seedProductionLot(orgId, 'sharbati', { flourKg: 500, plannedForDay: day })  // qcPassed:false
  await seedProductionLot(orgId, 'sharbati', { flourKg: 480, plannedForDay: day })
  let stock = await computeStock(orgId)
  if ((stock['sharbati']?.qcPassedOnHand ?? 0) !== 0) throw new Error('pending flour must not be drawable')
  await request(app).post('/production/qc/release').set(qmAuth)
    .send({ variety: 'sharbati', day, moisturePct: 11.2 }).expect(200)
  stock = await computeStock(orgId)
  if (stock['sharbati'].qcPassedOnHand !== 980) throw new Error('released group must be drawable')
  console.log('PASS: release flips the whole day-variety group drawable')
}

async function testHoldKeepsGroupUndrawable(app) {
  const day = '2026-08-10'
  await seedProductionLot(orgId, 'ragi', { flourKg: 300, plannedForDay: day })
  await request(app).post('/production/qc/hold').set(qmAuth)
    .send({ variety: 'ragi', day, reason: 'moisture high' }).expect(200)
  const stock = await computeStock(orgId)
  if ((stock['ragi']?.qcPassedOnHand ?? 0) !== 0) throw new Error('held flour must not be drawable')
  console.log('PASS: hold keeps the group out of the pool')
}
```

- [ ] **Step 2: Run to verify it fails**

Run: `cd backend && npx ts-node src/test-production-qc.ts`
Expected: FAIL — endpoints 404.

- [ ] **Step 3: Implement** the two service fns + three routes (atomic `updateMany` with the exact filters above; explicit allowlist on body; opaque codes).

- [ ] **Step 4: Run to verify it passes**

Run: `cd backend && npx ts-node src/test-production-qc.ts`
Expected: PASS (both cases).

- [ ] **Step 5: `tsc` + commit**

```bash
cd backend && npx tsc --noEmit
git add backend/src/services/production.ts backend/src/routes/production.ts backend/src/test-production-qc.ts
git commit -m "feat(production): QM release/hold a day-variety flour group"
```

---

### Task 10: Held disposition — release-with-correction / discard-as-waste

**Files:**
- Modify: `backend/src/services/production.ts` (add `releaseHeldWithCorrection`, `discardHeldAsWaste`)
- Modify: `backend/src/routes/production.ts` (add `GET /production/held`, `POST /production/held/release`, `POST /production/held/discard`)
- Test: `backend/src/test-production-qc.ts` (extend)

**Interfaces:**
- Consumes: held `SubLot`s (`status:'held'`, Task 9).
- Produces: `releaseHeldWithCorrection(orgId, uid, {variety, day, note})` → held group `{$set:{status:'released', qcPassed:true, holdReason: existing + note}}` (trace preserved). `discardHeldAsWaste(orgId, uid, {variety, day, note})` → `{$set:{status:'held', qcPassed:false, reversedAt:new Date(), reversedBy:uid, holdReason: existing + ' [discarded: '+note+']'}}` — reversed ⇒ removed from pool AND from produced/to-mill counts; grain is NOT auto-returned (it was truly consumed → waste). `GET /production/held` lists held groups. Role: `quality_manager`.

- [ ] **Step 1: Write the failing test**

```ts
async function testDiscardRemovesFromEverything(app) {
  const day = '2026-08-11'
  const lot = await seedProductionLot(orgId, 'ragi', { flourKg: 300, plannedForDay: day })
  await request(app).post('/production/qc/hold').set(qmAuth).send({ variety:'ragi', day, reason:'x' }).expect(200)
  await request(app).post('/production/held/discard').set(qmAuth)
    .send({ variety: 'ragi', day, note: 'contaminated' }).expect(200)
  const stock = await computeStock(orgId)
  if ((stock['ragi']?.onHand ?? 0) !== 0) throw new Error('discarded flour must leave on-hand')
  const l = await SubLot.findById(lot._id).lean()
  if (!l.reversedAt) throw new Error('discard must reverse the lot')
  console.log('PASS: discard removes held flour from the pool entirely')
}
```

- [ ] **Step 2–4:** Run (FAIL 404) → implement → run (PASS). `cd backend && npx ts-node src/test-production-qc.ts`.

- [ ] **Step 5: `tsc` + commit**

```bash
cd backend && npx tsc --noEmit
git add backend/src/services/production.ts backend/src/routes/production.ts backend/src/test-production-qc.ts
git commit -m "feat(production): held disposition — release-with-correction / discard-as-waste"
```

---

### Task 11: QM UI — QC queue + Held disposition

**Files:**
- Create: `frontend/src/pages/FlourQcQueue.tsx`, `frontend/src/pages/FlourHeld.tsx`
- Modify: QM role routing/menu (`Quality › ...`)
- Test: manual via `verifier-ui` (quality_manager login)

**Interfaces:**
- Consumes: `GET /production/qc-queue`, `POST /production/qc/release|hold` (Task 9); `GET /production/held`, `POST /production/held/release|discard` (Task 10).

- [ ] **Step 1:** Build `FlourQcQueue` — today's pending day-variety groups; enter moisture % → "Pass & release" or "Hold". Build `FlourHeld` — held groups with a notes field → "Release with correction" or "Discard as waste". Mirror the existing grain-inspection quarantine→release/escalation UI pattern for familiarity.
- [ ] **Step 2:** Wire under `Quality ›` for `quality_manager`.
- [ ] **Step 3:** `cd frontend && npm run build` → passes.
- [ ] **Step 4:** `verifier-ui` as `vedika@millstory.in`: release a pending Sharbati group (confirm it becomes drawable), hold a Ragi group then discard it (confirm it leaves stock).
- [ ] **Step 5: Commit**

```bash
cd frontend && npm run build
git add frontend/src/pages/FlourQcQueue.tsx frontend/src/pages/FlourHeld.tsx frontend/src/<QM routing>
git commit -m "feat(production): QM flour QC queue + held disposition surfaces"
```

---

## Phase 5 — Detach production from the PO job graph + cutover

New flour jobs skip milling/sieving entirely (flour comes from the pool). In-flight jobs keep their old graph (gentle drain). This phase is last so the plan/production/QC surfaces exist before any job stops spawning mill tasks.

### Task 12: Trimmed packing-only workflow for new in-house flour jobs

**Files:**
- Modify: `backend/src/workflows/flour.ts:15-90` (add `packingOnlyWorkflow`), `flour.ts:153-157` (`workflowFor`)
- Modify: `backend/src/services/taskEngine.ts:56-153` (`createTasksForJob` — confirm it consumes the new template; no dep-wiring change needed)
- Test: `backend/src/test-packing-only-graph.ts`

**Interfaces:**
- Consumes: `workflowFor(mode)`.
- Produces: a `packingOnlyWorkflow` = the current in-house flour tasks MINUS `qm_grain_inspection`, `miller_milling`, `qm_trial_psd_check`, `siever_sieve_run`, `qm_flour_moisture_test` — i.e. `qm_release_batch_code` (root) → `packer_print_sample_pouches` → `packer_code_all_pouches` → `packer_apply_labels` (conditional, dropped for printed pouches) → `packer_box_and_carton` → `qm_qc_gate_2`. `workflowFor('in_house')` returns it for flour going forward. `millingOnlyWorkflow` (make-to-stock) is superseded by the plan and should be removed from new-job selection (production is now plan-driven, not a job).

- [ ] **Step 1: Write the failing test**

```ts
// backend/src/test-packing-only-graph.ts
import { createTasksForJob } from './services/taskEngine'
import { Task } from './models/Task'

async function testNewFlourJobHasNoProductionTasks() {
  const job = await seedFlourJob(orgId, { productionMode: 'in_house' })
  await createTasksForJob(String(job._id), orgId, 'flour')
  const types = (await Task.find({ orgId, jobId: job._id }).lean()).map(t => t.taskType)
  for (const gone of ['qm_grain_inspection','miller_milling','qm_trial_psd_check','siever_sieve_run','qm_flour_moisture_test'])
    if (types.includes(gone)) throw new Error(`new flour job must not spawn ${gone}`)
  if (!types.includes('packer_box_and_carton')) throw new Error('packing task missing')
  if (!types.includes('qm_release_batch_code')) throw new Error('batch-code task missing')
  console.log('PASS: new in-house flour job is packing-only')
}
```

- [ ] **Step 2: Run to verify it fails**

Run: `cd backend && npx ts-node src/test-packing-only-graph.ts`
Expected: FAIL — new job still spawns `miller_milling` etc.

- [ ] **Step 3: Implement** `packingOnlyWorkflow` in `flour.ts` (root = `qm_release_batch_code`, `dependsOn:[]`); point `workflowFor('in_house')` at it for flour. Leave `repackWorkflow`/`outsourcedWorkflow`/`blendWorkflow` untouched. Do NOT delete the removed task templates' handlers — in-flight jobs created before cutover still reference them.

- [ ] **Step 4: Run to verify it passes**

Run: `cd backend && npx ts-node src/test-packing-only-graph.ts`
Expected: PASS.

- [ ] **Step 5: Regression + commit**

```bash
cd backend && npx ts-node src/test-w2-qc-gate.ts && npx ts-node src/test-task-blocked.ts && npx tsc --noEmit
git add backend/src/workflows/flour.ts backend/src/services/taskEngine.ts backend/src/test-packing-only-graph.ts
git commit -m "feat(flour): new in-house flour jobs are packing-only; production is plan-driven"
```

---

### Task 13: Verify packing draws job-less flour (regression, no code change expected)

**Files:**
- Test: `backend/src/test-packing-draws-jobless.ts`

**Interfaces:**
- Consumes: `evaluateTask` (`availability.ts:118-199`) unchanged; the pool from Task 2.
- Produces: proof that a packing-only job becomes packable purely from plan-produced, QC-released, job-less flour — closing spec thread #1 with zero gate changes.

- [ ] **Step 1: Write the test**

```ts
// backend/src/test-packing-draws-jobless.ts
import { evaluateTask } from './services/availability'

async function testPackingDrawsJoblessFlour() {
  const orgId = 'test-draw-org'
  // 980 kg released, job-less Sharbati flour in the pool
  await seedReleasedProductionLot(orgId, 'sharbati', { flourKg: 980, plannedForDay: '2026-08-09' })
  const job = await seedFlourJob(orgId, { grainVariety: 'sharbati', packSizeGrams: 1000, targetUnits: 500 })
  const gateStep = jobFillStep(job)  // packer_box_and_carton when no fill task
  const res = await evaluateTask(orgId, job, gateStep)
  if (res.maxUnits <= 0) throw new Error('packing should be able to draw plan-produced flour')
  console.log('PASS: packing draws job-less, plan-produced flour with no gate change')
}
```

- [ ] **Step 2: Run — expect PASS immediately** (Task 2 already made the pool variety-based). If it FAILS, the pool rewire is incomplete — fix Task 2, do not touch `availability.ts`.

Run: `cd backend && npx ts-node src/test-packing-draws-jobless.ts`

- [ ] **Step 3: Commit**

```bash
git add backend/src/test-packing-draws-jobless.ts
git commit -m "test(flour): packing draws job-less plan-produced flour (gate unchanged)"
```

---

### Task 14: Cutover checklist + full-suite gate + end-to-end verification

**Files:**
- Create: `docs/superpowers/CUTOVER-plan-driven-milling.md` (runbook)
- Test: full backend suite + `verifier-ui` end-to-end

**Interfaces:** none (integration task).

- [ ] **Step 1: Full backend suite** — run the repo's whole `test-*.ts` set (per [[mflow_testing_strategy]] / CI script). Expected: all green, including the pre-existing flour/coverage/availability tests. Fix any regression before proceeding.

- [ ] **Step 2: End-to-end via verifier-ui** — one full loop on localhost against `mflow_dev`:
  1. plant_manager sets a Sharbati plan target.
  2. siever records two grain-lot runs → flour appears as `pend`.
  3. QM releases the day-variety group → flour becomes `pass`/drawable.
  4. Create a new flour PO/job → confirm it is packing-only (no mill/sieve cards) and packing is unblocked from the pool.
  5. Packer completes the pack → flour on-hand drops by the drawn amount; pouch→lot genealogy recorded.

- [ ] **Step 3: Write the cutover runbook** documenting the gentle-drain facts for the deploy operator: (a) deploy ships the trimmed workflow — only NEW jobs are affected; (b) in-flight jobs keep mill/sieve cards and finish normally; (c) `computeStock` dual-reads, so existing job-stamped flour stays drawable and drains via FEFO; (d) no migration script, no purge; (e) after legacy flour fully drains (weeks), the `variety ?? job.grainVariety` fallback + removed-task handlers become dead code to delete in a later cleanup; (f) confirm `settings.mode` (`pilot`/`live`) is correct so new flour's `isTest` org-scoping is right.

- [ ] **Step 4: Commit**

```bash
git add docs/superpowers/CUTOVER-plan-driven-milling.md
git commit -m "docs(flour): plan-driven milling cutover runbook (gentle drain)"
```

---

## Self-Review (against the spec + the code map)

- **Spec §2/§10 core reframe** — flour job-less (Task 1), pool by direct variety (Task 2), plan entity (Task 3–5), runs as facts (Task 6). ✅
- **Spec §5.1–5.3 plan≠execution, remaining derived** — plan is `ProductionPlan` (mutable), progress derived in Task 4 (`producedKg`/`toGoKg`), never stored. ✅
- **Spec §5.4–5.5 append-only + collision surfacing** — Task 8 (`correction_collision` before any mutation). ✅ *This is the highest-risk task; keep the "check before mutate" ordering exactly.*
- **Spec §11 lot = day's variety output, group QC, no mid-day cuts** — group-keyed release/hold (Task 9), no per-lot cut path. ✅
- **Spec §12.2 four QC states** — `pass`/`pend`/`held`/`exp` all fall out of existing `qcPassed`+`expiresAt`+`status` in `computeStock`; surfaced in UI (Task 5/11). ✅
- **Spec §12.3 mass balance (grain in = flour + choker)** — captured on the run (Task 6: `grainUsedKg`, `kg`, `chokerKg`). ✅
- **Spec §12.4 per-grain-lot cadence** — one SubLot per grain-lot entry (Task 6/7). ✅
- **Spec thread #1 packing gate flip** — closed with zero gate change, proven by Task 13. ✅
- **Deferred/OUT** — proposal engine, demand rollup, coverage/alarm integration, board urgency walk, plan-edit notifications, blends, mill process-log migration, plan audit trail. Consistent with the Global Constraints "out of scope" list. ✅
- **Type consistency** — `variety`/`grainLotId`/`grainUsedKg`/`plannedForDay`/`reversedAt`/`correctionOf` defined in Task 1, used identically in Tasks 2/4/6/8/9/10; `recordProductionRun`/`correctProductionRun`/`releaseFlourGroup`/`holdFlourGroup`/`releaseHeldWithCorrection`/`discardHeldAsWaste` signatures stable across service+route+tests. ✅
- **Open flags to resolve at review** — the two sub-decisions (consumption-time grain check; mill process HACCP log); confirm the IST day-key helper's real name/location before Task 4; confirm the role middleware import path before Task 4/6.

