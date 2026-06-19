# Universal `isTest` Tag + One-Button Purge Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make the admin "Purge test data" button reliably delete *all* test data for the org (jobs + their subtree + runtime rows + tagged standalone rows) while provably never touching real data.

**Architecture:** Test rows are reached by the handle that cannot drift — job-linked rows via the set of `isTest:true` job ids (top-level or `payload.jobId`), standalone rows via an explicit `isTest` boolean. The purge/stats logic moves into a pure-Mongo service (`services/testData.ts`) so it is unit-testable exactly like the existing PO-service tests; the route becomes a thin caller and keeps the existing best-effort RTDB timer cleanup.

**Tech Stack:** Express 5 + TypeScript + Mongoose (MongoDB), React 19 + Tailwind v4 frontend, ts-node assertion tests wired into `npm test`.

**Spec:** `docs/superpowers/specs/2026-06-19-universal-istest-purge-design.md`

## Global Constraints

- Backend Mongoose models: `import mongoose from 'mongoose'` (existing convention).
- `orgId` always from `res.locals.orgId` — never from `req.body`.
- New boolean field shape (copy verbatim): `isTest: { type: Boolean, default: false, index: true }`.
- Tagged standalone collections (get the field): `PackingMaterial`, `MaterialBom`, `MaterialLedger`, `Vendor`, `StockAdjustment`. `SystemFlag` gets **no** field (purged via `payload.jobId`). `ProductionJob.isTest` already exists.
- Job-linked deletes use `jobId ∈ testJobIds`; `SystemFlag` uses `'payload.jobId' ∈ testJobIds.map(String)`; `MaterialLedger` uses `$or:[{isTest:true},{jobId:{$in:testJobIds}}]`.
- Run `npx tsc --noEmit` in `backend/` (and `frontend/` for Task 6) before every commit.
- New backend test files are wired into the `npm test` script and end with `process.exit(0)` on pass / `process.exit(1)` on throw, mirroring `test-po-completion.ts`.

---

### Task 1: `isTest` field on standalone models + `testData` service + isolation test

**Files:**
- Modify: `backend/src/models/PackingMaterial.ts`, `backend/src/models/MaterialBom.ts`, `backend/src/models/MaterialLedger.ts`, `backend/src/models/Vendor.ts`, `backend/src/models/StockAdjustment.ts`
- Create: `backend/src/services/testData.ts`
- Test: `backend/src/test-purge-isolation.ts`
- Modify: `backend/package.json` (add the test to the `test` script)

**Interfaces:**
- Produces (consumed by Task 2):
  - `export type TestDataCounts = { jobs: number; tasks: number; subLots: number; packTallies: number; materials: number; boms: number; ledgers: number; vendors: number; stockAdjustments: number; flags: number }`
  - `export async function getTestDataStats(orgId: string): Promise<TestDataCounts>`
  - `export async function purgeTestData(orgId: string): Promise<{ counts: TestDataCounts; taskIds: string[] }>`

- [ ] **Step 1: Add the `isTest` field to the five standalone models**

In each of the five model files, add this line to the schema object (alongside the other fields, before the closing `}, { timestamps: true })`):

```ts
  isTest: { type: Boolean, default: false, index: true },
```

- `PackingMaterial.ts` — add after the `createdBy` line.
- `MaterialBom.ts` — add after the `updatedBy` line.
- `MaterialLedger.ts` — add after the `createdBy` line.
- `Vendor.ts` — add after the `createdBy` line.
- `StockAdjustment.ts` — add after the `createdBy` line.

(`ProductionJob.ts` already has `isTest` — do not touch it.)

- [ ] **Step 2: Write the failing test**

Create `backend/src/test-purge-isolation.ts`:

```ts
import 'dotenv/config'
import assert from 'assert'
import { connectDB } from './db'
import ProductionJob from './models/ProductionJob'
import Task from './models/Task'
import SubLot from './models/SubLot'
import PackTally from './models/PackTally'
import PackingMaterial from './models/PackingMaterial'
import MaterialBom from './models/MaterialBom'
import MaterialLedger from './models/MaterialLedger'
import Vendor from './models/Vendor'
import StockAdjustment from './models/StockAdjustment'
import SystemFlag from './models/SystemFlag'
import { getTestDataStats, purgeTestData } from './services/testData'

const ORG = 'qa-purge'

async function wipe() {
  await Promise.all([
    ProductionJob.deleteMany({ orgId: ORG }), Task.deleteMany({ orgId: ORG }),
    SubLot.deleteMany({ orgId: ORG }), PackTally.deleteMany({ orgId: ORG }),
    PackingMaterial.deleteMany({ orgId: ORG }), MaterialBom.deleteMany({ orgId: ORG }),
    MaterialLedger.deleteMany({ orgId: ORG }), Vendor.deleteMany({ orgId: ORG }),
    StockAdjustment.deleteMany({ orgId: ORG }), SystemFlag.deleteMany({ orgId: ORG }),
  ])
}

async function main() {
  await connectDB()
  await wipe()

  // ---- TEST DATA: a test job + its subtree + standalone tagged rows ----
  const tj = await ProductionJob.create({ orgId: ORG, product: 'Ragi', productCategory: 'flour',
    qty: 1, unit: 'kg', deliveryDeadline: new Date(), grainVariety: 'ragi', createdBy: 'qa', isTest: true })
  const tjId = tj._id
  const tMat = await PackingMaterial.create({ orgId: ORG, category: 'printed_pouch', name: 'QA pouch',
    tracking: 'derived', createdBy: 'qa', isTest: true })
  await Task.create({ orgId: ORG, jobId: tjId, taskType: 'miller_setup', roleRequired: 'miller', sequence: 1 })
  await SubLot.create({ orgId: ORG, jobId: tjId, index: 1, drumCount: 2, quality: 'normal', createdBy: 'qa' })
  await PackTally.create({ orgId: ORG, jobId: tjId, taskType: 'packer_fill_pouches', count: 10, addedBy: 'qa' })
  await MaterialBom.create({ orgId: ORG, productSku: 'QA-SKU', lines: [{ materialId: tMat._id, qty: 1 }], updatedBy: 'qa', isTest: true })
  await MaterialLedger.create({ orgId: ORG, materialId: tMat._id, delta: 100, reason: 'stock_in', createdBy: 'qa', isTest: true })       // seeded opening stock → tag path
  await MaterialLedger.create({ orgId: ORG, materialId: tMat._id, delta: -10, reason: 'consumption', jobId: tjId, createdBy: 'qa' })     // runtime consumption → job-link path
  await Vendor.create({ orgId: ORG, name: 'QA Vendor', createdBy: 'qa', isTest: true })
  await StockAdjustment.create({ orgId: ORG, grainVariety: 'ragi', deltaKg: 5, reason: 'found_stock', createdBy: 'qa', isTest: true })
  await SystemFlag.create({ orgId: ORG, type: 'packing_leftover', message: 'leftover', source: 'packing', payload: { jobId: String(tjId) } })

  // ---- REAL DATA (must survive): same org, isTest:false, no test-job link ----
  const realJob = await ProductionJob.create({ orgId: ORG, product: 'Real', productCategory: 'flour',
    qty: 1, unit: 'kg', deliveryDeadline: new Date(), grainVariety: 'ragi', createdBy: 'qa' })
  await Task.create({ orgId: ORG, jobId: realJob._id, taskType: 'miller_setup', roleRequired: 'miller', sequence: 1 })
  const realMat = await PackingMaterial.create({ orgId: ORG, category: 'printed_pouch', name: 'Real pouch', tracking: 'derived', createdBy: 'qa' })
  await MaterialBom.create({ orgId: ORG, productSku: 'REAL-SKU', lines: [{ materialId: realMat._id, qty: 1 }], updatedBy: 'qa' })
  await MaterialLedger.create({ orgId: ORG, materialId: realMat._id, delta: 100, reason: 'stock_in', createdBy: 'qa' })
  await Vendor.create({ orgId: ORG, name: 'Real Vendor', createdBy: 'qa' })
  await StockAdjustment.create({ orgId: ORG, grainVariety: 'wheat', deltaKg: 5, reason: 'found_stock', createdBy: 'qa' })
  await SystemFlag.create({ orgId: ORG, type: 'rush_po', message: 'real', source: 'po_ingestion', payload: { poId: 'X' } })

  // ---- STATS reflect the test footprint ----
  const stats = await getTestDataStats(ORG)
  assert.equal(stats.jobs, 1, 'jobs')
  assert.equal(stats.tasks, 1, 'tasks')
  assert.equal(stats.subLots, 1, 'subLots')
  assert.equal(stats.packTallies, 1, 'packTallies')
  assert.equal(stats.materials, 1, 'materials')
  assert.equal(stats.boms, 1, 'boms')
  assert.equal(stats.ledgers, 2, 'ledgers (1 tagged + 1 job-linked)')
  assert.equal(stats.vendors, 1, 'vendors')
  assert.equal(stats.stockAdjustments, 1, 'stockAdjustments')
  assert.equal(stats.flags, 1, 'flags')

  // ---- PURGE ----
  const { counts, taskIds } = await purgeTestData(ORG)
  assert.equal(counts.jobs, 1, 'purged jobs')
  assert.equal(counts.ledgers, 2, 'purged ledgers')
  assert.equal(counts.flags, 1, 'purged flags')
  assert.equal(taskIds.length, 1, 'taskIds returned for timer cleanup')

  // ---- TEST DATA gone ----
  assert.equal(await ProductionJob.countDocuments({ orgId: ORG, isTest: true }), 0, 'test jobs gone')
  assert.equal(await Task.countDocuments({ orgId: ORG, jobId: tjId }), 0, 'test tasks gone')
  assert.equal(await SubLot.countDocuments({ orgId: ORG, jobId: tjId }), 0, 'sublots gone')
  assert.equal(await PackTally.countDocuments({ orgId: ORG, jobId: tjId }), 0, 'tallies gone')
  assert.equal(await MaterialLedger.countDocuments({ orgId: ORG, jobId: tjId }), 0, 'runtime ledger gone')
  assert.equal(await SystemFlag.countDocuments({ orgId: ORG, 'payload.jobId': String(tjId) }), 0, 'flags gone')

  // ---- REAL DATA survives ----
  assert.equal(await ProductionJob.countDocuments({ orgId: ORG, _id: realJob._id }), 1, 'real job survives')
  assert.equal(await Task.countDocuments({ orgId: ORG, jobId: realJob._id }), 1, 'real task survives')
  assert.equal(await PackingMaterial.countDocuments({ orgId: ORG, _id: realMat._id }), 1, 'real material survives')
  assert.equal(await MaterialBom.countDocuments({ orgId: ORG, productSku: 'REAL-SKU' }), 1, 'real bom survives')
  assert.equal(await MaterialLedger.countDocuments({ orgId: ORG, materialId: realMat._id }), 1, 'real ledger survives')
  assert.equal(await Vendor.countDocuments({ orgId: ORG, name: 'Real Vendor' }), 1, 'real vendor survives')
  assert.equal(await StockAdjustment.countDocuments({ orgId: ORG, grainVariety: 'wheat' }), 1, 'real adjustment survives')
  assert.equal(await SystemFlag.countDocuments({ orgId: ORG, type: 'rush_po' }), 1, 'real flag survives')

  await wipe()
  console.log('test-purge-isolation: PASS')
  process.exit(0)
}
main().catch(e => { console.error(e); process.exit(1) })
```

- [ ] **Step 3: Run the test to verify it fails**

Run: `cd backend && npx ts-node src/test-purge-isolation.ts`
Expected: FAIL — TypeScript/module error `Cannot find module './services/testData'` (the service does not exist yet).

- [ ] **Step 4: Implement the service**

Create `backend/src/services/testData.ts`:

```ts
import ProductionJob from '../models/ProductionJob'
import Task from '../models/Task'
import SubLot from '../models/SubLot'
import PackTally from '../models/PackTally'
import PackingMaterial from '../models/PackingMaterial'
import MaterialBom from '../models/MaterialBom'
import MaterialLedger from '../models/MaterialLedger'
import Vendor from '../models/Vendor'
import StockAdjustment from '../models/StockAdjustment'
import SystemFlag from '../models/SystemFlag'

export type TestDataCounts = {
  jobs: number; tasks: number; subLots: number; packTallies: number
  materials: number; boms: number; ledgers: number; vendors: number
  stockAdjustments: number; flags: number
}

// Ids of this org's test jobs — the spine the whole purge hangs off.
async function testJobIds(orgId: string): Promise<unknown[]> {
  return ProductionJob.find({ orgId, isTest: true }).distinct('_id')
}

export async function getTestDataStats(orgId: string): Promise<TestDataCounts> {
  const jobIds = await testJobIds(orgId)
  const jobIdStrings = jobIds.map(String)
  const ledgerFilter = { orgId, $or: [{ isTest: true }, { jobId: { $in: jobIds } }] }
  const [jobs, tasks, subLots, packTallies, materials, boms, ledgers, vendors, stockAdjustments, flags] =
    await Promise.all([
      ProductionJob.countDocuments({ orgId, isTest: true }),
      Task.countDocuments({ orgId, jobId: { $in: jobIds } }),
      SubLot.countDocuments({ orgId, jobId: { $in: jobIds } }),
      PackTally.countDocuments({ orgId, jobId: { $in: jobIds } }),
      PackingMaterial.countDocuments({ orgId, isTest: true }),
      MaterialBom.countDocuments({ orgId, isTest: true }),
      MaterialLedger.countDocuments(ledgerFilter),
      Vendor.countDocuments({ orgId, isTest: true }),
      StockAdjustment.countDocuments({ orgId, isTest: true }),
      SystemFlag.countDocuments({ orgId, 'payload.jobId': { $in: jobIdStrings } }),
    ])
  return { jobs, tasks, subLots, packTallies, materials, boms, ledgers, vendors, stockAdjustments, flags }
}

export async function purgeTestData(orgId: string): Promise<{ counts: TestDataCounts; taskIds: string[] }> {
  const jobIds = await testJobIds(orgId)
  const jobIdStrings = jobIds.map(String)

  // Capture task ids up front for the route's best-effort RTDB timer cleanup.
  const tasks = await Task.find({ orgId, jobId: { $in: jobIds } }).select('_id')
  const taskIds = tasks.map(t => String(t._id))

  // jobIds are already captured, so deletion order does not affect correctness.
  const [jobR, taskR, subLotR, tallyR, matR, bomR, ledgerR, vendorR, stockR, flagR] = await Promise.all([
    ProductionJob.deleteMany({ orgId, _id: { $in: jobIds }, isTest: true }),
    Task.deleteMany({ orgId, jobId: { $in: jobIds } }),
    SubLot.deleteMany({ orgId, jobId: { $in: jobIds } }),
    PackTally.deleteMany({ orgId, jobId: { $in: jobIds } }),
    PackingMaterial.deleteMany({ orgId, isTest: true }),
    MaterialBom.deleteMany({ orgId, isTest: true }),
    MaterialLedger.deleteMany({ orgId, $or: [{ isTest: true }, { jobId: { $in: jobIds } }] }),
    Vendor.deleteMany({ orgId, isTest: true }),
    StockAdjustment.deleteMany({ orgId, isTest: true }),
    SystemFlag.deleteMany({ orgId, 'payload.jobId': { $in: jobIdStrings } }),
  ])

  const counts: TestDataCounts = {
    jobs: jobR.deletedCount ?? 0, tasks: taskR.deletedCount ?? 0,
    subLots: subLotR.deletedCount ?? 0, packTallies: tallyR.deletedCount ?? 0,
    materials: matR.deletedCount ?? 0, boms: bomR.deletedCount ?? 0,
    ledgers: ledgerR.deletedCount ?? 0, vendors: vendorR.deletedCount ?? 0,
    stockAdjustments: stockR.deletedCount ?? 0, flags: flagR.deletedCount ?? 0,
  }
  return { counts, taskIds }
}
```

- [ ] **Step 5: Run the test to verify it passes**

Run: `cd backend && npx ts-node src/test-purge-isolation.ts`
Expected: PASS — prints `test-purge-isolation: PASS`.
(Requires a working `MONGODB_URI` in `backend/.env`; no RTDB/ADC needed — the service is pure Mongo.)

- [ ] **Step 6: Wire the test into the suite**

In `backend/package.json`, append to the end of the `test` script (after `... && ts-node src/test-company.ts`):

```
 && ts-node src/test-purge-isolation.ts
```

- [ ] **Step 7: Typecheck and commit**

```bash
cd backend && npx tsc --noEmit
git add backend/src/models/PackingMaterial.ts backend/src/models/MaterialBom.ts backend/src/models/MaterialLedger.ts backend/src/models/Vendor.ts backend/src/models/StockAdjustment.ts backend/src/services/testData.ts backend/src/test-purge-isolation.ts backend/package.json
git commit -m "feat(purge): isTest field + testData service + isolation test"
```

---

### Task 2: Route handlers call the service

**Files:**
- Modify: `backend/src/routes/admin.ts:12-53`

**Interfaces:**
- Consumes: `getTestDataStats`, `purgeTestData` from `../services/testData` (Task 1).

- [ ] **Step 1: Import the service**

At the top of `backend/src/routes/admin.ts`, add after the existing model imports:

```ts
import { getTestDataStats, purgeTestData } from '../services/testData'
```

- [ ] **Step 2: Replace the `test-data-stats` handler**

Replace the existing handler (`backend/src/routes/admin.ts:12-18`) with:

```ts
router.get('/test-data-stats', requireAuth, async (_req, res) => {
  if (!requirePlantManager(res)) return res.status(403).json({ error: 'forbidden' })
  res.json(await getTestDataStats(res.locals.orgId))
})
```

- [ ] **Step 3: Replace the `purge-test-data` handler**

Replace the existing handler (`backend/src/routes/admin.ts:31-53`) with:

```ts
router.post('/purge-test-data', requireAuth, async (_req, res) => {
  if (!requirePlantManager(res)) return res.status(403).json({ error: 'forbidden' })
  try {
    const orgId = res.locals.orgId
    // SAFETY: every delete inside is hard-filtered to isTest:true rows or children of
    // isTest:true jobs — real data can never be deleted here. See services/testData.ts.
    const { counts, taskIds } = await purgeTestData(orgId)
    res.json(counts)

    // Best-effort RTDB timer cleanup AFTER responding — time-bounded so a broken/slow
    // RTDB (e.g. expired ADC credentials) can never hang or fail the purge.
    void cleanupTaskTimers(orgId, taskIds)
  } catch (err) {
    console.error('[purge]', err)
    res.status(400).json({ error: 'purge_failed' })
  }
})
```

- [ ] **Step 4: Remove now-unused imports**

Run: `cd backend && grep -nE "ProductionJob|Task\b" src/routes/admin.ts`
If `ProductionJob` and/or `Task` are no longer referenced anywhere in the file, delete their import lines (`import ProductionJob from '../models/ProductionJob'`, `import Task from '../models/Task'`). Leave any import that still has a reference.

- [ ] **Step 5: Typecheck and commit**

```bash
cd backend && npx tsc --noEmit
git add backend/src/routes/admin.ts
git commit -m "refactor(purge): admin routes delegate to testData service"
```

---

### Task 3: Test seeds tag their standalone rows

**Files:**
- Modify: `backend/src/seed-pm-test.ts` (Vendor ~45, PackingMaterial ~55, MaterialLedger rows ~73, MaterialBom ~82)
- Modify: `backend/src/seed-batchcode-test.ts` (PackingMaterial ~30, MaterialLedger ~42, MaterialBom ~75)
- Modify: `backend/src/seed-stock-test-data.ts` (StockAdjustment ~123)

**Interfaces:** none (data-only changes).

- [ ] **Step 1: Tag `seed-pm-test.ts` standalone writes**

Vendor `$setOnInsert` — add `isTest: true`:

```ts
    { $setOnInsert: { address: 'Peenya Industrial Area, Bengaluru', gstin: '29ABCDE1234F1Z5',
      contact: 'orders@packpro.example · 98860 11223', active: true, createdBy: BY, isTest: true } },
```

PackingMaterial `$setOnInsert` — add `isTest: true`:

```ts
        }, $setOnInsert: { createdBy: BY, isTest: true } },
```

MaterialLedger `stockRows` — add `isTest: true` to each row:

```ts
  const stockRows = MATERIALS.filter(m => m.startOnHand > 0).map(m => ({
    orgId: ORG, materialId: idByKey[m.key], delta: m.startOnHand,
    reason: 'stock_in', note: 'seed-pm initial stock', createdBy: BY, isTest: true,
  }))
```

MaterialBom `$set` — add `isTest: true`:

```ts
    { $set: { lines: bomLines, updatedBy: BY, isTest: true } },
```

- [ ] **Step 2: Tag `seed-batchcode-test.ts` standalone writes**

PackingMaterial `$setOnInsert` (in the `material()` helper) — add `isTest: true`:

```ts
      $setOnInsert: {
        orgId: ORG, name, category, tracking, unit: 'pieces',
        parLevel: 500, amberThreshold: 200, redThreshold: 100, orderMultiple: 100,
        active: true, createdBy: BY, isTest: true,
      },
```

MaterialLedger `.create` — add `isTest: true`:

```ts
    await MaterialLedger.create({
      orgId: ORG, materialId: m._id, delta: opts.stock, reason: 'stock_in',
      note: 'seed opening stock', createdBy: BY, isTest: true,
    })
```

MaterialBom `$set` (in `jobAtBatchcode`) — add `isTest: true`:

```ts
    { $set: { lines: bomLines.map(l => ({ materialId: l.materialId, qty: l.qty, isDefault: true })), updatedBy: BY, isTest: true } },
```

- [ ] **Step 3: Tag `seed-stock-test-data.ts` StockAdjustment**

```ts
  await StockAdjustment.create({
    orgId: ORG, grainVariety: 'sharbati', deltaKg: 60,
    reason: 'outsourced_receipt', source: 'outsourced', createdBy: 'seed-stock', isTest: true,
  })
```

- [ ] **Step 4: Typecheck and verify tags present**

```bash
cd backend && npx tsc --noEmit
grep -c "isTest: true" src/seed-pm-test.ts src/seed-batchcode-test.ts src/seed-stock-test-data.ts
```
Expected: `tsc` clean; `seed-pm-test.ts` ≥ 5 hits, `seed-batchcode-test.ts` ≥ 4 hits, `seed-stock-test-data.ts` ≥ 2 hits (job row already had one in each).

- [ ] **Step 5: Commit**

```bash
git add backend/src/seed-pm-test.ts backend/src/seed-batchcode-test.ts backend/src/seed-stock-test-data.ts
git commit -m "feat(purge): test seeds tag standalone rows with isTest"
```

---

### Task 4: Admin UI shows the full test-data footprint

**Files:**
- Modify: `frontend/src/admin/SystemAdminPage.tsx` (stats state ~17, render ~89, confirm copy ~95)

**Interfaces:**
- Consumes: `GET /admin/test-data-stats` now returns the `TestDataCounts` shape (Task 1/2); `POST /admin/purge-test-data` returns the same shape.

- [ ] **Step 1: Widen the stats state type**

Change the `stats` state declaration (`frontend/src/admin/SystemAdminPage.tsx:17`) from:

```ts
  const [stats, setStats] = useState<{ jobs: number; tasks: number } | null>(null)
```

to:

```ts
  type TestDataCounts = {
    jobs: number; tasks: number; subLots: number; packTallies: number
    materials: number; boms: number; ledgers: number; vendors: number
    stockAdjustments: number; flags: number
  }
  const [stats, setStats] = useState<TestDataCounts | null>(null)
```

- [ ] **Step 2: Show the breakdown in the purge card**

Replace the description line (`frontend/src/admin/SystemAdminPage.tsx:89`):

```tsx
        <p className="text-xs text-gray-600 mt-1">Deletes only test jobs ({stats?.jobs ?? '…'} jobs · {stats?.tasks ?? '…'} tasks) and their timers. Real data is never touched.</p>
```

with:

```tsx
        <p className="text-xs text-gray-600 mt-1">
          Deletes all test data ({stats?.jobs ?? '…'} jobs · {stats?.tasks ?? '…'} tasks · {stats?.materials ?? '…'} materials · {stats?.boms ?? '…'} BOMs · {stats?.ledgers ?? '…'} ledger · {stats?.vendors ?? '…'} vendors · {stats?.stockAdjustments ?? '…'} stock adj · {stats?.flags ?? '…'} flags) and their timers. Real data is never touched.
        </p>
```

- [ ] **Step 3: Typecheck and commit**

```bash
cd frontend && npx tsc --noEmit
git add frontend/src/admin/SystemAdminPage.tsx
git commit -m "feat(purge): admin UI shows full test-data footprint"
```

---

### Task 5: One-time legacy cleanup + convention docs

**Files:**
- Create (temporary): `backend/src/clear-legacy-test-data.ts`
- Modify: `CLAUDE.md` (Seeding Scripts section)

**Interfaces:** none.

- [ ] **Step 1: Write the one-time cleanup script**

Create `backend/src/clear-legacy-test-data.ts`. It deletes pre-`isTest` standalone seed rows for the real org by their legacy `createdBy` markers (so it cannot touch hand-created real reference data), plus orphan `packing_leftover` flags:

```ts
import 'dotenv/config'
import { connectDB } from './db'
import PackingMaterial from './models/PackingMaterial'
import MaterialBom from './models/MaterialBom'
import MaterialLedger from './models/MaterialLedger'
import Vendor from './models/Vendor'
import StockAdjustment from './models/StockAdjustment'
import SystemFlag from './models/SystemFlag'

// ONE-TIME: clear standalone clutter left by seed runs BEFORE the isTest tag existed.
// Scoped to known seed markers so real hand-created rows are never touched.
// Run once, confirm output, then delete this file.  cd backend && npx ts-node src/clear-legacy-test-data.ts
const ORG = 'millstory-bangalore'
const SEED_BY = ['seed-pm', 'seed-script', 'seed-stock', 'seed-job']

async function main() {
  await connectDB()
  const bySeed = { orgId: ORG, createdBy: { $in: SEED_BY } }
  const r = await Promise.all([
    PackingMaterial.deleteMany(bySeed),
    MaterialBom.deleteMany({ orgId: ORG, updatedBy: { $in: SEED_BY } }),
    MaterialLedger.deleteMany(bySeed),
    Vendor.deleteMany(bySeed),
    StockAdjustment.deleteMany(bySeed),
    SystemFlag.deleteMany({ orgId: ORG, type: 'packing_leftover' }),
  ])
  console.log('cleared:', {
    materials: r[0].deletedCount, boms: r[1].deletedCount, ledgers: r[2].deletedCount,
    vendors: r[3].deletedCount, stockAdjustments: r[4].deletedCount, leftoverFlags: r[5].deletedCount,
  })
  process.exit(0)
}
main().catch(e => { console.error(e); process.exit(1) })
```

- [ ] **Step 2: Typecheck**

Run: `cd backend && npx tsc --noEmit`
Expected: clean.

- [ ] **Step 3: Run it once (needs ADC + live DB)**

Run: `cd backend && npx ts-node src/clear-legacy-test-data.ts`
Expected: prints a `cleared: {...}` line with the deleted counts. (If ADC is stale, re-auth per CLAUDE.md: `gcloud auth application-default login`.)

- [ ] **Step 4: Delete the throwaway script**

```bash
cd ~/code/mflow && git rm -f backend/src/clear-legacy-test-data.ts 2>/dev/null || rm -f backend/src/clear-legacy-test-data.ts
```
(The file was never committed; `rm` is sufficient.)

- [ ] **Step 5: Add the convention note to CLAUDE.md**

In `CLAUDE.md`, under the `## Seeding Scripts (backend/src/)` section, add this line at the end of the bullet list:

```markdown
- **Test-data convention:** any seed that creates *test* data must set `isTest: true` on every standalone row it writes (`PackingMaterial`, `MaterialBom`, `MaterialLedger`, `Vendor`, `StockAdjustment`). Job rows already set `isTest`; job-children and `SystemFlag` are purged via the test-job ids. The admin "Purge test data" button (`services/testData.ts`) relies on this — untagged standalone rows will not be swept.
```

- [ ] **Step 6: Commit**

```bash
cd ~/code/mflow && git add CLAUDE.md
git commit -m "docs(purge): isTest seed convention in CLAUDE.md"
```

---

### Task 6: Full-suite verification

**Files:** none (verification only).

- [ ] **Step 1: Backend typecheck**

Run: `cd backend && npx tsc --noEmit`
Expected: no output (clean).

- [ ] **Step 2: Frontend typecheck**

Run: `cd frontend && npx tsc --noEmit`
Expected: no output (clean).

- [ ] **Step 3: Run the full backend test suite**

Run: `cd backend && npm test`
Expected: every test prints its PASS line, ending with `test-purge-isolation: PASS`, exit code 0.
(Needs `MONGODB_URI`; the purge-isolation test is pure Mongo. If `check:adc` is part of your normal `preflight`, ADC must be valid for that — `npm test` itself does not need RTDB.)

- [ ] **Step 4: Update BACKLOG.md**

In `docs/superpowers/BACKLOG.md`, mark the universal-`isTest`/one-button-purge item shipped (add it as a shipped line dated 2026-06-19 if not already tracked), matching the file's existing format.

- [ ] **Step 5: Commit**

```bash
cd ~/code/mflow && git add docs/superpowers/BACKLOG.md
git commit -m "chore(purge): mark universal isTest purge shipped"
```

---

## Self-Review

**Spec coverage:**
- Models — `isTest` on five standalone models → Task 1 Step 1. ✅
- Seeds tag standalone rows → Task 3. ✅
- Purge route order (jobs spine → children → standalone → ledger dual-path → flags by payload → respond → timer cleanup) → Task 1 (service) + Task 2 (route). ✅
- `test-data-stats` reports all categories → Task 1 (`getTestDataStats`) + Task 4 (UI). ✅
- Existing legacy clutter one-time script → Task 5. ✅
- Frontend display → Task 4. ✅
- Tests: standalone gone, job-children gone, runtime rows gone (ledger + flag), real data survives → Task 1 Step 2. ✅
- `ProductionConfig`/provisioning excluded → not touched anywhere. ✅

**Placeholder scan:** No TBD/TODO; every code step shows full code; every run step shows expected output. ✅

**Type consistency:** `TestDataCounts` keys (`jobs, tasks, subLots, packTallies, materials, boms, ledgers, vendors, stockAdjustments, flags`) are identical across the service (Task 1), the test assertions (Task 1), and the frontend type (Task 4). `getTestDataStats`/`purgeTestData` signatures match between Task 1 (produced) and Task 2 (consumed). `purgeTestData` returns `{ counts, taskIds }`; the route uses both. ✅
