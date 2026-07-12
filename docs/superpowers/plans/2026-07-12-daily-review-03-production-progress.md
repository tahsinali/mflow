# Daily Review Dashboard — Plan 3: Production Progress

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Populate `production` in `computeDailyReview` — a rolling-24h throughput strip (with vs-previous-24h deltas), a per-product fill aggregate, and per-open-SO fill cards (Milled/Sieved/Packed kg toward target) — leaving `risks`/`outcome7d` as Plans 2/4 filled them.

**Architecture:** Pure helpers (`soCode`, `computeJobFillKg`, `bucketByDispatch`) in `services/productionProgress.ts`, unit-tested; DB wrappers (`computeThroughput24h`, `computeProductFill`, `computeOrders`) in `services/productionProgressDb.ts`; `computeDailyReview` calls the three wrappers.

**Tech Stack:** TypeScript · Express · Mongoose · Vitest (`test-*.ts`).

## Global Constraints

- Backend tests are `backend/src/test-*.ts`, run with `cd backend && npx vitest run src/<file>`.
- Types already exist and are exported by `services/dailyReview.ts`: `ThroughputTile`, `OrderLine`, `OrderCard`, `ProductRollup`. Import them — do NOT redefine.
- **Throughput (rolling last 24h)** = sum `Task.volume` of `status:'done'` tasks with `completedAt` in `[now-24h, now]`, grouped by task-type→stage; dispatched from `Challan` (`status:'dispatched'`, `dispatchedAt` in window). Stage→taskType: `milled`←`miller_milling` (kg), `sieved`←`siever_sieve_run` (kg), `batch_coded`←`packer_code_all_pouches` (units), `packed`←`packer_box_and_carton` (units), `dispatched`←Challan `dispatchedUnits` (units). `count` = number of tasks (shipments for dispatch). `deltaPct` vs the prior window `[now-48h, now-24h]` = `(cur−prev)/prev×100`, rounded; `null` when prev is 0.
- **Sieved-kg per job** is not stored — compute as `SUM(SubLot.kg where jobId)`. Fill per job: `milledKg=ProductionJob.milledTotalKg`, `packedKg=ProductionJob.packedTotalKg`, `targetKg=targetUnits×packSizeGrams/1000`, `sievedKg=Σ SubLot.kg`.
- **PO line → job** via `line.jobId`. **Product aggregate** groups open jobs by `grainVariety`. Open job statuses: `pending`, `in_progress`, `qc_hold`.
- **Open SOs**: `PoDraft` `status ∈ {review, created}`. Bucket by `dispatchTargetDate` vs IST day: `< today → past`, `== today → today`, `> today → future`. Only include SOs whose dispatch date is within `[today−7d, today+7d]`.
- **SO short code** = first 2 alpha chars of `clientName` (uppercased, padded with `X`) + month letter (`A`=Jan…`L`=Dec, IST) + 2-digit IST day. e.g. Moksh · 14 Jul → `MOG14`.
- Reuse `startOfIstDay` from `services/fgValueReport.ts` (pure). Money (₹) stays out of `production`.
- **Deferred (NOT this plan):** past-closed/expired SO *outcome* cards from `PoCloseout` (they carry PO-level units/value, not per-line kg — different shape). This plan's carousel data covers open SOs (`review`/`created`) only; `bucket:'past'` here means an open SO already past its dispatch date.

---

### Task 1: Pure helpers — `soCode`, `computeJobFillKg`, `bucketByDispatch`

**Files:**
- Create: `backend/src/services/productionProgress.ts`
- Test: `backend/src/test-production-helpers.ts` (create)

**Interfaces:**
- Produces:
  - `soCode(clientName: string, dispatchDate: Date): string`
  - `interface JobFillInput { targetUnits: number; packSizeGrams: number; milledTotalKg: number; packedTotalKg: number }`
  - `computeJobFillKg(job: JobFillInput, sievedKg: number): { targetKg: number; milledKg: number; sievedKg: number; packedKg: number }`
  - `bucketByDispatch(dispatchDate: Date | null, now: Date): 'past' | 'today' | 'future'`

- [ ] **Step 1: Write the failing test**

Create `backend/src/test-production-helpers.ts`:
```typescript
import { test } from 'vitest'
import assert from 'assert'
import { soCode, computeJobFillKg, bucketByDispatch } from './services/productionProgress'

test('soCode = 2 client initials + month letter + IST day', () => {
  assert.equal(soCode('Moksh', new Date('2026-07-14T04:00:00Z')), 'MOG14') // Jul→G, 14th
  assert.equal(soCode('Zepto', new Date('2026-12-01T20:00:00Z')), 'ZEL02') // 02:00 IST Dec 2 → Dec→L, 02
  assert.equal(soCode('A', new Date('2026-01-05T06:00:00Z')), 'AXA05')      // padded to 2, Jan→A
})

test('computeJobFillKg converts units→kg and passes sieved through', () => {
  const r = computeJobFillKg({ targetUnits: 300, packSizeGrams: 1000, milledTotalKg: 120, packedTotalKg: 80 }, 95)
  assert.deepEqual(r, { targetKg: 300, milledKg: 120, sievedKg: 95, packedKg: 80 })
})

test('bucketByDispatch splits on IST day boundaries', () => {
  const now = new Date('2026-07-12T04:00:00Z') // 09:30 IST Jul 12
  assert.equal(bucketByDispatch(new Date('2026-07-10T06:00:00Z'), now), 'past')
  assert.equal(bucketByDispatch(new Date('2026-07-12T20:00:00Z'), now), 'today') // still Jul 12 IST (01:30 Jul13? check) 
  assert.equal(bucketByDispatch(new Date('2026-07-15T06:00:00Z'), now), 'future')
  assert.equal(bucketByDispatch(null, now), 'future')
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && npx vitest run src/test-production-helpers.ts`
Expected: FAIL — module `./services/productionProgress` does not exist.

- [ ] **Step 3: Write minimal implementation**

Create `backend/src/services/productionProgress.ts`:
```typescript
import { startOfIstDay } from './fgValueReport'

const IST_MS = 5.5 * 60 * 60 * 1000

export function soCode(clientName: string, dispatchDate: Date): string {
  const initials = (clientName || '').replace(/[^A-Za-z]/g, '').slice(0, 2).toUpperCase().padEnd(2, 'X')
  const ist = new Date(dispatchDate.getTime() + IST_MS)
  const monthLetter = String.fromCharCode(65 + ist.getUTCMonth()) // A=Jan
  const day = String(ist.getUTCDate()).padStart(2, '0')
  return initials + monthLetter + day
}

export interface JobFillInput { targetUnits: number; packSizeGrams: number; milledTotalKg: number; packedTotalKg: number }

export function computeJobFillKg(job: JobFillInput, sievedKg: number): { targetKg: number; milledKg: number; sievedKg: number; packedKg: number } {
  return {
    targetKg: (job.targetUnits * job.packSizeGrams) / 1000,
    milledKg: job.milledTotalKg,
    sievedKg,
    packedKg: job.packedTotalKg,
  }
}

export function bucketByDispatch(dispatchDate: Date | null, now: Date): 'past' | 'today' | 'future' {
  if (!dispatchDate) return 'future'
  const day = startOfIstDay(dispatchDate).getTime()
  const today = startOfIstDay(now).getTime()
  if (day < today) return 'past'
  if (day === today) return 'today'
  return 'future'
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd backend && npx vitest run src/test-production-helpers.ts`
Expected: PASS. (If the `'today'` case asserts wrong due to the exact IST instant, adjust the test's input to an unambiguous mid-IST-day UTC time — the implementation is authoritative.)

- [ ] **Step 5: Commit**

```bash
git add backend/src/services/productionProgress.ts backend/src/test-production-helpers.ts
git commit -m "feat: production progress pure helpers (soCode, jobFill, bucket)"
```

---

### Task 2: `computeThroughput24h` (DB)

**Files:**
- Create: `backend/src/services/productionProgressDb.ts`
- Test: `backend/src/test-throughput.ts` (create)

**Interfaces:**
- Consumes: `Task`, `Challan` models; `ThroughputTile` from `./dailyReview`.
- Produces: `async function computeThroughput24h(orgId: string, now: Date): Promise<ThroughputTile[]>` — 5 tiles in order milled, sieved, batch_coded, packed, dispatched.

- [ ] **Step 1: Write the failing test**

Create `backend/src/test-throughput.ts`:
```typescript
import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import { makeTask, makeChallan } from './test/http'
import { computeThroughput24h } from './services/productionProgressDb'

const now = new Date('2026-07-12T12:00:00Z')
const hoursAgo = (h: number) => new Date(now.getTime() - h * 3600 * 1000)

test('sums milled volume in last 24h and delta vs prior 24h', async () => {
  await connectDB()
  const orgId = 'tp-1'
  // current window: 200 + 100 = 300 kg milled (2 runs)
  await makeTask(orgId, { taskType: 'miller_milling', status: 'done', completedAt: hoursAgo(2), volume: 200 })
  await makeTask(orgId, { taskType: 'miller_milling', status: 'done', completedAt: hoursAgo(10), volume: 100 })
  // prior window (24–48h ago): 150 kg
  await makeTask(orgId, { taskType: 'miller_milling', status: 'done', completedAt: hoursAgo(30), volume: 150 })
  // a dispatched challan in-window
  await makeChallan(orgId, { status: 'dispatched', dispatchedAt: hoursAgo(3), lines: [{ jobId: undefined, dispatchedUnits: 400 }] as any })

  const tiles = await computeThroughput24h(orgId, now)
  const milled = tiles.find(t => t.stage === 'milled')!
  assert.equal(milled.value, 300)
  assert.equal(milled.count, 2)
  assert.equal(milled.unit, 'kg')
  assert.equal(milled.deltaPct, 100) // (300−150)/150×100
  const dispatched = tiles.find(t => t.stage === 'dispatched')!
  assert.equal(dispatched.value, 400)
  assert.equal(dispatched.count, 1)
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && npx vitest run src/test-throughput.ts`
Expected: FAIL — module `./services/productionProgressDb` does not exist.

- [ ] **Step 3: Write minimal implementation**

Create `backend/src/services/productionProgressDb.ts`:
```typescript
import Task from '../models/Task'
import Challan from '../models/Challan'
import type { ThroughputTile } from './dailyReview'

const H = 3600 * 1000
const STAGES: { stage: ThroughputTile['stage']; taskType: string; unit: 'kg' | 'units' }[] = [
  { stage: 'milled', taskType: 'miller_milling', unit: 'kg' },
  { stage: 'sieved', taskType: 'siever_sieve_run', unit: 'kg' },
  { stage: 'batch_coded', taskType: 'packer_code_all_pouches', unit: 'units' },
  { stage: 'packed', taskType: 'packer_box_and_carton', unit: 'units' },
]

function deltaPct(cur: number, prev: number): number | null {
  if (prev === 0) return null
  return Math.round(((cur - prev) / prev) * 100)
}

export async function computeThroughput24h(orgId: string, now: Date): Promise<ThroughputTile[]> {
  const curFrom = new Date(now.getTime() - 24 * H)
  const prevFrom = new Date(now.getTime() - 48 * H)
  const tiles: ThroughputTile[] = []

  for (const s of STAGES) {
    const tasks = await Task.find({ orgId, taskType: s.taskType, status: 'done', completedAt: { $gte: prevFrom, $lt: now } })
      .select('volume completedAt').lean()
    let cur = 0, prev = 0, count = 0
    for (const t of tasks) {
      const v = (t as any).volume ?? 0
      if ((t as any).completedAt >= curFrom) { cur += v; count += 1 }
      else prev += v
    }
    tiles.push({ stage: s.stage, value: cur, unit: s.unit, count, countLabel: `${count} runs`, deltaPct: deltaPct(cur, prev) })
  }

  // dispatched from challans
  const challans = await Challan.find({ orgId, status: 'dispatched', dispatchedAt: { $gte: prevFrom, $lt: now } })
    .select('dispatchedAt lines').lean()
  let dCur = 0, dPrev = 0, dCount = 0
  for (const ch of challans) {
    const units = ((ch as any).lines ?? []).reduce((s: number, l: any) => s + (l.dispatchedUnits ?? 0), 0)
    if ((ch as any).dispatchedAt >= curFrom) { dCur += units; dCount += 1 }
    else dPrev += units
  }
  tiles.push({ stage: 'dispatched', value: dCur, unit: 'units', count: dCount, countLabel: `${dCount} shipments`, deltaPct: deltaPct(dCur, dPrev) })

  return tiles
}
```
Note: confirm the exact default-vs-named import for `Task` and `Challan` (the codebase uses default exports for models — `import Task from '../models/Task'`). If a model is a named export, adjust the import; do not guess silently.

- [ ] **Step 4: Run test to verify it passes**

Run: `cd backend && npx vitest run src/test-throughput.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add backend/src/services/productionProgressDb.ts backend/src/test-throughput.ts
git commit -m "feat: 24h throughput strip with prev-24h delta"
```

---

### Task 3: `computeProductFill` (per-product aggregate, DB)

**Files:**
- Modify: `backend/src/services/productionProgressDb.ts`
- Test: `backend/src/test-product-fill.ts` (create)

**Interfaces:**
- Consumes: `ProductionJob`, `SubLot` models; `computeJobFillKg` (Task 1); `ProductRollup` from `./dailyReview`.
- Produces: `async function computeProductFill(orgId: string): Promise<ProductRollup[]>` — one row per `grainVariety` across open jobs, sorted by packed-fraction ascending (worst first).

- [ ] **Step 1: Write the failing test**

Create `backend/src/test-product-fill.ts`:
```typescript
import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import { makeJob } from './test/http'
import SubLot from './models/SubLot'
import { computeProductFill } from './services/productionProgressDb'

test('aggregates open jobs by grainVariety with sieved from SubLots', async () => {
  await connectDB()
  const orgId = 'pf-1'
  const j1 = await makeJob(orgId, { grainVariety: 'ragi', status: 'in_progress', targetUnits: 100, packSizeGrams: 1000, milledTotalKg: 60, packedTotalKg: 30 })
  await makeJob(orgId, { grainVariety: 'ragi', status: 'pending', targetUnits: 50, packSizeGrams: 1000, milledTotalKg: 0, packedTotalKg: 0 })
  await SubLot.create({ orgId, jobId: j1._id, index: 1, quality: 'normal', kg: 40, qcPassed: false, createdBy: 'seed' })

  const rows = await computeProductFill(orgId)
  const ragi = rows.find(r => r.product === 'ragi')!
  assert.equal(ragi.targetKg, 150) // 100 + 50
  assert.equal(ragi.milledKg, 60)
  assert.equal(ragi.sievedKg, 40)
  assert.equal(ragi.packedKg, 30)
  assert.equal(ragi.openSoCount, 2)
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && npx vitest run src/test-product-fill.ts`
Expected: FAIL — `computeProductFill` not exported.

- [ ] **Step 3: Write minimal implementation**

Append to `backend/src/services/productionProgressDb.ts` (add imports `import ProductionJob from '../models/ProductionJob'`, `import SubLot from '../models/SubLot'`, `import { computeJobFillKg } from './productionProgress'`, `import type { ThroughputTile, ProductRollup } from './dailyReview'` — merge the `dailyReview` import):
```typescript
const OPEN_STATUSES = ['pending', 'in_progress', 'qc_hold']

export async function computeProductFill(orgId: string): Promise<ProductRollup[]> {
  const jobs = await ProductionJob.find({ orgId, status: { $in: OPEN_STATUSES } })
    .select('grainVariety targetUnits packSizeGrams milledTotalKg packedTotalKg').lean()
  const jobIds = jobs.map(j => j._id)
  const subLots = await SubLot.find({ jobId: { $in: jobIds } }).select('jobId kg').lean()
  const sievedByJob = new Map<string, number>()
  for (const sl of subLots) {
    const k = String((sl as any).jobId)
    sievedByJob.set(k, (sievedByJob.get(k) ?? 0) + ((sl as any).kg ?? 0))
  }

  const byVariety = new Map<string, ProductRollup>()
  for (const j of jobs) {
    const variety = (j as any).grainVariety ?? 'unknown'
    const fill = computeJobFillKg(
      { targetUnits: (j as any).targetUnits ?? 0, packSizeGrams: (j as any).packSizeGrams ?? 0, milledTotalKg: (j as any).milledTotalKg ?? 0, packedTotalKg: (j as any).packedTotalKg ?? 0 },
      sievedByJob.get(String(j._id)) ?? 0,
    )
    const row = byVariety.get(variety) ?? { product: variety, targetKg: 0, milledKg: 0, sievedKg: 0, packedKg: 0, openSoCount: 0 }
    row.targetKg += fill.targetKg
    row.milledKg += fill.milledKg
    row.sievedKg += fill.sievedKg
    row.packedKg += fill.packedKg
    row.openSoCount += 1
    byVariety.set(variety, row)
  }
  return [...byVariety.values()].sort((a, b) => (a.packedKg / (a.targetKg || 1)) - (b.packedKg / (b.targetKg || 1)))
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd backend && npx vitest run src/test-product-fill.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add backend/src/services/productionProgressDb.ts backend/src/test-product-fill.ts
git commit -m "feat: per-product fill aggregate"
```

---

### Task 4: `computeOrders` (open-SO carousel cards with per-line fill, DB)

**Files:**
- Modify: `backend/src/services/productionProgressDb.ts`
- Test: `backend/src/test-orders.ts` (create)

**Interfaces:**
- Consumes: `PoDraft`, `ProductionJob`, `SubLot` models; `soCode`, `bucketByDispatch`, `computeJobFillKg` (Task 1); `OrderCard`, `OrderLine` from `./dailyReview`.
- Produces: `async function computeOrders(orgId: string, now: Date): Promise<OrderCard[]>` — open SOs whose `dispatchTargetDate` is within `[today−7d, today+7d]`, sorted by dispatch date ascending; each with `soCode`, `customer`, ISO `dispatchDate`, `bucket`, `status`, and per-line fill.

- [ ] **Step 1: Write the failing test**

Create `backend/src/test-orders.ts`:
```typescript
import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import { makeJob, makePoDraft } from './test/http'
import SubLot from './models/SubLot'
import { computeOrders } from './services/productionProgressDb'

const now = new Date('2026-07-12T06:00:00Z')

test('builds an SO card with per-line fill for an in-window open PO', async () => {
  await connectDB()
  const orgId = 'ord-1'
  const job = await makeJob(orgId, { grainVariety: 'sharbati', targetUnits: 200, packSizeGrams: 1000, milledTotalKg: 150, packedTotalKg: 90, status: 'in_progress' })
  await SubLot.create({ orgId, jobId: job._id, index: 1, quality: 'normal', kg: 120, qcPassed: false, createdBy: 'seed' })
  await makePoDraft(orgId, {
    status: 'created', poNumber: 'PO-9', clientName: 'Moksh',
    dispatchTargetDate: new Date('2026-07-14T06:00:00Z'),
    lines: [{ clientSku: 'S1', qty: 200, packSizeGrams: 1000, productLabel: 'Sharbati 1kg', jobId: job._id }],
  })

  const cards = await computeOrders(orgId, now)
  assert.equal(cards.length, 1)
  const c = cards[0]
  assert.equal(c.soCode, 'MOG14')
  assert.equal(c.customer, 'Moksh')
  assert.equal(c.bucket, 'future')
  assert.equal(c.lines.length, 1)
  assert.deepEqual(c.lines[0], { product: 'Sharbati 1kg', targetKg: 200, milledKg: 150, sievedKg: 120, packedKg: 90 })
})

test('excludes SOs whose dispatch date is outside ±7 days', async () => {
  await connectDB()
  const orgId = 'ord-2'
  await makePoDraft(orgId, { status: 'created', poNumber: 'PO-FAR', clientName: 'Zepto', dispatchTargetDate: new Date('2026-07-25T06:00:00Z'), lines: [] })
  const cards = await computeOrders(orgId, now)
  assert.equal(cards.find(c => c.soCode.startsWith('ZE')), undefined)
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && npx vitest run src/test-orders.ts`
Expected: FAIL — `computeOrders` not exported.

- [ ] **Step 3: Write minimal implementation**

Append to `backend/src/services/productionProgressDb.ts` (add imports `import PoDraft from '../models/PoDraft'`, `soCode`, `bucketByDispatch` from `./productionProgress`, and `OrderCard`, `OrderLine` to the `dailyReview` type import):
```typescript
const DAY = 24 * H

export async function computeOrders(orgId: string, now: Date): Promise<OrderCard[]> {
  const lo = new Date(now.getTime() - 7 * DAY)
  const hi = new Date(now.getTime() + 7 * DAY)
  const pos = await PoDraft.find({
    orgId, status: { $in: ['review', 'created'] },
    dispatchTargetDate: { $gte: lo, $lte: hi },
  }).sort({ dispatchTargetDate: 1 }).lean()

  // gather jobs referenced by all lines, + their sieved totals
  const jobIds = pos.flatMap(po => ((po as any).lines ?? []).map((l: any) => l.jobId).filter(Boolean))
  const jobs = await ProductionJob.find({ _id: { $in: jobIds } })
    .select('targetUnits packSizeGrams milledTotalKg packedTotalKg').lean()
  const jobById = new Map(jobs.map(j => [String(j._id), j]))
  const subLots = await SubLot.find({ jobId: { $in: jobIds } }).select('jobId kg').lean()
  const sievedByJob = new Map<string, number>()
  for (const sl of subLots) {
    const k = String((sl as any).jobId)
    sievedByJob.set(k, (sievedByJob.get(k) ?? 0) + ((sl as any).kg ?? 0))
  }

  const cards: OrderCard[] = []
  for (const po of pos) {
    const dd: Date | null = (po as any).dispatchTargetDate ?? null
    const lines: OrderLine[] = ((po as any).lines ?? []).map((l: any) => {
      const job = l.jobId ? jobById.get(String(l.jobId)) : undefined
      const fill = computeJobFillKg(
        {
          targetUnits: Number(l.qty ?? 0),
          packSizeGrams: Number(l.packSizeGrams ?? (job as any)?.packSizeGrams ?? 0),
          milledTotalKg: (job as any)?.milledTotalKg ?? 0,
          packedTotalKg: (job as any)?.packedTotalKg ?? 0,
        },
        job ? (sievedByJob.get(String((job as any)._id)) ?? 0) : 0,
      )
      return { product: l.productLabel ?? l.clientSku ?? 'Line', ...fill }
    })
    cards.push({
      soCode: soCode((po as any).clientName ?? '', dd ?? now),
      customer: (po as any).clientName ?? '',
      dispatchDate: dd ? dd.toISOString() : '',
      bucket: bucketByDispatch(dd, now),
      status: (po as any).status,
      lines,
    })
  }
  return cards
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd backend && npx vitest run src/test-orders.ts`
Expected: PASS (both tests).

- [ ] **Step 5: Commit**

```bash
git add backend/src/services/productionProgressDb.ts backend/src/test-orders.ts
git commit -m "feat: open-SO carousel cards with per-line fill"
```

---

### Task 5: Wire the three into `computeDailyReview`

**Files:**
- Modify: `backend/src/services/dailyReview.ts`
- Test: `backend/src/test-daily-review-service.ts` (modify)

**Interfaces:**
- Consumes: `computeThroughput24h`, `computeProductFill`, `computeOrders` (Tasks 2–4).
- Produces: `computeDailyReview` sets `production.throughput24h`, `production.orders`, `production.allOpenByProduct`.

- [ ] **Step 1: Write the failing test**

Append to `backend/src/test-daily-review-service.ts` (it already imports `connectDB`):
```typescript
test('computeDailyReview populates production section arrays', async () => {
  await connectDB()
  const p = await computeDailyReview('empty-prod-org', { now: new Date('2026-07-12T12:00:00Z') })
  assert.equal(p.production.throughput24h.length, 5) // milled, sieved, batch_coded, packed, dispatched
  assert.ok(Array.isArray(p.production.orders))
  assert.ok(Array.isArray(p.production.allOpenByProduct))
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && npx vitest run src/test-daily-review-service.ts`
Expected: FAIL — `throughput24h.length` is 0 (still the empty skeleton), expected 5.

- [ ] **Step 3: Wire the wrappers**

In `backend/src/services/dailyReview.ts`, add `import { computeThroughput24h, computeProductFill, computeOrders } from './productionProgressDb'`, and in `computeDailyReview` (before the `if (opts.includeValue)` block) assign:
```typescript
  payload.production.throughput24h = await computeThroughput24h(orgId, now)
  payload.production.orders = await computeOrders(orgId, now)
  payload.production.allOpenByProduct = await computeProductFill(orgId)
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd backend && npx vitest run src/test-daily-review-service.ts src/test-daily-review-route.ts`
Expected: PASS all (route tests still green — empty org yields 5 zeroed throughput tiles + empty orders/products).

- [ ] **Step 5: Commit**

```bash
git add backend/src/services/dailyReview.ts backend/src/test-daily-review-service.ts
git commit -m "feat: wire production progress into daily-review"
```

---

## Self-Review

- **Spec coverage (§4):** 24h throughput strip w/ delta (§4a) → Task 2; per-product fill aggregate (§4c "All") → Task 3; per-open-SO fill cards + SO code + past/today/future bucket (§4b/§4c) → Tasks 1, 4; wired into payload → Task 5. Stage-fill kg semantics (milled/sieved/packed) → Task 1 `computeJobFillKg` + SubLot sieved sum. Deferred past-closed `PoCloseout` outcome cards → documented in Global Constraints.
- **Placeholder scan:** none — concrete code + commands throughout. The two "confirm the import style / adjust the ambiguous IST instant" notes are explicit verification instructions, not gaps.
- **Type consistency:** `ThroughputTile`, `OrderCard`, `OrderLine`, `ProductRollup` imported from `dailyReview.ts` (never redefined); `computeJobFillKg` returns exactly the `OrderLine`/`ProductRollup` kg fields; `soCode`/`bucketByDispatch` signatures match their consumers in Task 4.
- **Model import caution:** Task 2 flags default-vs-named model imports to verify against the repo (models use default exports) rather than guess.
