# Regression Testing + Demo Data Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make MFlow's backend test suite safe (never touches prod) and reportable (Vitest), and ship a one-command demo tenant with a believable end-to-end dataset.

**Architecture:** Three phases in one PR. Phase A introduces an in-memory test DB (`mongodb-memory-server`) plus a prod-safety guard — the foundation. Phase B migrates the 27 `&&`-chained `test-*.ts` scripts to Vitest specs that use that foundation. Phase C builds a dedicated `millstory-demo` org + Firebase login and an idempotent narrative seed.

**Tech Stack:** TypeScript, Mongoose 9, Vitest, mongodb-memory-server, Firebase Admin, Express (backend at `backend/`).

## Global Constraints

- All work is **backend only** (`backend/`). Frontend keeps `lint` + `build`; no frontend tests.
- Prod Atlas host is `mflow.3nrxnbl.mongodb.net` and prod URIs use the `mongodb+srv://` scheme. Tests must **never** connect to either.
- Demo data uses **fictional** placeholder names (Acme, Globex, …) — never real client names.
- Demo tenant orgId is exactly `millstory-demo`; all demo docs carry it. Real org `millstory-bangalore` must stay untouched.
- Follow existing seed patterns: `seed-org.ts`, `seed-users.ts`, `seed-m6-challan.ts`, `seed-qm-release-test.ts`.
- Commit after every task.

---

## File Structure

- `backend/src/db.ts` — MODIFY: add prod-safety guard to `connectDB()`.
- `backend/src/test/setup.ts` — CREATE: Vitest global setup (start in-memory mongod, connect, `afterEach` clear, teardown).
- `backend/vitest.config.ts` — CREATE: Vitest config (node env, setupFiles, include `src/**/test-*.ts`).
- `backend/package.json` — MODIFY: `test`/`test:watch` scripts, `seed:demo`/`purge:demo` scripts, devDeps.
- `backend/src/test-*.ts` (×27) — MODIFY: wrap each in `test()/describe()`, drop inline teardown.
- `backend/src/demo/seedDemo.ts` — CREATE: demo org + login + narrative seed orchestrator.
- `backend/src/demo/stageJob.ts` — CREATE: reusable helper to park a job at a named workflow step.
- `backend/src/demo/purgeDemo.ts` — CREATE: delete-everything-by-org for `millstory-demo`.

---

## PHASE A — Isolated in-memory test DB (foundation)

### Task A1: Prod-safety guard in `connectDB()`

**Files:**
- Modify: `backend/src/db.ts`
- Test: `backend/src/test-db-guard.ts` (new)

**Interfaces:**
- Produces: `connectDB()` throws if `NODE_ENV==='test'` and the target URI is a prod URI (scheme `mongodb+srv:` OR host contains `mflow.3nrxnbl.mongodb.net`). `assertNotProdUri(uri: string): void` exported for direct testing.

- [ ] **Step 1: Write the failing test** — `backend/src/test-db-guard.ts`

```typescript
import assert from 'assert'
import { assertNotProdUri } from './db'

// Guard must reject Atlas/prod URIs when running under test.
process.env.NODE_ENV = 'test'

assert.throws(() => assertNotProdUri('mongodb+srv://u:p@mflow.3nrxnbl.mongodb.net/db'),
  /refusing to connect to a production database/, 'srv + prod host rejected')
assert.throws(() => assertNotProdUri('mongodb+srv://u:p@anything.mongodb.net/db'),
  /refusing/, 'any srv scheme rejected under test')
assert.doesNotThrow(() => assertNotProdUri('mongodb://127.0.0.1:55001/test'),
  'local in-memory URI allowed')

console.log('test-db-guard: PASS')
```

- [ ] **Step 2: Run it to verify it fails**

Run: `cd backend && npx ts-node src/test-db-guard.ts`
Expected: FAIL — `assertNotProdUri` is not exported from `./db`.

- [ ] **Step 3: Implement the guard** — edit `backend/src/db.ts`

```typescript
import mongoose from 'mongoose'

let connected = false

export function assertNotProdUri(uri: string) {
  if (process.env.NODE_ENV !== 'test') return
  const isProd = uri.startsWith('mongodb+srv:') || uri.includes('mflow.3nrxnbl.mongodb.net')
  if (isProd) {
    throw new Error(`refusing to connect to a production database under NODE_ENV=test: ${uri.replace(/\/\/[^@]*@/, '//***@')}`)
  }
}

export async function connectDB() {
  if (connected) return
  const uri = process.env.MONGODB_URI!
  assertNotProdUri(uri)
  await mongoose.connect(uri)
  connected = true
  console.log('MongoDB connected')
}
```

- [ ] **Step 4: Run it to verify it passes**

Run: `cd backend && npx ts-node src/test-db-guard.ts`
Expected: `test-db-guard: PASS`

- [ ] **Step 5: Commit**

```bash
git add backend/src/db.ts backend/src/test-db-guard.ts
git commit -m "feat(test): prod-safety guard refusing Atlas URIs under NODE_ENV=test"
```

### Task A2: Vitest + in-memory mongod setup

**Files:**
- Modify: `backend/package.json` (devDeps + scripts)
- Create: `backend/vitest.config.ts`
- Create: `backend/src/test/setup.ts`

**Interfaces:**
- Produces: a Vitest environment where, before any spec, `process.env.NODE_ENV='test'` and `process.env.MONGODB_URI` point at an ephemeral in-memory mongod; `afterEach` clears all collections; the server stops after the run. Specs just call `connectDB()` and use models as usual.

- [ ] **Step 1: Install dev dependencies**

Run:
```bash
cd backend && npm install -D vitest mongodb-memory-server
```
Expected: both added under `devDependencies`.

- [ ] **Step 2: Create `backend/vitest.config.ts`**

```typescript
import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    environment: 'node',
    globals: true,
    setupFiles: ['./src/test/setup.ts'],
    include: ['src/**/test-*.ts'],
    fileParallelism: false, // shared single in-memory connection
    testTimeout: 20000,     // first run downloads the mongod binary
  },
})
```

- [ ] **Step 3: Create `backend/src/test/setup.ts`**

```typescript
import { afterAll, afterEach, beforeAll } from 'vitest'
import mongoose from 'mongoose'
import { MongoMemoryServer } from 'mongodb-memory-server'

let mongod: MongoMemoryServer

beforeAll(async () => {
  process.env.NODE_ENV = 'test'
  mongod = await MongoMemoryServer.create()
  process.env.MONGODB_URI = mongod.getUri() // mongodb://127.0.0.1:.../...
})

afterEach(async () => {
  const { collections } = mongoose.connection
  for (const key of Object.keys(collections)) {
    await collections[key].deleteMany({})
  }
})

afterAll(async () => {
  await mongoose.disconnect()
  await mongod.stop()
})
```

- [ ] **Step 4: Wire `package.json` scripts** — replace the `test` script and add `test:watch`

```json
"test": "vitest run",
"test:watch": "vitest",
```

(Keep `preflight` as `npm run check:adc && npm test`.)

- [ ] **Step 5: Smoke-test the harness** — temporary spec `backend/src/test-harness-smoke.ts`

```typescript
import { test, expect } from 'vitest'
import { connectDB } from './db'
import mongoose from 'mongoose'

test('in-memory db is reachable and not prod', async () => {
  await connectDB()
  expect(process.env.MONGODB_URI).not.toContain('mflow.3nrxnbl')
  expect(mongoose.connection.readyState).toBe(1)
})
```

- [ ] **Step 6: Run it**

Run: `cd backend && npx vitest run src/test-harness-smoke.ts`
Expected: 1 passed. (First run may pause to download the mongod binary.)

- [ ] **Step 7: Delete the smoke spec and commit**

```bash
rm backend/src/test-harness-smoke.ts
git add backend/package.json backend/package-lock.json backend/vitest.config.ts backend/src/test/setup.ts
git commit -m "feat(test): vitest + in-memory mongodb-memory-server harness"
```

---

## PHASE B — Migrate the test scripts to Vitest

Each script converts the same way. Reference conversion (apply per file):

- Remove `import 'dotenv/config'` and the top-level `await connectDB()`-only bootstrap is kept but moved inside the test (the setup file owns the connection lifecycle; calling `connectDB()` is now idempotent against the in-memory URI).
- Replace `import assert from 'assert'` usage by keeping `assert` (Node `assert` works in Vitest) OR switching to `expect`. **Keep `assert`** to minimize churn.
- Wrap the body of `main()` in `test('<name>', async () => { ... })`; delete the `main().catch(...)`/`process.exit` trailer.
- **Delete inline teardown** (`deleteMany`/`findByIdAndDelete` at the end) — the `afterEach` hook clears collections.

Group the 27 files into batches so each task ends green and reviewable.

### Task B1: Convert the pure-function tests (no DB)

**Files (Modify):** `backend/src/` — `test-gst.ts`, `test-amount-in-words.ts`, `test-shortid.ts`, `test-sku-shortlabel.ts`, `test-challan-number.ts`, `test-flags.ts`, `test-po-dedup.ts`, `test-materials.ts`, `test-sku.ts`, `test-scheduling.ts`, `test-po-recommend.ts`, `test-purge-cleanup.ts`, `test-stock.ts`

(If any of these turn out to touch the DB, move them to B2.)

- [ ] **Step 1: Convert each file** — example, `test-gst.ts`

```typescript
import { test } from 'vitest'
import assert from 'assert'
import { stateCode, gstMode, taxSplit } from './services/gst'

test('gst pure-function assertions', () => {
  assert.equal(stateCode('29AANCR7941R1Z5'), '29')
  assert.equal(stateCode(''), null)
  assert.equal(gstMode('29AAA', '29BBB'), 'intra')
  assert.equal(gstMode('07AAA', '29BBB'), 'inter')
  assert.deepEqual(taxSplit(1000, 18, 'intra'), { cgst: 90, sgst: 90, igst: 0 })
  assert.deepEqual(taxSplit(1000, 18, 'inter'), { cgst: 0, sgst: 0, igst: 180 })
})
```

Apply the same shape (wrap body in `test(...)`, drop `console.log`/`process.exit`) to the rest.

- [ ] **Step 2: Run the batch**

Run: `cd backend && npx vitest run src/test-gst.ts src/test-amount-in-words.ts src/test-shortid.ts src/test-sku-shortlabel.ts src/test-challan-number.ts src/test-flags.ts src/test-po-dedup.ts src/test-materials.ts src/test-sku.ts src/test-scheduling.ts src/test-po-recommend.ts src/test-purge-cleanup.ts src/test-stock.ts`
Expected: all converted files pass.

- [ ] **Step 3: Commit**

```bash
git add backend/src/test-*.ts
git commit -m "test: migrate pure-function tests to vitest"
```

### Task B2: Convert the DB-integration tests

**Files (Modify):** `backend/src/` — `test-startgate.ts`, `test-po-completion.ts`, `test-po-expiry.ts`, `test-po-monitor.ts`, `test-product-config-autocreate.ts`, `test-merged-snapshot.ts`, `test-user-roles.ts`, `test-company.ts`, `test-purge-isolation.ts`, `test-grn-reconcile.ts`, `test-workflow.ts`, `test-startgate.ts`

Also evaluate the three currently-unwired files — `test-db.ts`, `test-task-engine.ts`, `test-gating.ts`: convert and **include** them if they assert behavior; if they are ad-hoc debug scripts with no assertions, delete them and note it in the commit body.

- [ ] **Step 1: Convert each file** — example, `test-po-completion.ts`

```typescript
import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import PoDraft from './models/PoDraft'
import ProductionJob from './models/ProductionJob'
import { maybeCompletePo, reopenPo, startOfTodayIST } from './services/poExpiry'

const ORG = 'qa-po-completion'

test('po completes only when all active jobs dispatched', async () => {
  await connectDB()
  const future = new Date(startOfTodayIST().getTime() + 5 * 864e5)
  const mk = (status: string) => ProductionJob.create({
    orgId: ORG, product: 'P', productCategory: 'flour', qty: 1, unit: 'kg',
    deliveryDeadline: future, grainVariety: 'ragi', status: status as any, createdBy: 'qa',
  })
  const j1 = await mk('dispatched')
  const j2 = await mk('in_progress')
  const po = await PoDraft.create({ orgId: ORG, poNumber: 'QA', poExpiryDate: future, status: 'created', createdJobIds: [j1._id, j2._id], createdBy: 'qa' })

  await maybeCompletePo(ORG, String(j1._id))
  assert.equal((await PoDraft.findById(po._id))!.get('status'), 'created')

  await ProductionJob.findByIdAndUpdate(j2._id, { status: 'dispatched' })
  await maybeCompletePo(ORG, String(j2._id))
  assert.equal((await PoDraft.findById(po._id))!.get('status'), 'completed')

  await reopenPo(ORG, String(po._id), future, 'qa')
  assert.equal((await PoDraft.findById(po._id))!.get('status'), 'created')
})
// NOTE: no manual deleteMany — afterEach in src/test/setup.ts clears collections.
```

Apply the same transform to the rest: lift `main()` body into `test(...)`, keep the `connectDB()` call as the first line, delete the trailing `deleteMany`/`process.exit`/`main().catch`.

- [ ] **Step 2: Run the full suite**

Run: `cd backend && npm test`
Expected: every spec passes; the report lists each file (no `&&`-chain early-abort).

- [ ] **Step 3: Verify isolation — a thrown test leaves no residue**

Temporarily add `throw new Error('boom')` mid-test in one DB spec, run `npm test`, confirm the run reports that one failure (not an abort of the rest) and the next run is clean. Revert the throw.

- [ ] **Step 4: Commit**

```bash
git add backend/src/test-*.ts
git commit -m "test: migrate db-integration tests to vitest; teardown via afterEach"
```

### Task B3: Remove the dead `&&`-chain artifacts

- [ ] **Step 1:** Confirm `package.json` `test` script is `vitest run` (no `ts-node` chain remnant). Confirm `preflight` still works: `cd backend && npm run preflight` → `check:adc` then full vitest suite green.

- [ ] **Step 2: Commit (if any change)**

```bash
git add backend/package.json
git commit -m "chore(test): finalize vitest as the test runner"
```

---

## PHASE C — Demo org + narrative seed

### Task C1: `stageJob` helper

**Files:**
- Create: `backend/src/demo/stageJob.ts`
- Test: `backend/src/test-stage-job.ts`

**Interfaces:**
- Produces: `stageJobToStep(jobId: string, taskType: string, mode: 'ready' | 'done'): Promise<void>` — sets every task with `sequence` before the target's to `done`; sets the target task to `ready` (mode `'ready'`) or `done` (mode `'done'`). Mirrors the pattern in `seed-qm-release-test.ts:50-60`.

- [ ] **Step 1: Write the failing test** — `backend/src/test-stage-job.ts`

```typescript
import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import ProductionJob from './models/ProductionJob'
import Task from './models/Task'
import { createTasksForJob } from './services/taskEngine'
import { stageJobToStep } from './demo/stageJob'

const ORG = 'millstory-demo'

test('stageJobToStep parks a job at a named step', async () => {
  await connectDB()
  const job = await ProductionJob.create({
    orgId: ORG, product: 'Demo Atta', productCategory: 'flour', qty: 50, unit: 'kg',
    deliveryDeadline: new Date(Date.now() + 7 * 864e5), grainVariety: 'sharbati', createdBy: 'demo',
  })
  await createTasksForJob(job._id.toString(), ORG, 'flour')
  await stageJobToStep(job._id.toString(), 'qm_release_batch_code', 'ready')

  const rel = await Task.findOne({ jobId: job._id, taskType: 'qm_release_batch_code' })
  assert.equal(rel!.get('status'), 'ready', 'target step is ready')
  const earlier = await Task.find({ jobId: job._id, sequence: { $lt: rel!.get('sequence') } })
  assert.ok(earlier.every(t => t.get('status') === 'done'), 'all earlier steps done')
})
```

- [ ] **Step 2: Run to verify it fails**

Run: `cd backend && npx vitest run src/test-stage-job.ts`
Expected: FAIL — `./demo/stageJob` not found.

- [ ] **Step 3: Implement** — `backend/src/demo/stageJob.ts`

```typescript
import Task from '../models/Task'

export async function stageJobToStep(jobId: string, taskType: string, mode: 'ready' | 'done') {
  const tasks = await Task.find({ jobId })
  const target = tasks.find(t => t.get('taskType') === taskType)
  if (!target) throw new Error(`stageJobToStep: task ${taskType} not found on job ${jobId}`)
  const targetSeq = target.get('sequence') as number
  const now = new Date()
  for (const t of tasks) {
    const seq = t.get('sequence') as number
    if (seq < targetSeq) await Task.findByIdAndUpdate(t._id, { status: 'done', completedAt: now })
    else if (t._id.equals(target._id)) {
      await Task.findByIdAndUpdate(t._id,
        mode === 'done' ? { status: 'done', completedAt: now } : { status: 'ready', readyAt: now })
    }
  }
}
```

- [ ] **Step 4: Run to verify it passes**

Run: `cd backend && npx vitest run src/test-stage-job.ts`
Expected: 1 passed.

- [ ] **Step 5: Commit**

```bash
git add backend/src/demo/stageJob.ts backend/src/test-stage-job.ts
git commit -m "feat(demo): stageJobToStep helper to park jobs at a workflow step"
```

### Task C2: `purgeDemo` + script

**Files:**
- Create: `backend/src/demo/purgeDemo.ts`
- Modify: `backend/package.json` (add `purge:demo`)

**Interfaces:**
- Consumes: nothing from earlier tasks.
- Produces: `purgeDemo(): Promise<void>` — deletes every doc with `orgId: 'millstory-demo'` across all org-scoped collections; never touches other orgs. Runnable via `npm run purge:demo`.

- [ ] **Step 1: Write the failing test** — `backend/src/test-purge-demo.ts`

```typescript
import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import ProductionJob from './models/ProductionJob'
import { purgeDemo } from './demo/purgeDemo'

test('purgeDemo deletes only millstory-demo docs', async () => {
  await connectDB()
  await ProductionJob.create({ orgId: 'millstory-demo', product: 'D', productCategory: 'flour', qty: 1, unit: 'kg', deliveryDeadline: new Date(), grainVariety: 'ragi', createdBy: 'demo' })
  const keep = await ProductionJob.create({ orgId: 'millstory-bangalore', product: 'R', productCategory: 'flour', qty: 1, unit: 'kg', deliveryDeadline: new Date(), grainVariety: 'ragi', createdBy: 'real' })
  await purgeDemo()
  assert.equal(await ProductionJob.countDocuments({ orgId: 'millstory-demo' }), 0, 'demo gone')
  assert.ok(await ProductionJob.findById(keep._id), 'real org untouched')
})
```

- [ ] **Step 2: Run to verify it fails**

Run: `cd backend && npx vitest run src/test-purge-demo.ts`
Expected: FAIL — `./demo/purgeDemo` not found.

- [ ] **Step 3: Implement** — `backend/src/demo/purgeDemo.ts`

```typescript
import 'dotenv/config'
import { connectDB } from '../db'
import ProductionJob from '../models/ProductionJob'
import Task from '../models/Task'
import PoDraft from '../models/PoDraft'
import Challan from '../models/Challan'
import Organization from '../models/Organization'
import Equipment from '../models/Equipment'
import User from '../models/User'

const DEMO_ORG = 'millstory-demo'

export async function purgeDemo() {
  await Promise.all([
    ProductionJob.deleteMany({ orgId: DEMO_ORG }),
    Task.deleteMany({ orgId: DEMO_ORG }),
    PoDraft.deleteMany({ orgId: DEMO_ORG }),
    Challan.deleteMany({ orgId: DEMO_ORG }),
    Equipment.deleteMany({ orgId: DEMO_ORG }),
    User.deleteMany({ orgId: DEMO_ORG }),
    Organization.deleteMany({ slug: DEMO_ORG }),
  ])
}

if (require.main === module) {
  connectDB().then(purgeDemo).then(() => { console.log('Demo org purged.'); process.exit(0) })
    .catch(e => { console.error(e); process.exit(1) })
}
```

> If the demo seed (C4) populates additional org-scoped collections (e.g. product config, packing-materials stock, flags), add their models to this `Promise.all` so purge stays exhaustive. Cross-check against the models the seed writes.

- [ ] **Step 4: Run to verify it passes**

Run: `cd backend && npx vitest run src/test-purge-demo.ts`
Expected: 1 passed.

- [ ] **Step 5: Add the script to `package.json`**

```json
"purge:demo": "ts-node src/demo/purgeDemo.ts",
```

- [ ] **Step 6: Commit**

```bash
git add backend/src/demo/purgeDemo.ts backend/src/test-purge-demo.ts backend/package.json
git commit -m "feat(demo): purgeDemo — wipe the millstory-demo tenant by org"
```

### Task C3: Demo org + Firebase login

**Files:**
- Modify: `backend/src/demo/seedDemo.ts` (created here; seed body added in C4)

**Interfaces:**
- Produces: `seedDemoOrgAndUser(): Promise<void>` — upserts the `millstory-demo` Organization + its 10 mills (mirror `seed-org.ts`), and creates/updates one Firebase user `demo@millstory.in` (password from `DEMO_USER_PASSWORD` env, default `millstory-demo`) with claims `{ orgId: 'millstory-demo', roles: [...all roles...], role: 'admin', displayName: 'Demo User' }` and a matching `User` doc (mirror `seed-users.ts:35-37`).

- [ ] **Step 1: Create `backend/src/demo/seedDemo.ts` with the org+user function**

```typescript
import 'dotenv/config'
import { getAuth } from 'firebase-admin/auth'
import '../firebase' // ensures admin app initialized (same import the other seeds rely on)
import { connectDB } from '../db'
import Organization from '../models/Organization'
import Equipment from '../models/Equipment'
import User from '../models/User'

const DEMO_ORG = 'millstory-demo'
const DEMO_EMAIL = 'demo@millstory.in'
const DEMO_ROLES = ['admin', 'ops_manager', 'plant_manager', 'miller', 'siever', 'packer', 'quality_manager']

export async function seedDemoOrgAndUser() {
  await Organization.findOneAndUpdate(
    { slug: DEMO_ORG },
    { name: 'MillStory Demo', slug: DEMO_ORG, type: 'platform_admin',
      productCategories: ['flour', 'spice', 'mix'],
      settings: { drumVolumeLitres: 50, weeklyMaintenanceDay: 'sunday', poEmailAddress: 'demo-po@millstory.in' } },
    { upsert: true, new: true })

  for (let i = 1; i <= 10; i++) {
    await Equipment.findOneAndUpdate(
      { orgId: DEMO_ORG, machineNumber: i },
      { orgId: DEMO_ORG, name: `Mill ${i}`, machineNumber: i, type: 'stone_mill', stoneType: 'natural_granite', manufacturer: 'Millstory Custom' },
      { upsert: true })
  }

  const password = process.env.DEMO_USER_PASSWORD || 'millstory-demo'
  let uid: string
  try {
    const existing = await getAuth().getUserByEmail(DEMO_EMAIL)
    uid = existing.uid
  } catch {
    uid = (await getAuth().createUser({ email: DEMO_EMAIL, password, displayName: 'Demo User' })).uid
  }
  await getAuth().setCustomUserClaims(uid, { roles: DEMO_ROLES, role: 'admin', orgId: DEMO_ORG, displayName: 'Demo User' })
  await User.findOneAndUpdate(
    { firebaseUid: uid },
    { orgId: DEMO_ORG, firebaseUid: uid, email: DEMO_EMAIL, displayName: 'Demo User', roles: DEMO_ROLES },
    { upsert: true })
}
```

> Verify the firebase-admin init import path used by `seed-users.ts` (it calls `getAuth()` successfully) and reuse the exact same import here. Confirm the role string values against the `User` model / `seed-users.ts` enum before running.

- [ ] **Step 2: Type-check**

Run: `cd backend && npx tsc --noEmit`
Expected: no errors.

- [ ] **Step 3: Commit**

```bash
git add backend/src/demo/seedDemo.ts
git commit -m "feat(demo): millstory-demo org + multi-role demo@ login"
```

### Task C4: Narrative seed — snapshot + live jobs

**Files:**
- Modify: `backend/src/demo/seedDemo.ts` (add the dataset + orchestrator + CLI entry)
- Modify: `backend/package.json` (add `seed:demo`)

**Interfaces:**
- Consumes: `seedDemoOrgAndUser` (C3), `stageJobToStep` (C1), `purgeDemo` (C2), `createTasksForJob` (taskEngine).
- Produces: `seedDemo(): Promise<void>` — calls `purgeDemo()`, then `seedDemoOrgAndUser()`, then builds the dataset below. Idempotent (purge-first). CLI: `npm run seed:demo`.

**Dataset (all `orgId: 'millstory-demo'`, fictional names):**

- **Clients/POs:** Acme Foods (GSTIN `29AAAAA0000A1Z5`, Karnataka → intra-state CGST+SGST) and Globex Grocers (GSTIN `27BBBBB1111B1Z5`, Maharashtra → inter-state IGST). One ingested `PoDraft` each (mirror the `PoDraft.create` shape in `test-po-completion.ts`), linked to the jobs below.
- **Snapshot jobs (one per stage)** — base fields mirror `seed-m6-challan.ts:14-19` (`productCategory:'flour'`, `unit:'kg'`, `packForm:'pouch'`, `coo:'India'`, `hsn:'1101'`, `gstRate:5`, plus client + sell price). For each: `createTasksForJob(...,'flour')` then `stageJobToStep`:
  - `SH-D1` Acme · milling in progress → `stageJobToStep(id, 'miller_milling', 'ready')`
  - `SH-D2` Acme · sieving → `stageJobToStep(id, 'siever_sieve_setup', 'ready')`
  - `SH-D3` Acme · packed / at QM release → `stageJobToStep(id, 'qm_release_batch_code', 'ready')` (leave batchCode/mfgDate/expiry/mrp empty)
  - `SH-D4` Globex · fully dispatched → stage all steps `'done'`, set `status:'completed'`, then create a `Challan` for it (mirror the challan-creation path exercised by `seed-m6-challan.ts` + the challan service; include a reconciled GRN so the GRN screen shows a match). Inter-state → IGST invoice.
  - `SH-D5` Acme · flagged example for the traceability screen (set a quality flag the trace timeline renders; mirror however `seed-trace-demo.ts` creates its flag).
- **Live jobs:** `LIVE-1` (Acme) and `LIVE-2` (Globex) created with `createTasksForJob` and **no** staging — they sit at the first ready step so a demoer can advance mill→sieve→pack live.

- [ ] **Step 1: Implement `seedDemo()` orchestrator + dataset** in `seedDemo.ts`

```typescript
import ProductionJob from '../models/ProductionJob'
import PoDraft from '../models/PoDraft'
import { createTasksForJob } from '../services/taskEngine'
import { stageJobToStep } from './stageJob'
import { purgeDemo } from './purgeDemo'

const now = () => Date.now()
const deadline = () => new Date(now() + 5 * 864e5)
const base = { orgId: DEMO_ORG, productCategory: 'flour' as const, unit: 'kg' as const,
  packForm: 'pouch' as const, coo: 'India', hsn: '1101', gstRate: 5, createdBy: 'seed-demo' }

async function mkStaged(fields: Record<string, unknown>, step: string, mode: 'ready' | 'done') {
  const job = await ProductionJob.create({ ...base, ...fields, deliveryDeadline: deadline(), qty: fields.packedTotalKg ?? 100 })
  await createTasksForJob(job._id.toString(), DEMO_ORG, 'flour')
  await stageJobToStep(job._id.toString(), step, mode)
  return job
}

export async function seedDemo() {
  await connectDB()
  await purgeDemo()
  await seedDemoOrgAndUser()

  // Snapshot jobs — see the dataset spec in the plan for the full field list per job.
  const sh1 = await mkStaged({ shortId: 'SH-D1', product: 'Sharbati Atta 1kg', grainVariety: 'sharbati',
    clientName: 'Acme Foods', clientGstin: '29AAAAA0000A1Z5', clientSku: 'AC-SHA-1KG', batchCode: 'D-SHA-01',
    packSizeGrams: 1000, targetUnits: 500, unitSellPrice: 62 }, 'miller_milling', 'ready')
  const sh2 = await mkStaged({ shortId: 'SH-D2', product: 'Multigrain Atta 1kg', grainVariety: 'multigrain',
    clientName: 'Acme Foods', clientGstin: '29AAAAA0000A1Z5', clientSku: 'AC-MG-1KG', batchCode: 'D-MG-01',
    packSizeGrams: 1000, targetUnits: 300, unitSellPrice: 95 }, 'siever_sieve_setup', 'ready')
  const sh3 = await mkStaged({ shortId: 'SH-D3', product: 'Besan 500g', grainVariety: 'besan',
    clientName: 'Acme Foods', clientGstin: '29AAAAA0000A1Z5', clientSku: 'AC-BES-500',
    packSizeGrams: 500, targetUnits: 400, unitSellPrice: 48 }, 'qm_release_batch_code', 'ready')
  const sh4 = await mkStaged({ shortId: 'SH-D4', product: 'Sooji 1kg', grainVariety: 'sooji',
    clientName: 'Globex Grocers', clientGstin: '27BBBBB1111B1Z5', clientSku: 'GX-SOO-1KG', batchCode: 'D-SOO-01',
    packSizeGrams: 1000, targetUnits: 200, packedUnits: 200, packedTotalKg: 200, cartonCount: 20,
    unitSellPrice: 52, status: 'completed', dispatchState: 'dispatched' }, 'packer_pack', 'done')
  // SH-D4: create Challan + reconciled GRN — mirror seed-m6-challan + the challan service.
  // SH-D5: flagged trace example — mirror seed-trace-demo flag creation.

  // PO drafts linking the jobs (intra + inter-state).
  await PoDraft.create({ orgId: DEMO_ORG, poNumber: 'ACME-001', poExpiryDate: deadline(), status: 'created',
    createdJobIds: [sh1._id, sh2._id, sh3._id], createdBy: 'seed-demo' })
  await PoDraft.create({ orgId: DEMO_ORG, poNumber: 'GLOBEX-001', poExpiryDate: deadline(), status: 'created',
    createdJobIds: [sh4._id], createdBy: 'seed-demo' })

  // Live jobs — no staging, sit at the first ready step.
  for (const [shortId, client, gstin] of [['LIVE-1', 'Acme Foods', '29AAAAA0000A1Z5'], ['LIVE-2', 'Globex Grocers', '27BBBBB1111B1Z5']]) {
    const job = await ProductionJob.create({ ...base, shortId, product: 'Sharbati Atta 1kg', grainVariety: 'sharbati',
      clientName: client, clientGstin: gstin, packSizeGrams: 1000, targetUnits: 250, unitSellPrice: 62,
      deliveryDeadline: deadline(), qty: 250 })
    await createTasksForJob(job._id.toString(), DEMO_ORG, 'flour')
  }

  console.log('Demo seeded. Log in as demo@millstory.in / millstory-demo')
}

if (require.main === module) {
  seedDemo().then(() => process.exit(0)).catch(e => { console.error(e); process.exit(1) })
}
```

> The C4 implementer must fill the two commented gaps (SH-D4 Challan+GRN, SH-D5 flag) by following `seed-m6-challan.ts` / the challan service and `seed-trace-demo.ts`. Confirm `ProductionJob` field names (`unitSellPrice`, `packedTotalKg`, `dispatchState`, `cartonCount`) against the model before running — they are taken from `seed-m6-challan.ts` and should match.

- [ ] **Step 2: Add the script to `package.json`**

```json
"seed:demo": "ts-node src/demo/seedDemo.ts",
```

- [ ] **Step 3: Run against a scratch DB to verify idempotency** (NOT prod)

Run (point `MONGODB_URI` at a local/scratch mongod, never the Atlas prod URI):
```bash
cd backend && MONGODB_URI="mongodb://127.0.0.1:27017/mflow-demo-scratch" npx ts-node src/demo/seedDemo.ts
cd backend && MONGODB_URI="mongodb://127.0.0.1:27017/mflow-demo-scratch" npx ts-node src/demo/seedDemo.ts
```
Expected: second run produces the same counts as the first (purge-first idempotency). Then verify in the app that each screen shows content and a LIVE job can be advanced. (Firebase user creation runs against the real Firebase project — that is expected and idempotent via the getUserByEmail branch.)

- [ ] **Step 4: Commit**

```bash
git add backend/src/demo/seedDemo.ts backend/package.json
git commit -m "feat(demo): narrative seed:demo — pipeline snapshot + live jobs to walk"
```

### Task C5: Documentation

**Files:**
- Modify: `backend/README.md` (or repo `BACKLOG.md`/docs as fits) — document `npm run seed:demo` / `purge:demo`, the `demo@millstory.in` login, and the "never run seed:demo against prod" warning.

- [ ] **Step 1:** Add a short "Demo environment" section: login creds, the two commands, and that demo data lives in the `millstory-demo` org (isolated from `millstory-bangalore`).

- [ ] **Step 2: Commit**

```bash
git add backend/README.md
git commit -m "docs(demo): document seed:demo / purge:demo and the demo login"
```

---

## Self-Review Notes

- **Spec coverage:** Phase A → goals 1+2 (safety + auto-teardown) + the guard; Phase B → goal 2 (reportable runner, all-failures) + the 27-file migration incl. the 3 unwired files; Phase C → goal 3 (demo org C3, snapshot+live seed C4, lifecycle C1/C2, docs C5). All spec sections mapped.
- **Known follow-on for implementer:** C4 leaves two clearly-marked gaps (Challan+GRN for SH-D4, trace flag for SH-D5) to be filled from the named reference seeds — flagged because their exact field shapes must be read from the live models at implementation time rather than guessed here.
- **Type consistency:** `stageJobToStep(jobId, taskType, mode)` signature identical in C1 test, C1 impl, and C4 calls. `purgeDemo()` / `seedDemoOrgAndUser()` / `seedDemo()` names consistent across C2/C3/C4. `DEMO_ORG = 'millstory-demo'` constant reused.
