# Repack Stock — Single Ledger Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make repack/outsourced products' stock live in exactly one ledger (the raw-material `RawMaterialLedger`), so the Stock page and the pack-gate can never disagree again.

**Architecture:** Repack varieties currently leak into the flour pool because `computeStock` keys off *every* job's `grainVariety` — milled or not — and the "Adjust Milled Flour Stock" form (free-text + no backend guard) lets managers pour `StockAdjustment` corrections into that phantom bucket. We add one signal — "is this variety actually milled in-house?" (has an in-house job or a sub-lot) — and use it in three places: (1) `computeStock` drops non-milled varieties from its output, (2) the stock route drops them from `knownVarieties`, (3) `POST /stock/adjustments` rejects them (deny-by-default). Then we purge the historical phantom `StockAdjustment` rows. Repack stock stays visible in the raw-ledger-backed "Repack Items" section, unchanged.

**Tech Stack:** Express 5 + TypeScript + Mongoose; backend node test runner (`test-*.ts`, in-memory Mongo).

## Global Constraints

- `orgId` always from `res.locals.orgId`, never `req.body`.
- Backend gate: `npx tsc --noEmit` before every commit.
- Scope every data write by `orgId` (destructive migrations are OK per project norms, but must be org-scoped and dry-runnable).
- The 7 affected repack varieties in prod (`millstory-bangalore`): `guntur-chilli`, `coriander`, `cumin`, `kashmiri-chilli`, `turmeric`, `makhana`, `Garam masala`. Do NOT hardcode this list in shipped code — derive it. It appears here only for tests/verification.
- **Non-goal:** raw-ledger physical reconciliation (phantom `GRN-GU-000` lot, negative lots) is a *separate* operational task (see "Part 3" at the end) — it needs physical counts and is what actually unblocks GU-5. This plan makes the display honest; it does not itself put stock on hand.

---

### Task 1: `milledVarieties` signal (pure function + DB wrapper)

**Files:**
- Create: `backend/src/services/milledVarieties.ts`
- Test: `backend/src/test-milled-varieties.ts`

**Interfaces:**
- Produces:
  - `NON_MILLED_MODES: string[]` — `['repack', 'outsourced']`
  - `computeNonMilledSet(jobs: { grainVariety?: string|null; productionMode?: string|null }[], sublotVarieties: Iterable<string>): Set<string>` — pure. Returns the varieties that are repack/outsourced-only (≥1 non-milled job, NO in-house job, NO sub-lot). These must be excluded from the flour pool.
  - `nonMilledVarietySet(orgId: string): Promise<Set<string>>` — DB wrapper.

- [ ] **Step 1: Write the failing test**

```ts
// backend/src/test-milled-varieties.ts
import assert from 'node:assert'
import { test } from 'node:test'
import { computeNonMilledSet } from './services/milledVarieties'

test('repack-only variety is excluded (no in-house job, no sub-lot)', () => {
  const s = computeNonMilledSet([{ grainVariety: 'guntur-chilli', productionMode: 'repack' }], [])
  assert.ok(s.has('guntur-chilli'))
})

test('in-house variety is NOT excluded', () => {
  const s = computeNonMilledSet([{ grainVariety: 'sharbati', productionMode: 'in_house' }], [])
  assert.ok(!s.has('sharbati'))
})

test('variety that is BOTH repacked and milled in-house stays in the pool', () => {
  const s = computeNonMilledSet(
    [{ grainVariety: 'x', productionMode: 'repack' }, { grainVariety: 'x', productionMode: 'in_house' }],
    [],
  )
  assert.ok(!s.has('x'))
})

test('repack variety with a real sub-lot stays in the pool', () => {
  const s = computeNonMilledSet([{ grainVariety: 'y', productionMode: 'repack' }], ['y'])
  assert.ok(!s.has('y'))
})

test('null / missing productionMode counts as in-house (legacy jobs)', () => {
  const s = computeNonMilledSet([{ grainVariety: 'z', productionMode: null }], [])
  assert.ok(!s.has('z'))
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && npx ts-node --test src/test-milled-varieties.ts`
Expected: FAIL — `computeNonMilledSet` not found.

- [ ] **Step 3: Write minimal implementation**

```ts
// backend/src/services/milledVarieties.ts
import ProductionJob from '../models/ProductionJob'
import SubLot from '../models/SubLot'

// Repack/outsourced jobs never mill anything — their input stock lives in the raw-material ledger,
// not the flour pool. A variety is "non-milled" (must be kept OUT of the flour pool) when it has at
// least one repack/outsourced job, NO in-house job, and NO sub-lot (real milled produce). A variety
// that is both repacked and milled in-house, or that has any sub-lot, stays in the pool.
export const NON_MILLED_MODES = ['repack', 'outsourced']

export function computeNonMilledSet(
  jobs: { grainVariety?: string | null; productionMode?: string | null }[],
  sublotVarieties: Iterable<string>,
): Set<string> {
  const inHouse = new Set<string>()
  const nonMilled = new Set<string>()
  for (const j of jobs) {
    if (!j.grainVariety) continue
    if (NON_MILLED_MODES.includes(j.productionMode ?? '')) nonMilled.add(j.grainVariety)
    else inHouse.add(j.grainVariety)
  }
  const milled = new Set<string>(inHouse)
  for (const v of sublotVarieties) if (v) milled.add(v)
  const out = new Set<string>()
  for (const v of nonMilled) if (!milled.has(v)) out.add(v)
  return out
}

export async function nonMilledVarietySet(orgId: string): Promise<Set<string>> {
  const [jobs, subs] = await Promise.all([
    ProductionJob.find({ orgId }).select('grainVariety productionMode').lean(),
    SubLot.find({ orgId, reversedAt: { $exists: false } }).select('variety').lean(),
  ])
  return computeNonMilledSet(
    jobs as { grainVariety?: string | null; productionMode?: string | null }[],
    (subs as { variety?: string }[]).map(s => s.variety).filter((v): v is string => !!v),
  )
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd backend && npx ts-node --test src/test-milled-varieties.ts`
Expected: PASS (5/5).

- [ ] **Step 5: Commit**

```bash
git add backend/src/services/milledVarieties.ts backend/src/test-milled-varieties.ts
git commit -m "feat(stock): milled-variety signal to exclude repack/outsourced from flour pool"
```

---

### Task 2: `computeStock` drops non-milled varieties

**Files:**
- Modify: `backend/src/services/stock.ts:82` (add `productionMode` to jobs select), `backend/src/services/stock.ts:186-197` (exclude in the output loop)
- Test: `backend/src/test-stock-repack-excluded.ts`

**Interfaces:**
- Consumes: `computeNonMilledSet` from Task 1.
- Produces: `computeStock(orgId)` output no longer contains keys for repack/outsourced-only varieties.

- [ ] **Step 1: Write the failing test**

```ts
// backend/src/test-stock-repack-excluded.ts
// Boots in-memory Mongo like the other stock tests (see test-stock-netting.ts for the harness).
import assert from 'node:assert'
import { test } from 'node:test'
import { withDb } from './test-helpers/db'   // reuse the existing in-memory-mongo helper used by test-stock-netting.ts
import ProductionJob from './models/ProductionJob'
import StockAdjustment from './models/StockAdjustment'
import { computeStock } from './services/stock'

test('a repack variety with only a StockAdjustment does NOT appear in computeStock', async () => {
  await withDb(async () => {
    await ProductionJob.create({
      orgId: 'o1', grainVariety: 'guntur-chilli', productionMode: 'repack',
      packSizeGrams: 100, product: 'Guntur Chili', qty: 8, unit: 'kg', isTest: true, createdBy: 'u1',
    })
    await StockAdjustment.create({ orgId: 'o1', grainVariety: 'guntur-chilli', deltaKg: 75, reason: 'data_correction' })
    const stock = await computeStock('o1')
    assert.equal(stock['guntur-chilli'], undefined, 'repack variety must not be in the flour pool')
  })
})

test('an in-house variety with a StockAdjustment still appears', async () => {
  await withDb(async () => {
    await ProductionJob.create({
      orgId: 'o1', grainVariety: 'sharbati', productionMode: 'in_house',
      packSizeGrams: 1000, product: 'Sharbati Atta', qty: 100, unit: 'kg', isTest: true, createdBy: 'u1',
    })
    await StockAdjustment.create({ orgId: 'o1', grainVariety: 'sharbati', deltaKg: 50, reason: 'found_stock' })
    const stock = await computeStock('o1')
    assert.ok(stock['sharbati'], 'in-house variety stays in the flour pool')
    assert.equal(stock['sharbati'].adjustments, 50)
  })
})
```

> **Note for implementer:** match the exact in-memory-Mongo harness used by the sibling `test-stock-netting.ts` / `test-lot-remaining.ts` — if they don't import a `withDb` helper, copy their setup/teardown verbatim instead. Do NOT invent a new harness.

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && npx ts-node --test src/test-stock-repack-excluded.ts`
Expected: FAIL — `stock['guntur-chilli']` is defined (produced 0 − packed 0 + adj 75 = 75).

- [ ] **Step 3: Implement**

At `backend/src/services/stock.ts:82`, add `productionMode` to the select:

```ts
    ProductionJob.find({ orgId }).select('_id grainVariety productionMode packSizeGrams packedTotalKg qty'),
```

Add the import at the top of `stock.ts`:

```ts
import { computeNonMilledSet } from './milledVarieties'
```

In the output-building block (`stock.ts:186-197`), compute the exclude set from data already loaded and skip those keys:

```ts
  const nonMilled = computeNonMilledSet(
    jobs.map(j => ({ grainVariety: j.get('grainVariety'), productionMode: j.get('productionMode') })),
    Object.keys(lotsByVariety),
  )
  const out: Record<string, VarietyStock> = {}
  for (const v of Object.keys(base)) {
    if (nonMilled.has(v)) continue   // repack/outsourced: stock lives in the raw ledger, not the flour pool
    const split = splitRemaining(lotsByVariety[v] ?? [], consumed[v] ?? 0, now)
    // ...unchanged...
  }
```

- [ ] **Step 4: Run test + tsc**

Run: `cd backend && npx ts-node --test src/test-stock-repack-excluded.ts && npx tsc --noEmit`
Expected: PASS (2/2), tsc clean.

- [ ] **Step 5: Run the existing stock suite (regression)**

Run: `cd backend && npx ts-node --test src/test-stock.ts src/test-stock-netting.ts src/test-lot-remaining.ts src/test-production-qc.ts src/test-packtally-flour-gate.ts src/test-bought-in-fallback.ts`
Expected: all PASS — these all use in-house varieties, unaffected by the repack exclusion.

- [ ] **Step 6: Commit**

```bash
git add backend/src/services/stock.ts backend/src/test-stock-repack-excluded.ts
git commit -m "feat(stock): computeStock excludes repack/outsourced varieties from the flour pool"
```

---

### Task 3: Stock route — drop non-milled from `knownVarieties` + guard `POST /adjustments`

**Files:**
- Modify: `backend/src/routes/stock.ts:34-40` (filter `known`), `backend/src/routes/stock.ts:203-216` (guard the adjustment write)
- Test: `backend/src/test-stock-adjust-guard.ts`

**Interfaces:**
- Consumes: `nonMilledVarietySet` from Task 1.
- Produces: `POST /stock/adjustments` returns `400 { error: 'variety_not_milled' }` for a repack/outsourced variety; `knownVarieties` no longer lists them.

- [ ] **Step 1: Write the failing test**

```ts
// backend/src/test-stock-adjust-guard.ts
// Uses supertest against the app like test-packtally-flour-gate.ts. Seed an authed manager for millstory org.
import assert from 'node:assert'
import { test } from 'node:test'
import request from 'supertest'
import { app } from './app'                       // match how sibling route tests import the Express app
import { authHeader, seedManager, withDb } from './test-helpers/http'  // reuse sibling harness

test('POST /stock/adjustments rejects a repack variety', async () => {
  await withDb(async () => {
    await seedManager('o1')
    // guntur is repack-only in this org
    await request(app).post('/jobs').set(authHeader('o1')).send({ /* minimal repack guntur job */ })
    const res = await request(app).post('/stock/adjustments').set(authHeader('o1'))
      .send({ grainVariety: 'guntur-chilli', deltaKg: 75, reason: 'data_correction' })
    assert.equal(res.status, 400)
    assert.equal(res.body.error, 'variety_not_milled')
  })
})

test('POST /stock/adjustments still accepts an in-house variety', async () => {
  await withDb(async () => {
    await seedManager('o1')
    // sharbati has in-house jobs
    const res = await request(app).post('/stock/adjustments').set(authHeader('o1'))
      .send({ grainVariety: 'sharbati', deltaKg: 50, reason: 'found_stock' })
    assert.equal(res.status, 200)
  })
})
```

> **Note for implementer:** the exact app/auth/seed helpers differ per repo — open `test-packtally-flour-gate.ts` and copy its request-app + auth-claim setup verbatim. The assertions (`400 variety_not_milled`, `200`) are the contract; the harness plumbing must match the siblings.

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && npx ts-node --test src/test-stock-adjust-guard.ts`
Expected: FAIL — currently returns 200 for guntur.

- [ ] **Step 3: Implement**

Add the import in `backend/src/routes/stock.ts`:

```ts
import { nonMilledVarietySet } from '../services/milledVarieties'
```

Filter `known` (at `stock.ts:39`, right before the `res.json`):

```ts
    const nonMilled = await nonMilledVarietySet(res.locals.orgId)
    for (const v of nonMilled) known.delete(v)
    res.json({ horizonDays, stock, projection, knownVarieties: [...known].sort() })
```

Guard the write in `POST /adjustments` (after the existing `grainVariety` / `deltaKg` validation at `stock.ts:208-209`, before `StockAdjustment.create`):

```ts
    const nonMilled = await nonMilledVarietySet(res.locals.orgId)
    if (nonMilled.has(grainVariety)) {
      // Repack/outsourced products are tracked in the raw-material ledger, not the flour pool.
      // Adjust them via the "Repack Items Stock" form (POST /raw-materials/:id/adjust) instead.
      return res.status(400).json({ error: 'variety_not_milled' })
    }
```

- [ ] **Step 4: Run test + tsc**

Run: `cd backend && npx ts-node --test src/test-stock-adjust-guard.ts && npx tsc --noEmit`
Expected: PASS (2/2), tsc clean.

- [ ] **Step 5: Commit**

```bash
git add backend/src/routes/stock.ts backend/src/test-stock-adjust-guard.ts
git commit -m "feat(stock): deny milled-flour adjustments for repack/outsourced varieties"
```

---

### Task 4: Purge historical phantom `StockAdjustment` rows

**Files:**
- Create: `backend/src/purge-phantom-flour-adjustments.ts`

**Interfaces:**
- Consumes: `nonMilledVarietySet`.
- Behavior: dry-run by default; `--commit` deletes `StockAdjustment` rows whose `grainVariety` is in the org's non-milled set. Org-scoped.

> After Tasks 2–3 these rows are already inert (nothing reads them). This purge is hygiene so they can never resurface if the predicate later changes, and so the DB matches reality.

- [ ] **Step 1: Write the script**

```ts
// backend/src/purge-phantom-flour-adjustments.ts
// Run: cd backend && MONGODB_DB=mflow npx ts-node src/purge-phantom-flour-adjustments.ts <orgId> [--commit]
import 'dotenv/config'
import mongoose from 'mongoose'
import StockAdjustment from './models/StockAdjustment'
import { nonMilledVarietySet } from './services/milledVarieties'

async function main() {
  const orgId = process.argv[2]
  const commit = process.argv.includes('--commit')
  if (!orgId) throw new Error('usage: purge-phantom-flour-adjustments <orgId> [--commit]')
  await mongoose.connect(process.env.MONGODB_URI!, { dbName: process.env.MONGODB_DB })

  const nonMilled = [...await nonMilledVarietySet(orgId)]
  const filter = { orgId, grainVariety: { $in: nonMilled } }
  const rows = await StockAdjustment.find(filter).select('grainVariety deltaKg reason').lean()
  const byVariety: Record<string, number> = {}
  for (const r of rows) byVariety[(r as any).grainVariety] = (byVariety[(r as any).grainVariety] ?? 0) + (r as any).deltaKg

  console.log(`Non-milled varieties (${orgId}):`, nonMilled)
  console.log(`Phantom StockAdjustment rows to remove: ${rows.length}`)
  console.table(byVariety)

  if (commit) {
    const res = await StockAdjustment.deleteMany(filter)
    console.log(`DELETED ${res.deletedCount} rows.`)
  } else {
    console.log('DRY RUN — re-run with --commit to delete.')
  }
  await mongoose.disconnect()
}
main().catch(e => { console.error(e); process.exit(1) })
```

- [ ] **Step 2: Dry-run against prod (read-only)**

Run: `cd backend && MONGODB_DB=mflow npx ts-node src/purge-phantom-flour-adjustments.ts millstory-bangalore`
Expected: lists the 7 varieties and ~11 rows (guntur 3, coriander 2, cumin 5, kashmiri 4, turmeric 3, makhana 4, Garam masala 2 — total per the audit ≈ 23 rows / ~542 kg). **Confirm the variety list matches the audit before committing.**

- [ ] **Step 3: Commit the script (do NOT run --commit yet)**

```bash
git add backend/src/purge-phantom-flour-adjustments.ts
git commit -m "chore(stock): script to purge phantom flour-pool adjustments for repack varieties"
```

- [ ] **Step 4: Run --commit against prod (after human confirms the dry-run)** — this is a data mutation; gate on explicit go-ahead.

Run: `cd backend && MONGODB_DB=mflow npx ts-node src/purge-phantom-flour-adjustments.ts millstory-bangalore --commit`

---

### Task 5: Full verification + deploy

- [ ] **Step 1: Backend tsc + focused suite**

Run: `cd backend && npx tsc --noEmit && npx ts-node --test src/test-milled-varieties.ts src/test-stock-repack-excluded.ts src/test-stock-adjust-guard.ts src/test-stock.ts src/test-stock-netting.ts src/test-packtally-flour-gate.ts`
Expected: all PASS.

- [ ] **Step 2: Frontend build (StockView derives everything from the API — no FE change expected, but verify the build)**

Run: `cd frontend && npm run build`
Expected: clean. Confirm the "Milled flour" section and the `known-varieties` datalist no longer list the 7 repack varieties (they now render only under "Repack Items Stock").

- [ ] **Step 3: Deploy** (from primary checkout, integrated main, per CLAUDE.md)

```bash
gcloud run deploy mflow-api --source backend --region asia-south1
```

- [ ] **Step 4: Post-deploy check** — load `/stock`, confirm guntur-chilli appears only under "Repack Items Stock", and that attempting a milled-flour adjustment for it 400s.

---

## Part 3 (SEPARATE — the actual GU-5 unblocker; needs physical counts)

This plan makes the books honest but does **not** put stock on hand. After it ships, guntur-chilli shows only its raw-ledger balance — which is poisoned by the phantom `GRN-GU-000` lot (−82.8) and, for other varieties, negative lots (kashmiri ×2, coriander, turmeric). To actually let GU-5 pack, reconcile the **raw** ledger to physical truth:

1. Get the physical count per variety (guntur, kashmiri, coriander, turmeric at minimum — the ones with phantom/negative lots).
2. Use the existing per-lot raw adjustment (`POST /raw-materials/:id/adjust`, or the "Adjust Repack Items Stock" form) to zero the phantom `GRN-GU-000`-style lots and correct negative lots so each material's total = physical.
3. Re-verify the pack gate: `drawableFlourKg` for a repack job = `computeOnHandByMaterial[rawId]` must be ≥ the job's `targetUnits × packSizeGrams/1000`.

This is operational data entry, not code — do it with the owner's physical numbers, not blind writes.

## Self-Review

- **Spec coverage:** ✅ computeStock exclusion (Task 2), knownVarieties + write guard (Task 3), data purge (Task 4), verification/deploy (Task 5). Garam-masala "key mismatch" was disproven during audit (ProductConfig resolves it) — no task, correctly omitted. Raw-ledger reconcile scoped out to Part 3 with rationale.
- **Placeholder scan:** test-harness plumbing (withDb/auth/seed) is flagged as "copy the sibling test verbatim" rather than invented — this is a real repo-specific unknown, not a lazy placeholder; the *contract* (assertions, error codes) is concrete.
- **Type consistency:** `computeNonMilledSet` / `nonMilledVarietySet` / `NON_MILLED_MODES` names consistent across Tasks 1–4. `error: 'variety_not_milled'` consistent in Task 3 impl + test.
