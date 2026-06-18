# PO Expiry + Lifecycle Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Auto-expire past-due POs (and cascade-halt their unfinished jobs/tasks), let managers see expired POs with a "left behind" summary and reopen them with a new expiry date.

**Architecture:** A `poExpiry` service holds the state machine — an idempotent `sweepExpiredPos` (eligibility + cascade with status snapshots) and `reopenPo` (the exact inverse). The sweep runs on backend startup + a daily interval and is also exposed as an endpoint. A read-only `summarizeLeftBehind` derives reusable produced-kg / stranded packed units from existing primitives. A manager-only frontend page lists expired POs and offers reopen.

**Tech Stack:** TypeScript, Express, Mongoose (backend); React + Tailwind v4 (frontend). Tests are standalone `ts-node` scripts chained in `backend/package.json`'s `test` script.

## Global Constraints

- New status value is the string `expired`, added to `PoDraft.status`, `ProductionJob.status`, and `Task.status` (no renames of existing values).
- Snapshot fields: `ProductionJob.statusBeforeExpiry` (String), `Task.statusBeforeExpiry` (String), `PoDraft.expiredAt` (Date). Set on expiry, cleared on reopen.
- Expiry eligibility (ALL must hold): PO `status ∈ {review, created}`; `poExpiryDate` strictly before start-of-today in **IST**; AND it still has unfinished work — a `review` PO with no jobs, OR a `created` PO with ≥1 job not in `{completed, dispatched, cancelled}`.
- Cascade: jobs in `{pending, in_progress, qc_hold}` → `expired`; tasks in `{locked, ready, in_progress, blocked}` → `expired`. `completed`/`dispatched`/`cancelled` jobs and `done` tasks are untouched. PO→jobs link is `PoDraft.createdJobIds`.
- Produced flour/sub-lots are NEVER modified by expiry (pool reuse is automatic via existing `computeStock`).
- Reopen requires a new `poExpiryDate` that is today (IST) or later; reject a past date with `400`.
- View roles (GET expired): `plant_manager`, `ops_manager`, `supervisor`. Mutating roles (sweep, reopen): `plant_manager`, `ops_manager` only.
- The sweep + reopen are idempotent / exact-inverse; the sweep must be safe to run repeatedly.
- Backend verify: `cd backend && npx tsc --noEmit`. Frontend verify: `cd frontend && npx tsc -b` (NOT `--noEmit`). Test suite: `cd backend && npm test`. All backend commands run from `backend/` (the `.env` with `MONGODB_URI` lives there).
- ts-node backend is not hot-reloaded; verification for backend tasks is via the test script + tsc, not a running server.

---

### Task 1: Models + `poExpiry` service (sweep, reopen, IST helper) + tests

**Files:**
- Modify: `backend/src/models/ProductionJob.ts`
- Modify: `backend/src/models/Task.ts`
- Modify: `backend/src/models/PoDraft.ts`
- Create: `backend/src/services/poExpiry.ts`
- Create: `backend/src/test-po-expiry.ts`
- Modify: `backend/package.json` (append the new test to the `test` script)

**Interfaces:**
- Consumes: `PoDraft`, `ProductionJob`, `Task` models; `connectDB` from `./db`.
- Produces:
  - `startOfTodayIST(now?: Date): Date` — the UTC instant of 00:00 IST for the IST calendar day containing `now`.
  - `sweepExpiredPos(orgId?: string, now?: Date): Promise<{ expiredPoIds: string[] }>` — expires all eligible POs (all orgs if `orgId` omitted); returns the PO ids expired *this run*. Idempotent.
  - `reopenPo(orgId: string, poId: string, newExpiryDate: Date, byUid: string, now?: Date): Promise<any>` — restores an expired PO + its snapshotted jobs/tasks; sets the new expiry date. Throws `Error('not_found')`, `Error('not_expired')`, or `Error('invalid_expiry_date')`.

- [ ] **Step 1: Add `expired` + snapshot to ProductionJob**

In `backend/src/models/ProductionJob.ts`, edit the `status` enum and add the snapshot field right after the status block:

```typescript
  status: {
    type: String,
    enum: ['pending', 'in_progress', 'qc_hold', 'completed', 'dispatched', 'cancelled', 'expired'],
    default: 'pending'
  },
  statusBeforeExpiry: { type: String },   // set on PO expiry, cleared on reopen
```

(Keep the existing `default` and surrounding lines; only add `'expired'` to the enum array and insert the `statusBeforeExpiry` line after the status block's closing `},`.)

- [ ] **Step 2: Add `expired` + snapshot to Task**

In `backend/src/models/Task.ts`, edit the `status` enum and add the snapshot field after the status block:

```typescript
  status: {
    type: String,
    enum: ['locked', 'ready', 'in_progress', 'done', 'blocked', 'expired'],
    default: 'locked'
  },
  statusBeforeExpiry: { type: String },   // set on PO expiry, cleared on reopen
```

- [ ] **Step 3: Add `expired` + `expiredAt` to PoDraft**

In `backend/src/models/PoDraft.ts`, edit the `status` enum and add `expiredAt` right after it:

```typescript
  status: { type: String, enum: ['review', 'created', 'discarded', 'expired'], default: 'review' },
  expiredAt: { type: Date },   // set on expiry, cleared on reopen
```

- [ ] **Step 4: Write the failing test**

Create `backend/src/test-po-expiry.ts`:

```typescript
import 'dotenv/config'
import assert from 'assert'
import { connectDB } from './db'
import PoDraft from './models/PoDraft'
import ProductionJob from './models/ProductionJob'
import Task from './models/Task'
import { startOfTodayIST, sweepExpiredPos, reopenPo } from './services/poExpiry'

const ORG = 'qa-po-expiry'   // synthetic org; cleaned up below

async function reset() {
  await Promise.all([
    PoDraft.deleteMany({ orgId: ORG }),
    ProductionJob.deleteMany({ orgId: ORG }),
    Task.deleteMany({ orgId: ORG }),
  ])
}

// Build a PO with one job + one open task + one done task. Returns ids.
async function makePo(opts: { expiryDaysFromNow: number; jobStatus: string; poStatus?: string }) {
  const expiry = new Date(startOfTodayIST().getTime() + opts.expiryDaysFromNow * 864e5)
  const job = await ProductionJob.create({
    orgId: ORG, product: 'Test', productCategory: 'flour', qty: 10, unit: 'kg',
    deliveryDeadline: expiry, grainVariety: 'sharbati', status: opts.jobStatus, createdBy: 'qa',
  })
  const openTask = await Task.create({ orgId: ORG, jobId: job._id, taskType: 't_open', roleRequired: 'miller', status: 'ready', sequence: 1 })
  const doneTask = await Task.create({ orgId: ORG, jobId: job._id, taskType: 't_done', roleRequired: 'miller', status: 'done', sequence: 2 })
  const po = await PoDraft.create({
    orgId: ORG, poNumber: 'QA-PO', poExpiryDate: expiry, status: opts.poStatus ?? 'created',
    createdJobIds: [job._id], createdBy: 'qa',
  })
  return { poId: String(po._id), jobId: String(job._id), openTaskId: String(openTask._id), doneTaskId: String(doneTask._id) }
}

async function main() {
  await connectDB()
  await reset()

  // IST helper: start-of-today is at or before now, and "today" expiry is NOT past.
  const sot = startOfTodayIST()
  assert.ok(sot.getTime() <= Date.now(), 'start-of-today IST should be <= now')

  // A) past-due (expiry yesterday) + unfinished in_progress job → expired + cascade
  const a = await makePo({ expiryDaysFromNow: -1, jobStatus: 'in_progress' })
  // B) past-due but all jobs completed → NOT expired
  const b = await makePo({ expiryDaysFromNow: -1, jobStatus: 'completed' })
  // C) due today (IST) → NOT yet expired
  const c = await makePo({ expiryDaysFromNow: 0, jobStatus: 'in_progress' })

  const r1 = await sweepExpiredPos(ORG)
  assert.deepEqual(r1.expiredPoIds.sort(), [a.poId].sort(), 'only the past-due unfinished PO expires')

  const poA = await PoDraft.findById(a.poId)
  assert.equal(poA!.get('status'), 'expired')
  assert.ok(poA!.get('expiredAt'))
  const jobA = await ProductionJob.findById(a.jobId)
  assert.equal(jobA!.get('status'), 'expired')
  assert.equal(jobA!.get('statusBeforeExpiry'), 'in_progress')
  const openA = await Task.findById(a.openTaskId)
  assert.equal(openA!.get('status'), 'expired')
  assert.equal(openA!.get('statusBeforeExpiry'), 'ready')
  const doneA = await Task.findById(a.doneTaskId)
  assert.equal(doneA!.get('status'), 'done', 'done task untouched')

  assert.equal((await PoDraft.findById(b.poId))!.get('status'), 'created', 'all-completed PO not expired')
  assert.equal((await PoDraft.findById(c.poId))!.get('status'), 'created', 'due-today PO not expired')

  // Idempotency: second sweep expires nothing new.
  const r2 = await sweepExpiredPos(ORG)
  assert.deepEqual(r2.expiredPoIds, [], 'second sweep is a no-op')

  // Reopen restores exact prior state and requires a future date.
  await assert.rejects(reopenPo(ORG, a.poId, new Date(startOfTodayIST().getTime() - 864e5), 'qa'), /invalid_expiry_date/)
  const newDate = new Date(startOfTodayIST().getTime() + 7 * 864e5)
  await reopenPo(ORG, a.poId, newDate, 'qa')
  const poA2 = await PoDraft.findById(a.poId)
  assert.equal(poA2!.get('status'), 'created')
  assert.equal(poA2!.get('expiredAt'), null)
  assert.equal((await ProductionJob.findById(a.jobId))!.get('status'), 'in_progress')
  assert.equal((await ProductionJob.findById(a.jobId))!.get('statusBeforeExpiry'), null)
  assert.equal((await Task.findById(a.openTaskId))!.get('status'), 'ready')

  // Reopen on a non-expired PO throws.
  await assert.rejects(reopenPo(ORG, b.poId, newDate, 'qa'), /not_expired/)

  await reset()
  console.log('test-po-expiry: PASS')
  process.exit(0)
}
main().catch(e => { console.error(e); process.exit(1) })
```

- [ ] **Step 5: Run the test to verify it fails**

Run: `cd /Users/tahsinali/code/mflow/backend && npx ts-node src/test-po-expiry.ts`
Expected: FAIL — `./services/poExpiry` has no exported members (TS compile error: "Cannot find module './services/poExpiry'").

- [ ] **Step 6: Implement `poExpiry.ts`**

Create `backend/src/services/poExpiry.ts`:

```typescript
import PoDraft from '../models/PoDraft'
import ProductionJob from '../models/ProductionJob'
import Task from '../models/Task'

const HALTABLE_JOB = ['pending', 'in_progress', 'qc_hold']
const HALTABLE_TASK = ['locked', 'ready', 'in_progress', 'blocked']
const UNFINISHED_JOB = ['pending', 'in_progress', 'qc_hold']   // not completed/dispatched/cancelled

// 00:00 IST (UTC+5:30) for the IST calendar day containing `now`, returned as a UTC Date.
export function startOfTodayIST(now: Date = new Date()): Date {
  const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000
  const ist = new Date(now.getTime() + IST_OFFSET_MS)
  const istMidnight = Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate())
  return new Date(istMidnight - IST_OFFSET_MS)
}

// Expire every eligible PO for the org (all orgs if omitted). Idempotent.
export async function sweepExpiredPos(orgId?: string, now: Date = new Date()): Promise<{ expiredPoIds: string[] }> {
  const threshold = startOfTodayIST(now)
  const filter: Record<string, unknown> = {
    status: { $in: ['review', 'created'] },
    poExpiryDate: { $lt: threshold },
  }
  if (orgId) filter.orgId = orgId
  const candidates = await PoDraft.find(filter)

  const expiredPoIds: string[] = []
  for (const po of candidates) {
    const jobIds = (po.get('createdJobIds') as any[]) ?? []
    const jobs = jobIds.length ? await ProductionJob.find({ _id: { $in: jobIds } }) : []
    // Eligibility rule 3: must still have unfinished work (or be a review PO with no jobs).
    const hasUnfinished = jobs.some(j => UNFINISHED_JOB.includes(j.get('status') as string))
    if (jobs.length > 0 && !hasUnfinished) continue

    for (const job of jobs) {
      if (HALTABLE_JOB.includes(job.get('status') as string)) {
        job.set('statusBeforeExpiry', job.get('status'))
        job.set('status', 'expired')
        await job.save()
        await Task.updateMany(
          { jobId: job._id, status: { $in: HALTABLE_TASK } },
          [{ $set: { statusBeforeExpiry: '$status', status: 'expired' } }],
        )
      }
    }
    po.set('expiredAt', now)
    po.set('status', 'expired')
    await po.save()
    expiredPoIds.push(String(po._id))
  }
  return { expiredPoIds }
}

// Exact inverse of the expiry cascade. Requires a new expiry date today (IST) or later.
export async function reopenPo(
  orgId: string, poId: string, newExpiryDate: Date, byUid: string, now: Date = new Date(),
): Promise<any> {
  const po = await PoDraft.findOne({ _id: poId, orgId })
  if (!po) throw new Error('not_found')
  if (po.get('status') !== 'expired') throw new Error('not_expired')
  if (!(newExpiryDate instanceof Date) || isNaN(newExpiryDate.getTime()) || newExpiryDate < startOfTodayIST(now)) {
    throw new Error('invalid_expiry_date')
  }

  const jobIds = (po.get('createdJobIds') as any[]) ?? []
  const jobs = jobIds.length ? await ProductionJob.find({ _id: { $in: jobIds }, status: 'expired' }) : []
  for (const job of jobs) {
    const prior = job.get('statusBeforeExpiry') as string | undefined
    if (prior) { job.set('status', prior); job.set('statusBeforeExpiry', undefined); await job.save() }
    const tasks = await Task.find({ jobId: job._id, status: 'expired' })
    for (const t of tasks) {
      const tp = t.get('statusBeforeExpiry') as string | undefined
      if (tp) { t.set('status', tp); t.set('statusBeforeExpiry', undefined); await t.save() }
    }
  }
  po.set('poExpiryDate', newExpiryDate)
  po.set('expiredAt', undefined)
  po.set('status', jobIds.length ? 'created' : 'review')
  po.set('updatedBy', byUid)   // best-effort attribution; ignored if schema lacks the field
  await po.save()
  return po
}
```

Note: the `Task.updateMany([{ $set: { statusBeforeExpiry: '$status', ... } }])` form uses an aggregation-pipeline update so each task captures its own prior status in one query.

- [ ] **Step 7: Run the test to verify it passes**

Run: `cd /Users/tahsinali/code/mflow/backend && npx ts-node src/test-po-expiry.ts`
Expected: PASS — prints `test-po-expiry: PASS`.

- [ ] **Step 8: Wire the test into `npm test`**

In `backend/package.json`, append to the end of the `test` script value:

```
 && ts-node src/test-po-expiry.ts
```

- [ ] **Step 9: Typecheck + full suite**

Run: `cd /Users/tahsinali/code/mflow/backend && npx tsc --noEmit && npm test`
Expected: tsc clean; all test scripts pass (existing + the new one).

- [ ] **Step 10: Commit**

```bash
git add backend/src/models/ProductionJob.ts backend/src/models/Task.ts backend/src/models/PoDraft.ts backend/src/services/poExpiry.ts backend/src/test-po-expiry.ts backend/package.json
git commit -m "feat(po-expiry): sweep + reopen service, expired status + snapshots

Co-Authored-By: Claude Opus 4.8 <noreply@anthropic.com>"
```

---

### Task 2: Routes (sweep / expired-list / reopen) + startup interval + left-behind summary

**Files:**
- Modify: `backend/src/routes/po.ts`
- Modify: `backend/src/index.ts`
- Modify: `backend/src/services/poExpiry.ts` (add `summarizeLeftBehind`)

**Interfaces:**
- Consumes: `sweepExpiredPos`, `reopenPo` from Task 1.
- Produces:
  - `summarizeLeftBehind(orgId: string, po: any): Promise<{ producedKg: number; strandedPackedUnits: number; jobs: Array<{ jobId: string; variety: string | null; statusBeforeExpiry: string | null; haltedTaskCount: number }> }>` — read-only, derived from `SubLot` (produced) + `PackTally` (packed) + `ProductConfig` (kgPerDrum).
  - Routes: `POST /api/po/sweep-expired`, `GET /api/po/expired`, `POST /api/po/:id/reopen`.

- [ ] **Step 1: Add `summarizeLeftBehind` to `poExpiry.ts`**

At the top of `backend/src/services/poExpiry.ts`, add imports next to the existing ones:

```typescript
import SubLot from '../models/SubLot'
import PackTally from '../models/PackTally'
import ProductConfig from '../models/ProductConfig'
```

Then append the function at the end of the file:

```typescript
// Read-only: what an expired PO left behind that is reusable — produced kg (now in the
// variety pool) and stranded packed units — plus a per-job halted summary.
export async function summarizeLeftBehind(orgId: string, po: any): Promise<{
  producedKg: number; strandedPackedUnits: number;
  jobs: Array<{ jobId: string; variety: string | null; statusBeforeExpiry: string | null; haltedTaskCount: number }>
}> {
  const jobIds = (po.get('createdJobIds') as any[]) ?? []
  const [jobs, kgConfigs] = await Promise.all([
    ProductionJob.find({ _id: { $in: jobIds } }),
    ProductConfig.find({ orgId }).select('productKey kgPerDrum'),
  ])
  const kgPerDrum = new Map(kgConfigs.map(c => [c.get('productKey') as string, c.get('kgPerDrum') as number]))

  let producedKg = 0
  let strandedPackedUnits = 0
  const jobSummaries = []
  for (const job of jobs) {
    const variety = (job.get('grainVariety') as string | null) ?? null
    const [subs, fills, haltedTaskCount] = await Promise.all([
      SubLot.find({ jobId: job._id }).select('drumCount'),
      PackTally.find({ jobId: job._id, taskType: 'packer_fill_pouches' }).select('count'),
      Task.countDocuments({ jobId: job._id, status: 'expired' }),
    ])
    const drums = subs.reduce((s, sl) => s + (sl.get('drumCount') as number), 0)
    producedKg += drums * (variety ? (kgPerDrum.get(variety) ?? 0) : 0)
    strandedPackedUnits += fills.reduce((s, f) => s + (f.get('count') as number), 0)
    jobSummaries.push({
      jobId: String(job._id), variety,
      statusBeforeExpiry: (job.get('statusBeforeExpiry') as string | null) ?? null,
      haltedTaskCount,
    })
  }
  return { producedKg: Math.round(producedKg), strandedPackedUnits, jobs: jobSummaries }
}
```

- [ ] **Step 2: Add the three routes to `po.ts`**

In `backend/src/routes/po.ts`, extend the service import and add a view-roles constant near the existing `MANAGER_ROLES`:

```typescript
import { determineLine, ensureProductConfig } from '../services/skuDetermination'
import { sweepExpiredPos, reopenPo, summarizeLeftBehind } from '../services/poExpiry'
```

```typescript
const MANAGER_ROLES = ['plant_manager', 'ops_manager']
const VIEW_ROLES = ['plant_manager', 'ops_manager', 'supervisor']
```

Then add these three handlers. **Placement matters — Express matches in definition order:** `GET /expired` MUST be registered **before** the existing `GET /:id` handler (`po.ts:117`), otherwise `/:id` captures `"expired"` as an id and the list route is unreachable. Put `POST /sweep-expired` and `GET /expired` immediately before `GET /:id`; `POST /:id/reopen` can sit with the other `/:id/...` handlers (no bare `POST /:id` route exists to shadow `/sweep-expired`, but keeping the literal routes up top is the safe convention):

```typescript
// Run the expiry sweep for this org (idempotent). Future Cloud Scheduler can call this too.
router.post('/sweep-expired', requireAuth, async (req, res) => {
  if (!MANAGER_ROLES.includes(res.locals.role)) return res.status(403).json({ error: 'forbidden' })
  const { expiredPoIds } = await sweepExpiredPos(res.locals.orgId)
  res.json({ expired: expiredPoIds.length, expiredPoIds })
})

// Expired POs for the manager view, each with a "left behind" reuse summary.
router.get('/expired', requireAuth, async (req, res) => {
  if (!VIEW_ROLES.includes(res.locals.role)) return res.status(403).json({ error: 'forbidden' })
  const pos = await PoDraft.find({ orgId: res.locals.orgId, status: 'expired' }).sort({ expiredAt: -1 })
  const out = await Promise.all(pos.map(async po => ({
    _id: String(po._id), poNumber: po.get('poNumber'), clientName: po.get('clientName'),
    poExpiryDate: po.get('poExpiryDate'), expiredAt: po.get('expiredAt'),
    ...(await summarizeLeftBehind(res.locals.orgId, po)),
  })))
  res.json(out)
})

// Reopen an expired PO with a new (today-or-later) expiry date; restores halted jobs/tasks.
router.post('/:id/reopen', requireAuth, async (req, res) => {
  if (!MANAGER_ROLES.includes(res.locals.role)) return res.status(403).json({ error: 'forbidden' })
  const raw = req.body?.poExpiryDate
  const newDate = raw ? new Date(raw) : new Date(NaN)
  try {
    const po = await reopenPo(res.locals.orgId, req.params.id, newDate, res.locals.uid)
    res.json(po)
  } catch (err) {
    const code = err instanceof Error ? err.message : 'reopen_failed'
    const httpStatus = code === 'not_found' ? 404 : code === 'not_expired' ? 409 : 400
    if (httpStatus === 400 && code !== 'invalid_expiry_date') console.error('[po reopen]', err)
    res.status(httpStatus).json({ error: code })
  }
})
```

- [ ] **Step 3: Run the sweep on startup + daily interval**

In `backend/src/index.ts`, add the import near the other imports:

```typescript
import { sweepExpiredPos } from './services/poExpiry'
```

Replace the `connectDB().then(...)` block at the bottom with:

```typescript
const PORT = process.env.PORT || 4000
connectDB().then(() => {
  app.listen(PORT, () => console.log(`Server running on port ${PORT}`))
  // Expire past-due POs on boot, then once a day. (Serverless backend later: replace with
  // a scheduled function calling POST /api/po/sweep-expired.)
  const runSweep = () => sweepExpiredPos().catch(e => console.error('[po sweep]', e))
  runSweep()
  setInterval(runSweep, 24 * 60 * 60 * 1000)
})
```

- [ ] **Step 4: Typecheck + suite**

Run: `cd /Users/tahsinali/code/mflow/backend && npx tsc --noEmit && npm test`
Expected: tsc clean; all test scripts pass. (Route + startup wiring is glue verified by tsc + the existing suite; the service logic is covered by Task 1's test. `SubLot`/`PackTally`/`ProductConfig` are existing models — confirm the import paths compile.)

- [ ] **Step 5: Commit**

```bash
git add backend/src/routes/po.ts backend/src/index.ts backend/src/services/poExpiry.ts
git commit -m "feat(po-expiry): sweep/expired/reopen routes, startup sweep, left-behind summary

Co-Authored-By: Claude Opus 4.8 <noreply@anthropic.com>"
```

---

### Task 3: Expired POs manager page + admin link

**Files:**
- Create: `frontend/src/po/ExpiredPosPage.tsx`
- Modify: `frontend/src/App.tsx`
- Modify: `frontend/src/admin/SystemAdminPage.tsx`

**Interfaces:**
- Consumes: `GET /api/po/expired` (array shape from Task 2) and `POST /api/po/:id/reopen` (`{ poExpiryDate }`).
- Produces: route `/po/expired`; an admin nav link.

- [ ] **Step 1: Create the page**

Create `frontend/src/po/ExpiredPosPage.tsx`:

```tsx
import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { apiGet, apiPost } from '../api/client'
import { useAuth } from '../auth/AuthContext'

interface JobSummary { jobId: string; variety: string | null; statusBeforeExpiry: string | null; haltedTaskCount: number }
interface ExpiredPo {
  _id: string; poNumber?: string; clientName?: string; poExpiryDate?: string; expiredAt?: string
  producedKg: number; strandedPackedUnits: number; jobs: JobSummary[]
}

const dateVal = (d?: string) => (d ? d.slice(0, 10) : '')
const todayStr = () => new Date().toISOString().slice(0, 10)

export default function ExpiredPosPage() {
  const nav = useNavigate()
  const { user } = useAuth()
  const canReopen = user?.role === 'plant_manager' || user?.role === 'ops_manager'
  const [items, setItems] = useState<ExpiredPo[]>([])
  const [reopening, setReopening] = useState<string | null>(null)
  const [newDate, setNewDate] = useState<Record<string, string>>({})
  const [busy, setBusy] = useState<string | null>(null)
  const [err, setErr] = useState<string | null>(null)

  const load = async () => setItems(await apiGet<ExpiredPo[]>('/po/expired'))
  useEffect(() => { load() }, [])

  const reopen = async (id: string) => {
    const d = newDate[id]
    if (!d || d < todayStr()) { setErr('Pick a new expiry date today or later.'); return }
    setBusy(id); setErr(null)
    try {
      await apiPost(`/po/${id}/reopen`, { poExpiryDate: d }); setReopening(null); await load()
    } catch {
      setErr("Couldn't reopen — pick a future date and check the backend connection.")
    } finally { setBusy(null) }
  }

  return (
    <div className="min-h-screen bg-gray-50 p-4 max-w-md mx-auto space-y-3">
      <div className="flex justify-between items-baseline">
        <h1 className="font-semibold text-gray-900">Expired POs</h1>
        <button onClick={() => nav('/admin')} className="text-sm text-gray-500">← Admin</button>
      </div>
      {err && <p className="text-xs text-red-600">{err}</p>}
      {items.length === 0 && <p className="text-sm text-gray-400">No expired POs.</p>}

      {items.map(po => (
        <div key={po._id} className="bg-white rounded-lg p-3 shadow-sm border-l-4 border-l-red-400 space-y-1">
          <div className="flex justify-between items-baseline">
            <p className="font-medium text-gray-900 text-sm">{po.poNumber || '(no PO#)'}</p>
            <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-red-100 text-red-700">EXPIRED</span>
          </div>
          <p className="text-xs text-gray-400">{po.clientName} · expiry {dateVal(po.poExpiryDate)} · expired {dateVal(po.expiredAt)}</p>
          <p className="text-xs text-gray-600">Left behind: <b>{po.producedKg} kg</b> flour (now in pool) · <b>{po.strandedPackedUnits}</b> packed units</p>
          <ul className="text-[11px] text-gray-500">
            {po.jobs.map(j => (
              <li key={j.jobId}>{j.variety ?? '—'} · was {j.statusBeforeExpiry ?? 'n/a'} · {j.haltedTaskCount} tasks halted</li>
            ))}
          </ul>
          {canReopen && (
            reopening === po._id ? (
              <div className="flex items-center gap-2 pt-1">
                <input type="date" min={todayStr()} value={newDate[po._id] ?? ''}
                  onChange={e => setNewDate(s => ({ ...s, [po._id]: e.target.value }))}
                  className="border border-gray-200 rounded px-2 py-1 text-sm" />
                <button onClick={() => reopen(po._id)} disabled={busy === po._id}
                  className="text-xs font-semibold text-white bg-green-600 rounded px-3 py-1 disabled:opacity-50">
                  {busy === po._id ? 'Reopening…' : 'Confirm reopen'}</button>
                <button onClick={() => setReopening(null)} className="text-xs text-gray-500">Cancel</button>
              </div>
            ) : (
              <button onClick={() => setReopening(po._id)} className="text-xs text-blue-600 pt-1">Reopen with new expiry date</button>
            )
          )}
        </div>
      ))}
    </div>
  )
}
```

- [ ] **Step 2: Register the route in App.tsx**

In `frontend/src/App.tsx`, add the import with the other page imports:

```typescript
import ExpiredPosPage from './po/ExpiredPosPage'
```

And add the route alongside the other `/po` routes (next to `/po/review/:id`):

```tsx
          <Route path="/po/expired" element={<ProtectedRoute><ExpiredPosPage /></ProtectedRoute>} />
```

- [ ] **Step 3: Add the admin nav link**

In `frontend/src/admin/SystemAdminPage.tsx`, add a link after the existing SKU Catalog link:

```tsx
      <a href="/sku-catalog" className="text-sm text-blue-600 ml-3">→ SKU Catalog</a>
      <a href="/po/expired" className="text-sm text-blue-600 ml-3">→ Expired POs</a>
```

- [ ] **Step 4: Typecheck the frontend**

Run: `cd /Users/tahsinali/code/mflow/frontend && npx tsc -b`
Expected: clean build, no errors.

- [ ] **Step 5: Commit**

```bash
git add frontend/src/po/ExpiredPosPage.tsx frontend/src/App.tsx frontend/src/admin/SystemAdminPage.tsx
git commit -m "feat(po-expiry): Expired POs manager page + admin link

Co-Authored-By: Claude Opus 4.8 <noreply@anthropic.com>"
```

---

## Notes for the maintainer (manual verification)

Tahsin tests in-browser himself. After Task 3, a good end-to-end check:

1. Seed/find a PO whose `poExpiryDate` is in the past with an unfinished job, then `POST /api/po/sweep-expired` (or restart the backend to trigger the startup sweep).
2. `/po/expired` shows it with the left-behind summary; the job's worker no longer sees its tasks in the queue.
3. Reopen with a future date → the PO returns to `created`, the job/tasks return to their prior statuses, and the row leaves the list.
