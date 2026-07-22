# Canonical Grain Identity Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Remove `RawMaterial.varietyKey` and make `rawMaterialId` (an ObjectId FK) the sole product→material link, so grain resolution never again depends on two hand-typed strings staying in sync.

**Architecture:** Introduce a stamped `ProductionJob.rawMaterialId` (single-material jobs) plus a `ClientSkuMapping.rawMaterialId` (repack SKUs) and an explicit `ProductConfig.rawMaterialId` for every single-grain in-house product. Reroute all resolution reads (fill gate, projectedShort demand, consumption cross-check, `/unmatched`, lot dropdowns) onto these FKs, swap lot-id prefixes + invoice matching onto normalized `name`, then drop the field, its index, and the picker UI. Each slice is independently shippable.

**Tech Stack:** Express 5 + TypeScript + Mongoose (backend), React 19 + Vite + Tailwind v4 (frontend). Tests are standalone `backend/src/test-*.ts` scripts run via `npx ts-node`.

## Global Constraints

- `orgId` always from `res.locals.orgId` (never `req.body`); `createdBy` from `res.locals.uid`. — copied from CLAUDE.md security rules.
- Explicit field allowlists on all `Model.create()` — no `...req.body` spreads.
- Backend gate: `npx tsc --noEmit` before every commit. Frontend gate: `npm run build` (NOT `tsc --noEmit`).
- All migration/backfill scripts MUST be scoped by `orgId` and safe to re-run (idempotent).
- MFlow is in **beta** — destructive data changes are acceptable; do NOT build elaborate backfill-before-drop safety. Still scope every script by `orgId`.
- Firebase Admin v14 modular imports only.

## Deviations from the 2026-07-03 spec (read before starting)

1. **The spec assumed `ProductionJob.rawMaterialId` already exists and is stamped at creation. It does NOT.** This plan adds that field and stamps it (Slice 1). This is the biggest scope addition vs. the spec.
2. **`stockoutForecastDb.ts` does not exist.** The projectedShort/demand-by-variety logic is in `backend/src/services/availability.ts:189-211` (Task 7).
3. **`varietyKey` has no DB unique index** but acts as the natural key for invoice-dedupe upserts. Its replacement is normalized `name` (Slice 3).
4. **In-house single-grain products** currently resolve via the implicit `varietyKey === productKey` match. This plan migrates them to an explicit `rawMaterialId` (Task 4) so `/unmatched` becomes a real block.
5. Consumption deduction already uses *declared lots* (trusting `lot.rawMaterialId`), not `varietyKey` — so the only consumption change is the advisory cross-check (Task 8).

## Deployment boundaries (each slice ships on its own)

- **Slice 0 + 1** → deploy: additive fields + stamping + backfills. `varietyKey` still present and still the live resolver. Zero behavior change for existing data.
- **Slice 2** → deploy: all resolution reads now use the FKs. `varietyKey` still present but no longer load-bearing.
- **Slice 3** → deploy: lot-id + invoice matching use `name`.
- **Slice 4** → deploy: field dropped, UI cleaned, guardrail live. Irreversible; do last.

---

## Slice 0 — Additive schema fields (no behavior change)

### Task 1: Add `rawMaterialId` to ProductionJob model

**Files:**
- Modify: `backend/src/models/ProductionJob.ts` (add field near `grainVariety`, ~line 49)
- Test: `backend/src/test-raw-material-model.ts` (extend, or add `backend/src/test-job-rawmaterialid-field.ts`)

**Interfaces:**
- Produces: `ProductionJob.rawMaterialId?: ObjectId` — optional FK to `RawMaterial`. Present for single-material jobs (in_house single-grain, repack, outsourced); absent for blends and unconfigured jobs.

- [ ] **Step 1: Write the failing test** — create `backend/src/test-job-rawmaterialid-field.ts`:

```ts
import mongoose from 'mongoose'
import ProductionJob from './models/ProductionJob'

async function main() {
  const rid = new mongoose.Types.ObjectId()
  const doc = new ProductionJob({ orgId: 'o1', grainVariety: 'ragi', productionMode: 'in_house', rawMaterialId: rid, createdBy: 'u1' })
  if (String(doc.get('rawMaterialId')) !== String(rid)) throw new Error('rawMaterialId not set')
  // absence is allowed
  const doc2 = new ProductionJob({ orgId: 'o1', grainVariety: 'ragi', productionMode: 'in_house', createdBy: 'u1' })
  if (doc2.get('rawMaterialId') != null) throw new Error('rawMaterialId should default undefined')
  console.log('PASS test-job-rawmaterialid-field')
}
main().then(() => process.exit(0)).catch(e => { console.error(e); process.exit(1) })
```

- [ ] **Step 2: Run to verify it fails**

Run: `cd backend && npx ts-node src/test-job-rawmaterialid-field.ts`
Expected: FAIL (rawMaterialId stripped by schema → "rawMaterialId not set").

- [ ] **Step 3: Add the field** — in `backend/src/models/ProductionJob.ts`, immediately after the `grainVariety` line:

```ts
  rawMaterialId: { type: mongoose.Schema.Types.ObjectId, ref: 'RawMaterial' }, // canonical material link for single-material jobs (in_house single-grain, repack, outsourced); absent for blends
```

- [ ] **Step 4: Run to verify it passes**

Run: `cd backend && npx ts-node src/test-job-rawmaterialid-field.ts`
Expected: `PASS test-job-rawmaterialid-field`

- [ ] **Step 5: Commit**

```bash
git add backend/src/models/ProductionJob.ts backend/src/test-job-rawmaterialid-field.ts
git commit -m "feat(grain-identity): add ProductionJob.rawMaterialId field (additive)"
```

### Task 2: Add `rawMaterialId` to ClientSkuMapping model

**Files:**
- Modify: `backend/src/models/ClientSkuMapping.ts` (after `grainVariety`, ~line 15)
- Test: `backend/src/test-sku-rawmaterialid-field.ts` (create)

**Interfaces:**
- Produces: `ClientSkuMapping.rawMaterialId?: ObjectId` — optional FK to `RawMaterial`. Points at the bulk material for repack/outsourced SKUs. `grainVariety` remains as the (optional) product/label key, no longer a resolution key.

- [ ] **Step 1: Write the failing test** — `backend/src/test-sku-rawmaterialid-field.ts`:

```ts
import mongoose from 'mongoose'
import ClientSkuMapping from './models/ClientSkuMapping'

async function main() {
  const rid = new mongoose.Types.ObjectId()
  const doc = new ClientSkuMapping({ orgId: 'o1', clientGstin: 'G', clientSku: 'S', productLabel: 'L', rawMaterialId: rid })
  if (String(doc.get('rawMaterialId')) !== String(rid)) throw new Error('rawMaterialId not set')
  console.log('PASS test-sku-rawmaterialid-field')
}
main().then(() => process.exit(0)).catch(e => { console.error(e); process.exit(1) })
```

- [ ] **Step 2: Run to verify it fails** — `cd backend && npx ts-node src/test-sku-rawmaterialid-field.ts` → FAIL.

- [ ] **Step 3: Add the field** — in `ClientSkuMapping.ts`, after the `grainVariety` line:

```ts
  rawMaterialId: { type: mongoose.Schema.Types.ObjectId, ref: 'RawMaterial' }, // repack/outsourced: the bulk material; sole material resolver for these SKUs
```

- [ ] **Step 4: Run to verify it passes** → `PASS test-sku-rawmaterialid-field`.

- [ ] **Step 5: Commit**

```bash
git add backend/src/models/ClientSkuMapping.ts backend/src/test-sku-rawmaterialid-field.ts
git commit -m "feat(grain-identity): add ClientSkuMapping.rawMaterialId field (additive)"
```

---

## Slice 1 — Backfill + stamp the FKs (still keeping varietyKey as live resolver)

### Task 3: Shared job-material resolver + stamp at creation

**Files:**
- Create: `backend/src/services/jobMaterial.ts`
- Modify: `backend/src/routes/jobs.ts` (job create ~line 89; makeup child ~line 204), `backend/src/routes/po.ts` (import stamp ~line 52; `ProductionJob.create` ~line 387)
- Test: `backend/src/test-job-material-resolver.ts` (create)

**Interfaces:**
- Consumes: `resolveMapping` from `services/rawConsumption.ts`; `ClientSkuMapping.rawMaterialId` (Task 2), `ProductionJob.rawMaterialId` (Task 1).
- Produces: `resolveJobRawMaterialId(orgId: string, opts: { grainVariety?: string|null; productionMode?: string|null; skuRawMaterialId?: string|null }): Promise<mongoose.Types.ObjectId | null>` — returns the single material FK for the job, or `null` (blend/unconfigured).

- [ ] **Step 1: Write the failing test** — `backend/src/test-job-material-resolver.ts` covering: repack returns `skuRawMaterialId`; in_house single-grain returns `ProductConfig.rawMaterialId`; in_house blend returns `null`. (Use mongodb-memory-server per the pattern in `test-repack-fill-gate.ts`; seed one `ProductConfig` with `rawMaterialId` and one with `grainRecipe`.)

- [ ] **Step 2: Run to verify it fails** — `cd backend && npx ts-node src/test-job-material-resolver.ts` → FAIL (module missing).

- [ ] **Step 3: Implement** `backend/src/services/jobMaterial.ts`:

```ts
import mongoose from 'mongoose'
import ProductConfig from '../models/ProductConfig'
import { resolveMapping } from './rawConsumption'

// The canonical single-material FK for a job. Repack/outsourced use the SKU's bulk material;
// in_house single-grain uses ProductConfig.rawMaterialId; blends/unconfigured resolve to null.
export async function resolveJobRawMaterialId(
  orgId: string,
  opts: { grainVariety?: string | null; productionMode?: string | null; skuRawMaterialId?: string | null },
): Promise<mongoose.Types.ObjectId | null> {
  const mode = opts.productionMode ?? 'in_house'
  if (mode === 'repack' || mode === 'outsourced') {
    return opts.skuRawMaterialId ? new mongoose.Types.ObjectId(String(opts.skuRawMaterialId)) : null
  }
  if (!opts.grainVariety) return null
  const cfg = await ProductConfig.findOne({ orgId, productKey: opts.grainVariety }).select('rawMaterialId grainRecipe').lean()
  const mapping = resolveMapping(cfg as any, 'in_house')
  if (mapping.kind === 'direct') return new mongoose.Types.ObjectId(String(mapping.rawMaterialId))
  if (mapping.kind === 'single' && cfg?.rawMaterialId) return new mongoose.Types.ObjectId(String(cfg.rawMaterialId))
  return null // blend or unconfigured
}
```

- [ ] **Step 4: Run to verify it passes** — `cd backend && npx ts-node src/test-job-material-resolver.ts` → PASS.

- [ ] **Step 5: Stamp at each creation site.** In `routes/jobs.ts` before the two `ProductionJob.create(...)`/`new ProductionJob(...)` calls (job ~89, makeup child ~204), compute and add `rawMaterialId`:

```ts
import { resolveJobRawMaterialId } from '../services/jobMaterial'
// ...before create:
const rawMaterialId = await resolveJobRawMaterialId(res.locals.orgId, { grainVariety, productionMode })
// add `rawMaterialId,` to the created doc's field list
```

In `routes/po.ts` at the import mapping (~line 52) capture `skuRawMaterialId: mapping.get('rawMaterialId')` onto the line, and before `ProductionJob.create` (~387):

```ts
const rawMaterialId = await resolveJobRawMaterialId(res.locals.orgId, { grainVariety: line.grainVariety, productionMode: line.productionMode, skuRawMaterialId: line.rawMaterialId })
// add `rawMaterialId,` to the ProductionJob.create({...}) field list
```

- [ ] **Step 6: Verify + commit**

Run: `cd backend && npx tsc --noEmit` → clean. Then:
```bash
git add backend/src/services/jobMaterial.ts backend/src/routes/jobs.ts backend/src/routes/po.ts backend/src/test-job-material-resolver.ts
git commit -m "feat(grain-identity): resolve+stamp ProductionJob.rawMaterialId at creation"
```

### Task 4: Backfill migration — ProductConfig + ClientSkuMapping + open jobs

**Files:**
- Create: `backend/src/migrate-grain-identity-backfill.ts`

**Interfaces:**
- Consumes: current `RawMaterial.varietyKey`, `ProductConfig.productKey`, `ClientSkuMapping.grainVariety`, `ProductionJob` (open).
- Produces: sets `ProductConfig.rawMaterialId` (single-grain in-house), `ClientSkuMapping.rawMaterialId` (repack/outsourced), `ProductionJob.rawMaterialId` (open jobs) from the current `varietyKey` matches. Idempotent; `orgId`-scoped via `--org` arg.

- [ ] **Step 1: Write the migration** `backend/src/migrate-grain-identity-backfill.ts`:

```ts
import 'dotenv/config'
import mongoose from 'mongoose'
import RawMaterial from './models/RawMaterial'
import ProductConfig from './models/ProductConfig'
import ClientSkuMapping from './models/ClientSkuMapping'
import ProductionJob from './models/ProductionJob'
import { resolveJobRawMaterialId } from './services/jobMaterial'

async function main() {
  const orgId = process.argv.find(a => a.startsWith('--org='))?.split('=')[1]
  if (!orgId) throw new Error('pass --org=<orgId>')
  const dry = process.argv.includes('--dry')
  await mongoose.connect(process.env.MONGODB_URI!, { dbName: process.env.MONGODB_DB || undefined })

  const mats = await RawMaterial.find({ orgId }).select('_id varietyKey').lean()
  const byKey = new Map(mats.map(m => [String((m as any).varietyKey), m._id]))
  let cfgN = 0, skuN = 0, jobN = 0, skipped: string[] = []

  // ProductConfig: single-grain in_house (no rawMaterialId, no grainRecipe) → set rawMaterialId by productKey match
  for (const c of await ProductConfig.find({ orgId, rawMaterialId: { $exists: false } })) {
    if ((c.get('grainRecipe') || []).length) continue
    const id = byKey.get(String(c.get('productKey')))
    if (!id) { skipped.push(`cfg ${c.get('productKey')}`); continue }
    if (!dry) await ProductConfig.updateOne({ _id: c._id }, { $set: { rawMaterialId: id } }); cfgN++
  }
  // ClientSkuMapping: repack/outsourced with grainVariety → set rawMaterialId by match
  for (const s of await ClientSkuMapping.find({ orgId, rawMaterialId: { $exists: false }, grainVariety: { $ne: null } })) {
    const id = byKey.get(String(s.get('grainVariety')))
    if (!id) { skipped.push(`sku ${s.get('clientSku')}`); continue }
    if (!dry) await ClientSkuMapping.updateOne({ _id: s._id }, { $set: { rawMaterialId: id } }); skuN++
  }
  // Open jobs → stamp via the same resolver used at creation
  for (const j of await ProductionJob.find({ orgId, rawMaterialId: { $exists: false }, status: { $nin: ['done', 'cancelled'] } }).select('grainVariety productionMode')) {
    const s = await ClientSkuMapping.findOne({ orgId, grainVariety: j.get('grainVariety') }).select('rawMaterialId').lean()
    const id = await resolveJobRawMaterialId(orgId, { grainVariety: j.get('grainVariety'), productionMode: j.get('productionMode'), skuRawMaterialId: s?.rawMaterialId ? String(s.rawMaterialId) : null })
    if (!id) { skipped.push(`job ${j._id}`); continue }
    if (!dry) await ProductionJob.updateOne({ _id: j._id }, { $set: { rawMaterialId: id } }); jobN++
  }
  console.log(JSON.stringify({ orgId, dry, cfgN, skuN, jobN, skipped }, null, 2))
  await mongoose.disconnect()
}
main().then(() => process.exit(0)).catch(e => { console.error(e); process.exit(1) })
```

- [ ] **Step 2: Dry-run locally** against `mflow_dev` (or a seeded DB): `cd backend && npx ts-node src/migrate-grain-identity-backfill.ts --org=<devOrg> --dry` → inspect counts + `skipped` (skipped = products/SKUs whose `varietyKey` had no material; note them).

- [ ] **Step 3: Commit** (data run happens at deploy, not now):

```bash
git add backend/src/migrate-grain-identity-backfill.ts
git commit -m "feat(grain-identity): backfill migration for rawMaterialId (idempotent, org-scoped)"
```

---

## Slice 2 — Reroute all resolution reads onto rawMaterialId

> After this slice, `varietyKey` is present but no longer used to resolve anything. Deploy the Slice-1 backfill FIRST so the FKs exist.

### Task 5: Repack fill gate → `job.rawMaterialId`

**Files:**
- Modify: `backend/src/services/availability.ts:108-124`
- Test: `backend/src/test-repack-fill-gate.ts` (update — currently asserts `varietyKey` lookup)

**Interfaces:**
- Consumes: `ProductionJob.rawMaterialId` (Task 1/3).

- [ ] **Step 1: Update the test** so the fixture stamps `rawMaterialId` on the repack job (instead of relying on `RawMaterial.varietyKey === job.grainVariety`), and asserts the fill gate resolves on-hand from that FK. Run to see it fail against current code.

- [ ] **Step 2: Run to verify it fails** — `cd backend && npx ts-node src/test-repack-fill-gate.ts` → FAIL.

- [ ] **Step 3: Replace the lookup** at `availability.ts:111-114`:

```ts
    if (job.productionMode === 'repack' || job.productionMode === 'outsourced') {
      const rawId = (job as any).rawMaterialId
      if (rawId) {
        const deltas = await RawMaterialLedger.find({ orgId, rawMaterialId: rawId }).select('rawMaterialId delta').lean()
        onHand = computeOnHandByMaterial(deltas)[String(rawId)] ?? 0
      }
```

Ensure the surrounding `.select(...)` that loads `job` includes `rawMaterialId` (add it to the projection where `job` is fetched in this function).

- [ ] **Step 4: Run to verify it passes** → PASS.

- [ ] **Step 5: Commit**

```bash
git add backend/src/services/availability.ts backend/src/test-repack-fill-gate.ts
git commit -m "feat(grain-identity): repack fill gate resolves via job.rawMaterialId"
```

### Task 6: projectedShort demand → keyed by rawMaterialId

**Files:**
- Modify: `backend/src/services/availability.ts:189-211`
- Test: `backend/src/test-coverage-flags.ts` (covers projectedShort; update fixtures to stamp job FKs)

**Interfaces:**
- Consumes: `ProductionJob.rawMaterialId` for single jobs; `ProductConfig.grainRecipe[].rawMaterialId` for blends.

- [ ] **Step 1: Update the test** — seed upcoming jobs with `rawMaterialId` stamped; assert `projectedShort` is computed per material `_id`, and that a blend job distributes demand across its `grainRecipe` components. Run → fail.

- [ ] **Step 2: Run to verify it fails** → FAIL.

- [ ] **Step 3: Rekey demand by rawMaterialId.** Replace the `grainDemandByVariety` block (lines 189-211). Instead of keying by `j.grainVariety` and reading `m.varietyKey`, resolve each upcoming job to its material id(s): single job → `j.rawMaterialId`; blend → each `grainRecipe[].rawMaterialId` scaled by `fraction`. Build `grainDemandByMaterial: Record<string, number>` and set:

```ts
      projectedShort: (grainDemandByMaterial[String(m._id)] ?? 0) > onHand,
```

Drop `varietyKey` from the `RawMaterial.find(...).select(...)` on line 191 (use `name` only). Load `grainRecipe` where blend jobs are resolved (fetch each blend job's `ProductConfig`, or precompute a productKey→components map for the upcoming set).

- [ ] **Step 4: Run to verify it passes** → PASS. Also run `npx ts-node src/test-coverage-onorder.ts` to ensure no regression.

- [ ] **Step 5: Commit**

```bash
git add backend/src/services/availability.ts backend/src/test-coverage-flags.ts
git commit -m "feat(grain-identity): projectedShort demand keyed by rawMaterialId"
```

### Task 7: Consumption cross-check → compare lot FK to job FK

**Files:**
- Modify: `backend/src/services/rawConsumption.ts:69-96,108-110` (`consumeDeclaredForRun`)
- Test: `backend/src/test-repack-consumption-crosscheck.ts` (update)

**Interfaces:**
- Consumes: `ProductionJob.rawMaterialId`; `GrainLot.rawMaterialId`.

- [ ] **Step 1: Update the test** — declared lot whose `rawMaterialId !== job.rawMaterialId` must flag `offMaterial`; a matching lot must not. Run → fail.

- [ ] **Step 2: Run to verify it fails** → FAIL.

- [ ] **Step 3: Replace the varietyKey cross-check.** In `consumeDeclaredForRun`, change the `job` projection to `.select('rawMaterialId')`, drop the `expectedVariety` + `materialVarietyById` map (lines 76-82, 94-96), and compare directly:

```ts
  const job = await ProductionJob.findOne({ _id: jobId, orgId }).select('rawMaterialId').lean()
  const expectedRawId = job?.rawMaterialId ? String(job.rawMaterialId) : null
  // ...per declared lot:
  if (expectedRawId && String(lot.rawMaterialId) !== expectedRawId) offMaterial.push(lotId)
```

Update the flag message to name the material via `RawMaterial.name` (fetch it once) instead of `expectedVariety`.

- [ ] **Step 4: Run to verify it passes** → PASS.

- [ ] **Step 5: Commit**

```bash
git add backend/src/services/rawConsumption.ts backend/src/test-repack-consumption-crosscheck.ts
git commit -m "feat(grain-identity): consumption cross-check compares rawMaterialId"
```

### Task 8: `/unmatched` → matched iff grainRecipe||rawMaterialId

**Files:**
- Modify: `backend/src/routes/productConfig.ts:24-34`
- Test: `backend/src/test-product-config-raw-mapping-route.ts` (add `/unmatched` case)

- [ ] **Step 1: Update the test** — a config with neither `rawMaterialId` nor `grainRecipe` appears in `unmatchedVarieties`; one with `rawMaterialId` does not (no longer relying on a matching `varietyKey`). Run → fail.

- [ ] **Step 2: Run to verify it fails** → FAIL.

- [ ] **Step 3: Simplify the endpoint** (lines 26-33):

```ts
router.get('/unmatched', requireAuth, async (_req, res) => {
  const configs = await ProductConfig.find({ orgId: res.locals.orgId }).sort({ productKey: 1 })
  const unmatchedVarieties = configs
    .filter(c => !c.grainRecipe?.length && !c.rawMaterialId)
    .map(c => c.productKey)
  res.json({ unmatchedVarieties })
})
```

- [ ] **Step 4: Run to verify it passes** → PASS.

- [ ] **Step 5: Commit**

```bash
git add backend/src/routes/productConfig.ts backend/src/test-product-config-raw-mapping-route.ts
git commit -m "feat(grain-identity): /unmatched keyed on explicit FK only"
```

### Task 9: Lot dropdowns scope by rawMaterialId (backend `/lots` + frontend)

**Files:**
- Modify: `backend/src/routes/rawMaterials.ts:413-421` (add `rawMaterialId` to `/lots` rows; keep `varietyKey` for now)
- Modify: `frontend/src/tasks/forms/GrainInspectionForm.tsx:71-73`, `frontend/src/tasks/IncomingRibbon.tsx:54-59`, `frontend/src/rawmaterials/api.ts:11`
- Test: manual (frontend); backend covered by existing `/lots` contract test if present.

**Interfaces:**
- Consumes: `job.rawMaterialId` (must be exposed to these components — confirm the task/job payload includes it; if not, add to the job projection the floor reads).

- [ ] **Step 1:** Add `rawMaterialId: String(l.rawMaterialId)` to each `/lots` row in `rawMaterials.ts:420-421` (alongside existing fields). Add `rawMaterialId?: string` to the lot type in `frontend/src/rawmaterials/api.ts:11`.

- [ ] **Step 2:** In `GrainInspectionForm.tsx:71-73`, scope by the job's material FK:

```tsx
  const jobRawId = (task.jobId as any)?.rawMaterialId ? String((task.jobId as any).rawMaterialId) : undefined
  const varietyLots = jobRawId ? openLots.filter(l => String(l.rawMaterialId) === jobRawId) : []
  const scopedLots = varietyLots.length ? varietyLots : openLots
```

- [ ] **Step 3:** In `IncomingRibbon.tsx:54-59`, replace `l.varietyKey === variety` with `String(l.rawMaterialId) === jobRawId` (derive `jobRawId` from `job?.rawMaterialId`).

- [ ] **Step 4:** Confirm the job/task payload feeding these components includes `rawMaterialId`. If the task route populates `jobId` with a field allowlist, add `rawMaterialId` to it. Grep the populate/select for the floor task route.

- [ ] **Step 5: Verify + commit** — `cd frontend && npm run build` → clean.

```bash
git add backend/src/routes/rawMaterials.ts frontend/src/tasks/forms/GrainInspectionForm.tsx frontend/src/tasks/IncomingRibbon.tsx frontend/src/rawmaterials/api.ts
git commit -m "feat(grain-identity): lot dropdowns scope by rawMaterialId"
```

---

## Slice 3 — Swap lot-id prefix + invoice matching onto `name`

### Task 10: Lot-id short code derived from material `name`

**Files:**
- Modify: `backend/src/services/rawInwarding.ts:30`
- Test: `backend/src/test-raw-inwarding.ts` (update expectation)

**Interfaces:**
- `assignLotId(orgId, label)` already takes a string and calls `varietyCode()`. No signature change — just feed `name` instead of `varietyKey`.

- [ ] **Step 1: Update the test** — assert the generated lotId prefix derives from `material.name` (e.g. material `"Wheat"` → `GRN-WH-###`). Run → fail if it currently expects the varietyKey-derived code (usually identical, so this may already pass — if so, note it and proceed).

- [ ] **Step 2: Run to verify** — `cd backend && npx ts-node src/test-raw-inwarding.ts`.

- [ ] **Step 3: Change the input** at `rawInwarding.ts:30`:

```ts
  const lotId = await assignLotId(input.orgId, (material as any).name)
```

Note: existing lot IDs are frozen strings — unaffected. Prefix collisions are harmless (lots always pair with `rawMaterialId`).

- [ ] **Step 4: Run to verify it passes** → PASS.

- [ ] **Step 5: Commit**

```bash
git add backend/src/services/rawInwarding.ts backend/src/test-raw-inwarding.ts
git commit -m "feat(grain-identity): lot-id prefix derived from material name"
```

### Task 11: Invoice matching + upsert keyed by normalized `name`

**Files:**
- Modify: `backend/src/services/rawMaterialDetermination.ts:5-11,20-50`, `backend/src/routes/vendorInvoices.ts:34-39,119-124,139-147`
- Modify: `frontend/src/rawmaterials/VendorInvoiceReviewPage.tsx:60`
- Test: `backend/src/test-raw-material-determination.ts`, `backend/src/test-vendor-invoice-confirm.ts` (update)

**Interfaces:**
- Produces: `normalizeName(s: string): string` (lowercase, collapse whitespace, sort tokens) — shared dedupe key. Add to `rawMaterialDetermination.ts` and export.

- [ ] **Step 1: Update the tests** — `determineRawMaterialLine` matches an existing material by normalized `name` (not `varietyKey`); confirm-upsert creates-or-finds by `{ orgId, name }` normalized. Run → fail.

- [ ] **Step 2: Run to verify it fails** → FAIL.

- [ ] **Step 3: Implement.** In `rawMaterialDetermination.ts`: drop `varietyKey`/`heuristicVarietyKey` from `ProposedMaterial`; the LLM prompt returns `{name, category}` only; add:

```ts
export function normalizeName(s: string): string {
  return String(s || '').toLowerCase().replace(/\s+/g, ' ').trim().split(' ').sort().join(' ')
}
```

Replace the match (lines 47-49) with a normalized-name lookup: load the org's materials `{_id, name}`, build a `normalizeName(name)→_id` map, and match `proposed.name`. In `vendorInvoices.ts`: replace `proposedVarietyKey` with `proposedName` on the draft line (34-39); the confirm guard (119-124) requires non-blank `proposedName`; the upsert (139-147) filters on normalized name:

```ts
    const nn = normalizeName(line.proposedName)
    const existing = (await RawMaterial.find({ orgId }).select('_id name').lean()).find(m => normalizeName(m.name as string) === nn)
    mat = existing
      ? await RawMaterial.findByIdAndUpdate(existing._id, { $set: priceSet }, { new: true })
      : await RawMaterial.create({ orgId, name: line.proposedName, category: line.proposedCategory, createdBy: res.locals.uid, ...priceSet })
```

In `VendorInvoiceReviewPage.tsx:60`, set `proposedName: mat?.name ?? ''` when the reviewer picks an existing material.

- [ ] **Step 4: Run to verify it passes** — both tests PASS; `cd frontend && npm run build` clean.

- [ ] **Step 5: Commit**

```bash
git add backend/src/services/rawMaterialDetermination.ts backend/src/routes/vendorInvoices.ts frontend/src/rawmaterials/VendorInvoiceReviewPage.tsx backend/src/test-raw-material-determination.ts backend/src/test-vendor-invoice-confirm.ts
git commit -m "feat(grain-identity): invoice matching keyed by normalized name"
```

---

## Slice 4 — Drop the field, clean UI, add guardrail (irreversible; do last)

### Task 12: Frontend cleanup — delete VarietyKeyPicker, repack picker → rawMaterialId, remove cosmetic displays

**Files:**
- Modify: `frontend/src/rawmaterials/RawMaterialsConfigPage.tsx` (delete `VarietyKeyPicker`, `normalizeKey`, uniqueness guards, form field — 21 refs)
- Modify: `frontend/src/catalog/SkuCatalogPage.tsx:50,75,80-81,90-106` (repack "bulk material" picker selects a material `_id` → writes `rawMaterialId`; keep `grainVariety` optional label)
- Modify (remove `(varietyKey)` label only): `frontend/src/rawmaterials/RawMaterialsStockPage.tsx:102,140`, `frontend/src/config/ProductConfigPage.tsx:26,357,464,484`, `frontend/src/rawmaterials/VendorInvoiceReviewPage.tsx:131`, `frontend/src/intake/IntermediateIntakePage.tsx:6,56`, `frontend/src/rawmaterials/api.ts:5`

- [ ] **Step 1:** In `RawMaterialsConfigPage.tsx`, remove the `varietyKey` field from the create/edit forms, the `VarietyKeyPicker` component, `normalizeKey`, both uniqueness guards (lines 67-69, 87-90), the key-suggestions merge (117-119), and the list/type/EMPTY/submit references. The create/edit now submit `{ name, category, ...price }` only.

- [ ] **Step 2:** In `SkuCatalogPage.tsx`, change the repack branch of the variety picker (lines 90-106) to a material `<select>` populated from `raws.items.filter(r => r.category !== 'grain')` with `value={r._id}` / label `r.name`, writing the chosen `_id` to the SKU's `rawMaterialId` (add to the SKU create/update body). Drop `bulkVarieties`.

- [ ] **Step 3:** Remove every cosmetic `({m.varietyKey})` / `<span>{m.varietyKey}</span>` label and the `varietyKey` type fields in `api.ts:5`, `ProductConfigPage.tsx:26`, `IntermediateIntakePage.tsx:6`.

- [ ] **Step 4: Verify** — `cd frontend && npm run build` → clean (this catches every remaining reference).

- [ ] **Step 5: Commit**

```bash
git add frontend/src
git commit -m "feat(grain-identity): remove varietyKey from all UI; repack SKU picker selects rawMaterialId"
```

### Task 13: Backend cleanup — SKU route accepts rawMaterialId; drop varietyKey from create/update/lots

**Files:**
- Modify: the SKU-catalog route (find it: `grep -rn "clientSku" backend/src/routes` → likely `routes/skuCatalog.ts` or `routes/clients.ts`) to allowlist `rawMaterialId` on create/update.
- Modify: `backend/src/routes/rawMaterials.ts:47-52` (create), `:138-143` (update), `:413-421` (`/lots` — remove `varietyKey` projection)
- Test: update any route-contract test touching these.

- [ ] **Step 1:** Add `rawMaterialId` to the SKU route's field allowlist (create + update), coercing to `ObjectId`.

- [ ] **Step 2:** In `rawMaterials.ts`: remove `varietyKey` from the create body (47-52) and update loop (138-143); remove `varietyKey` from the `/lots` projection + response (413-421).

- [ ] **Step 3: Verify** — `cd backend && npx tsc --noEmit` (will fail if anything still reads `varietyKey` off these — expected until Task 14).

- [ ] **Step 4: Commit**

```bash
git add backend/src/routes
git commit -m "feat(grain-identity): SKU route stores rawMaterialId; drop varietyKey from raw-material routes"
```

### Task 14: Drop the model field + index + `$unset` migration + fix remaining tests

**Files:**
- Modify: `backend/src/models/RawMaterial.ts:5,9,27` (remove comment mention, field, index)
- Create: `backend/src/migrate-grain-identity-drop.ts` (`$unset` varietyKey, org-scoped)
- Modify: every `test-*.ts` / `seed-*.ts` still setting `varietyKey` (from recon: `test-vendor-invoice-confirm`, `test-inventory-valuation`, `test-raw-material-model`, `test-raw-inwarding`, `test-raw-lot-lifecycle`, `test-raw-consumption-milling`, `test-raw-consumption-flowthrough`, `test-blend-*`, `test-config-delete`, `test-inventory-adjust`, `test-raw-po-draft`, `test-run-draw`, `test-grain-lot-unitcost`, `test-lead-time-field`, `test-po-routes-contract`, `test-trace-grain-lots`, `test-repack-consume`, `seed-blend-demo`, `audit-sku-mappings`, `test/http.ts`) — remove the `varietyKey` key from their RawMaterial fixtures.

- [ ] **Step 1: Write the `$unset` migration** `backend/src/migrate-grain-identity-drop.ts` (mirror Task 4's connect/`--org` scaffold):

```ts
  const r = await RawMaterial.updateMany({ orgId }, { $unset: { varietyKey: '' } })
  console.log(JSON.stringify({ orgId, modified: r.modifiedCount }))
```

- [ ] **Step 2: Remove** field (line 9), index (line 27), and the comment clause (line 5) from `RawMaterial.ts`.

- [ ] **Step 3: Fix fixtures** — grep and strip: `grep -rln "varietyKey" backend/src` → remove the key from each remaining file's RawMaterial construction. Delete the model required-field assertion in `test-raw-material-model.ts`.

- [ ] **Step 4: Verify** — `cd backend && npx tsc --noEmit` clean; run the full changed-test set:

```bash
cd backend && for t in test-repack-fill-gate test-repack-consumption-crosscheck test-raw-material-determination test-vendor-invoice-confirm test-product-config-raw-mapping-route test-raw-consumption test-raw-inwarding test-coverage-flags test-blend-availability test-raw-consumption-milling; do echo "== $t =="; npx ts-node src/$t.ts || break; done
```

Expected: every test PASS. Final `grep -rc "varietyKey" backend/src frontend/src` returns only `0`-count files (or nothing).

- [ ] **Step 5: Commit**

```bash
git add backend/src
git commit -m "feat(grain-identity): drop RawMaterial.varietyKey field + index; $unset migration; fix fixtures"
```

### Task 15: Recurrence guardrail — block unmapped product from going usable

**Files:**
- Modify: the product-config write route (`backend/src/routes/productConfig.ts`, the mapping-write ~lines 83-132) and/or job-creation (`routes/jobs.ts`, `routes/po.ts`) to reject a `productKey` with no `rawMaterialId` and no `grainRecipe`.
- Modify: `frontend/src/config/ProductConfigPage.tsx` to surface `/unmatched` as an actionable block (not a silent advisory).
- Test: `backend/src/test-product-config-raw-mapping-route.ts` (add the block case)

- [ ] **Step 1: Write the failing test** — creating a milled job for an unmapped `productKey` (no `rawMaterialId`, no `grainRecipe`) returns a `product_unmapped` error. Run → fail.

- [ ] **Step 2: Run to verify it fails** → FAIL.

- [ ] **Step 3: Add the guard** at the in_house job-creation path (and PO import): before creating an `in_house` milled job, load the `ProductConfig`; if `!rawMaterialId && !grainRecipe?.length`, respond `{ error: 'product_unmapped' }` (opaque code). Surface the `/unmatched` list on the Product Config page as a red block with a "map material" CTA.

- [ ] **Step 4: Run to verify it passes** → PASS; `cd frontend && npm run build` clean.

- [ ] **Step 5: Commit**

```bash
git add backend/src frontend/src
git commit -m "feat(grain-identity): block unmapped product from going usable (recurrence guardrail)"
```

---

## Migration run order (at deploy time)

1. Deploy Slice 0+1 code. Run backfill **per org**: `npx ts-node src/migrate-grain-identity-backfill.ts --org=millstory-bangalore` (then `--org=millstory-demo`). Inspect `skipped`.
2. Deploy Slice 2, then Slice 3.
3. Deploy Slice 4 code, then run `npx ts-node src/migrate-grain-identity-drop.ts --org=millstory-bangalore` (+ demo).

## Self-review notes

- **Spec coverage:** every row of the spec's audit table maps to a task (fill gate→T5, projectedShort→T6, cross-check→T7, /unmatched→T8, dropdowns→T9, lot-id→T10, invoice→T11, picker UI→T12, cosmetic→T12, field+index→T14, repack SKU→T2/T3/T12/T13). Spec's three "real design" replacements = T3+T2 (repack FK), T10 (lot-id), T11 (invoice). Guardrail = T15.
- **Gaps vs spec handled:** job.rawMaterialId added (T1/T3), stockoutForecastDb→availability.ts (T6), varietyKey natural-key→normalized name (T11).
- **Type consistency:** `resolveJobRawMaterialId` returns `ObjectId|null` everywhere; `normalizeName` shared between determination + confirm; `/lots` gains `rawMaterialId` (T9) before frontend reads it (T9).
