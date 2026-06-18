# PO Lifecycle: Expiry, Completion, Monitoring & Recommendations — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Complete the PO lifecycle — auto-expire past-due POs (cascade-halt unfinished jobs/tasks, reversible), auto-complete fully-dispatched POs, give managers a per-PO progress monitor with deterministic behind-schedule detection, and on-demand LLM recommendations for at-risk POs.

**Architecture:** A `poExpiry` service holds the state machine (sweep + reopen + `maybeCompletePo` + left-behind summary). A `poMonitor` service holds the read/advisory layer (pure risk classifier, state signature, monitor rows, and the LLM recommendation with caching + graceful degradation). Routes expose both; the task engine calls completion on dispatch; a daily interval runs the sweep. Two manager frontend pages (Expired POs, PO Monitor).

**Tech Stack:** TypeScript, Express, Mongoose (backend); React + Tailwind v4 (frontend); Anthropic SDK (`claude-opus-4-8`, reusing the `skuDetermination.ts` pattern). Tests are standalone `ts-node` scripts chained in `backend/package.json`'s `test` script.

## Global Constraints

- New status values (no renames): `PoDraft.status` adds `expired` + `completed`; `ProductionJob.status` adds `expired`; `Task.status` adds `expired`.
- Snapshot/support fields: `ProductionJob.statusBeforeExpiry` (String), `Task.statusBeforeExpiry` (String), `PoDraft.expiredAt` (Date), `PoDraft.recommendation` subdoc `{ generatedAt: Date, stateSignature: String, riskLevel: String, summary: String, actions: [{ text: String, urgency: String }] }`.
- Expiry eligibility (ALL): PO `status ∈ {review, created}`; `poExpiryDate < startOfTodayIST`; AND unfinished work — `review` PO with no jobs OR `created` PO with ≥1 job not in `{completed, dispatched, cancelled}`.
- Cascade: jobs in `{pending, in_progress, qc_hold}` → `expired`; their tasks in `{locked, ready, in_progress, blocked}` → `expired`. `completed`/`dispatched`/`cancelled` jobs and `done` tasks untouched. PO→jobs via `PoDraft.createdJobIds`. Sub-lots never modified.
- Completion: PO → `completed` when every non-cancelled job is `dispatched`, triggered from the task-engine dispatch path.
- Reopen requires `poExpiryDate` today (IST) or later; accepts PO status `expired` OR `completed`; restores snapshots.
- Risk levels are the strings `on_track | at_risk | behind` everywhere (classifier, LLM contract, UI). at-risk window = **2 days**.
- LLM recommendation degrades to deterministic risk + empty actions when no `ANTHROPIC_API_KEY` or on any LLM/parse error — never throws to the client. One LLM call per explicit `POST /:id/recommend`, never per render.
- View roles (GET expired, GET monitor, POST recommend): `plant_manager`, `ops_manager`, `supervisor`. Mutating roles (sweep, reopen): `plant_manager`, `ops_manager`.
- Backend verify: `cd backend && npx tsc --noEmit`. Frontend verify: `cd frontend && npx tsc -b` (NOT `--noEmit`). Suite: `cd backend && npm test`. All backend commands run from `backend/` (the `.env` lives there). ts-node backend is not hot-reloaded.

---

### Task 1: Models + `poExpiry` service (sweep, reopen, IST) + tests

**Files:**
- Modify: `backend/src/models/ProductionJob.ts`, `backend/src/models/Task.ts`, `backend/src/models/PoDraft.ts`
- Create: `backend/src/services/poExpiry.ts`, `backend/src/test-po-expiry.ts`
- Modify: `backend/package.json`

**Interfaces:**
- Consumes: `PoDraft`, `ProductionJob`, `Task` models; `connectDB`.
- Produces:
  - `startOfTodayIST(now?: Date): Date`
  - `sweepExpiredPos(orgId?: string, now?: Date): Promise<{ expiredPoIds: string[] }>`
  - `reopenPo(orgId: string, poId: string, newExpiryDate: Date, byUid: string, now?: Date): Promise<any>` — throws `Error('not_found' | 'not_expired' | 'invalid_expiry_date')`.

- [ ] **Step 1: Add `expired` + snapshot to ProductionJob**

In `backend/src/models/ProductionJob.ts`:

```typescript
  status: {
    type: String,
    enum: ['pending', 'in_progress', 'qc_hold', 'completed', 'dispatched', 'cancelled', 'expired'],
    default: 'pending'
  },
  statusBeforeExpiry: { type: String },   // set on PO expiry, cleared on reopen
```

- [ ] **Step 2: Add `expired` + snapshot to Task**

In `backend/src/models/Task.ts`:

```typescript
  status: {
    type: String,
    enum: ['locked', 'ready', 'in_progress', 'done', 'blocked', 'expired'],
    default: 'locked'
  },
  statusBeforeExpiry: { type: String },   // set on PO expiry, cleared on reopen
```

- [ ] **Step 3: Add `expired`/`completed` + fields to PoDraft**

In `backend/src/models/PoDraft.ts`, change the status line and add the new fields right after it:

```typescript
  status: { type: String, enum: ['review', 'created', 'discarded', 'expired', 'completed'], default: 'review' },
  expiredAt: { type: Date },   // set on expiry, cleared on reopen
  recommendation: {            // cached LLM advice (Task 7); stale when stateSignature drifts
    generatedAt: Date,
    stateSignature: String,
    riskLevel: String,
    summary: String,
    actions: [{ text: String, urgency: String }],
  },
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

const ORG = 'qa-po-expiry'

async function reset() {
  await Promise.all([
    PoDraft.deleteMany({ orgId: ORG }),
    ProductionJob.deleteMany({ orgId: ORG }),
    Task.deleteMany({ orgId: ORG }),
  ])
}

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

  assert.ok(startOfTodayIST().getTime() <= Date.now(), 'start-of-today IST should be <= now')

  const a = await makePo({ expiryDaysFromNow: -1, jobStatus: 'in_progress' })
  const b = await makePo({ expiryDaysFromNow: -1, jobStatus: 'completed' })
  const c = await makePo({ expiryDaysFromNow: 0, jobStatus: 'in_progress' })

  const r1 = await sweepExpiredPos(ORG)
  assert.deepEqual(r1.expiredPoIds, [a.poId], 'only past-due unfinished PO expires')

  const poA = await PoDraft.findById(a.poId)
  assert.equal(poA!.get('status'), 'expired')
  assert.ok(poA!.get('expiredAt'))
  assert.equal((await ProductionJob.findById(a.jobId))!.get('status'), 'expired')
  assert.equal((await ProductionJob.findById(a.jobId))!.get('statusBeforeExpiry'), 'in_progress')
  assert.equal((await Task.findById(a.openTaskId))!.get('status'), 'expired')
  assert.equal((await Task.findById(a.openTaskId))!.get('statusBeforeExpiry'), 'ready')
  assert.equal((await Task.findById(a.doneTaskId))!.get('status'), 'done', 'done task untouched')

  assert.equal((await PoDraft.findById(b.poId))!.get('status'), 'created', 'all-completed PO not expired')
  assert.equal((await PoDraft.findById(c.poId))!.get('status'), 'created', 'due-today PO not expired')

  assert.deepEqual((await sweepExpiredPos(ORG)).expiredPoIds, [], 'second sweep is a no-op')

  await assert.rejects(reopenPo(ORG, a.poId, new Date(startOfTodayIST().getTime() - 864e5), 'qa'), /invalid_expiry_date/)
  const newDate = new Date(startOfTodayIST().getTime() + 7 * 864e5)
  await reopenPo(ORG, a.poId, newDate, 'qa')
  assert.equal((await PoDraft.findById(a.poId))!.get('status'), 'created')
  assert.equal((await PoDraft.findById(a.poId))!.get('expiredAt'), null)
  assert.equal((await ProductionJob.findById(a.jobId))!.get('status'), 'in_progress')
  assert.equal((await ProductionJob.findById(a.jobId))!.get('statusBeforeExpiry'), null)
  assert.equal((await Task.findById(a.openTaskId))!.get('status'), 'ready')

  await assert.rejects(reopenPo(ORG, b.poId, newDate, 'qa'), /not_expired/)

  await reset()
  console.log('test-po-expiry: PASS')
  process.exit(0)
}
main().catch(e => { console.error(e); process.exit(1) })
```

- [ ] **Step 5: Run the test — verify it fails**

Run: `cd /Users/tahsinali/code/mflow/backend && npx ts-node src/test-po-expiry.ts`
Expected: FAIL — `Cannot find module './services/poExpiry'`.

- [ ] **Step 6: Implement `poExpiry.ts`**

Create `backend/src/services/poExpiry.ts`:

```typescript
import PoDraft from '../models/PoDraft'
import ProductionJob from '../models/ProductionJob'
import Task from '../models/Task'

const HALTABLE_JOB = ['pending', 'in_progress', 'qc_hold']
const HALTABLE_TASK = ['locked', 'ready', 'in_progress', 'blocked']
const UNFINISHED_JOB = ['pending', 'in_progress', 'qc_hold']

// 00:00 IST (UTC+5:30) for the IST day containing `now`, as a UTC Date.
export function startOfTodayIST(now: Date = new Date()): Date {
  const OFF = 5.5 * 60 * 60 * 1000
  const ist = new Date(now.getTime() + OFF)
  return new Date(Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate()) - OFF)
}

export async function sweepExpiredPos(orgId?: string, now: Date = new Date()): Promise<{ expiredPoIds: string[] }> {
  const filter: Record<string, unknown> = {
    status: { $in: ['review', 'created'] },
    poExpiryDate: { $lt: startOfTodayIST(now) },
  }
  if (orgId) filter.orgId = orgId
  const candidates = await PoDraft.find(filter)

  const expiredPoIds: string[] = []
  for (const po of candidates) {
    const jobIds = (po.get('createdJobIds') as any[]) ?? []
    const jobs = jobIds.length ? await ProductionJob.find({ _id: { $in: jobIds } }) : []
    if (jobs.length > 0 && !jobs.some(j => UNFINISHED_JOB.includes(j.get('status') as string))) continue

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

export async function reopenPo(
  orgId: string, poId: string, newExpiryDate: Date, byUid: string, now: Date = new Date(),
): Promise<any> {
  const po = await PoDraft.findOne({ _id: poId, orgId })
  if (!po) throw new Error('not_found')
  if (!['expired', 'completed'].includes(po.get('status') as string)) throw new Error('not_expired')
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
  await po.save()
  return po
}
```

Note: the aggregation-pipeline form of `Task.updateMany` (the `[{ $set: ... }]` array) lets each task capture its own `$status` into `statusBeforeExpiry` in one query; in an aggregation `$set` all fields read the input doc, so `status` becoming `expired` does not clobber the captured prior value.

- [ ] **Step 7: Run the test — verify it passes**

Run: `cd /Users/tahsinali/code/mflow/backend && npx ts-node src/test-po-expiry.ts`
Expected: PASS — `test-po-expiry: PASS`.

- [ ] **Step 8: Wire the test into `npm test`**

In `backend/package.json`, append to the `test` script value: ` && ts-node src/test-po-expiry.ts`

- [ ] **Step 9: Typecheck + suite**

Run: `cd /Users/tahsinali/code/mflow/backend && npx tsc --noEmit && npm test`
Expected: tsc clean; all scripts pass.

- [ ] **Step 10: Commit**

```bash
git add backend/src/models/ProductionJob.ts backend/src/models/Task.ts backend/src/models/PoDraft.ts backend/src/services/poExpiry.ts backend/src/test-po-expiry.ts backend/package.json
git commit -m "feat(po-lifecycle): expiry sweep + reopen service, expired/completed status + snapshots

Co-Authored-By: Claude Opus 4.8 <noreply@anthropic.com>"
```

---

### Task 2: Routes (sweep / expired / reopen) + startup interval + left-behind summary

**Files:**
- Modify: `backend/src/routes/po.ts`, `backend/src/index.ts`, `backend/src/services/poExpiry.ts`

**Interfaces:**
- Consumes: `sweepExpiredPos`, `reopenPo` (Task 1).
- Produces: `summarizeLeftBehind(orgId: string, po: any): Promise<{ producedKg: number; strandedPackedUnits: number; jobs: Array<{ jobId: string; variety: string | null; statusBeforeExpiry: string | null; haltedTaskCount: number }> }>`; routes `POST /api/po/sweep-expired`, `GET /api/po/expired`, `POST /api/po/:id/reopen`.

- [ ] **Step 1: Add `summarizeLeftBehind` to `poExpiry.ts`**

Add imports at the top of `backend/src/services/poExpiry.ts`:

```typescript
import SubLot from '../models/SubLot'
import PackTally from '../models/PackTally'
import ProductConfig from '../models/ProductConfig'
```

Append:

```typescript
// Read-only: reusable produced kg (now in the variety pool) + stranded packed units + per-job halt summary.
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
  let producedKg = 0, strandedPackedUnits = 0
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

- [ ] **Step 2: Add the routes to `po.ts`**

Extend the service import and add a view-roles const near `MANAGER_ROLES`:

```typescript
import { sweepExpiredPos, reopenPo, summarizeLeftBehind } from '../services/poExpiry'
```
```typescript
const VIEW_ROLES = ['plant_manager', 'ops_manager', 'supervisor']
```

**Placement — Express matches in definition order:** register `POST /sweep-expired` and `GET /expired` **immediately before** the existing `GET /:id` handler (`po.ts:117`), else `/:id` captures `"expired"`. `POST /:id/reopen` goes with the other `/:id/...` handlers.

```typescript
router.post('/sweep-expired', requireAuth, async (req, res) => {
  if (!MANAGER_ROLES.includes(res.locals.role)) return res.status(403).json({ error: 'forbidden' })
  const { expiredPoIds } = await sweepExpiredPos(res.locals.orgId)
  res.json({ expired: expiredPoIds.length, expiredPoIds })
})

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

router.post('/:id/reopen', requireAuth, async (req, res) => {
  if (!MANAGER_ROLES.includes(res.locals.role)) return res.status(403).json({ error: 'forbidden' })
  const raw = req.body?.poExpiryDate
  try {
    const po = await reopenPo(res.locals.orgId, req.params.id, raw ? new Date(raw) : new Date(NaN), res.locals.uid)
    res.json(po)
  } catch (err) {
    const code = err instanceof Error ? err.message : 'reopen_failed'
    const httpStatus = code === 'not_found' ? 404 : code === 'not_expired' ? 409 : 400
    if (httpStatus === 400 && code !== 'invalid_expiry_date') console.error('[po reopen]', err)
    res.status(httpStatus).json({ error: code })
  }
})
```

- [ ] **Step 3: Startup + daily sweep in `index.ts`**

Add import: `import { sweepExpiredPos } from './services/poExpiry'`. Replace the `connectDB().then(...)` block:

```typescript
const PORT = process.env.PORT || 4000
connectDB().then(() => {
  app.listen(PORT, () => console.log(`Server running on port ${PORT}`))
  const runSweep = () => sweepExpiredPos().catch(e => console.error('[po sweep]', e))
  runSweep()
  setInterval(runSweep, 24 * 60 * 60 * 1000)
})
```

- [ ] **Step 4: Typecheck + suite**

Run: `cd /Users/tahsinali/code/mflow/backend && npx tsc --noEmit && npm test`
Expected: tsc clean; all scripts pass. (Route + startup glue; logic covered by Task 1.)

- [ ] **Step 5: Commit**

```bash
git add backend/src/routes/po.ts backend/src/index.ts backend/src/services/poExpiry.ts
git commit -m "feat(po-lifecycle): sweep/expired/reopen routes, startup sweep, left-behind summary

Co-Authored-By: Claude Opus 4.8 <noreply@anthropic.com>"
```

---

### Task 3: Expired POs manager page + admin link

**Files:**
- Create: `frontend/src/po/ExpiredPosPage.tsx`
- Modify: `frontend/src/App.tsx`, `frontend/src/admin/SystemAdminPage.tsx`

**Interfaces:**
- Consumes: `GET /api/po/expired`, `POST /api/po/:id/reopen` (`{ poExpiryDate }`).
- Produces: route `/po/expired`; admin nav link.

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
    try { await apiPost(`/po/${id}/reopen`, { poExpiryDate: d }); setReopening(null); await load() }
    catch { setErr("Couldn't reopen — pick a future date and check the backend connection.") }
    finally { setBusy(null) }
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
          {canReopen && (reopening === po._id ? (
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
          ))}
        </div>
      ))}
    </div>
  )
}
```

- [ ] **Step 2: Register route in `App.tsx`**

Add import `import ExpiredPosPage from './po/ExpiredPosPage'` and the route near `/po/review/:id`:

```tsx
          <Route path="/po/expired" element={<ProtectedRoute><ExpiredPosPage /></ProtectedRoute>} />
```

- [ ] **Step 3: Admin link in `SystemAdminPage.tsx`** (after the SKU Catalog link)

```tsx
      <a href="/po/expired" className="text-sm text-blue-600 ml-3">→ Expired POs</a>
```

- [ ] **Step 4: Typecheck frontend**

Run: `cd /Users/tahsinali/code/mflow/frontend && npx tsc -b`
Expected: clean build.

- [ ] **Step 5: Commit**

```bash
git add frontend/src/po/ExpiredPosPage.tsx frontend/src/App.tsx frontend/src/admin/SystemAdminPage.tsx
git commit -m "feat(po-lifecycle): Expired POs manager page + admin link

Co-Authored-By: Claude Opus 4.8 <noreply@anthropic.com>"
```

---

### Task 4: PO completion (`maybeCompletePo` + dispatch hook)

**Files:**
- Modify: `backend/src/services/poExpiry.ts`, `backend/src/services/taskEngine.ts`
- Create: `backend/src/test-po-completion.ts`
- Modify: `backend/package.json`

**Interfaces:**
- Consumes: `reopenPo`, `startOfTodayIST` (Task 1).
- Produces: `maybeCompletePo(orgId: string, jobId: string): Promise<void>` — flips a `created` PO to `completed` when all its non-cancelled jobs are `dispatched`.

- [ ] **Step 1: Write the failing test**

Create `backend/src/test-po-completion.ts`:

```typescript
import 'dotenv/config'
import assert from 'assert'
import { connectDB } from './db'
import PoDraft from './models/PoDraft'
import ProductionJob from './models/ProductionJob'
import { maybeCompletePo, reopenPo, startOfTodayIST } from './services/poExpiry'

const ORG = 'qa-po-completion'
async function main() {
  await connectDB()
  await Promise.all([PoDraft.deleteMany({ orgId: ORG }), ProductionJob.deleteMany({ orgId: ORG })])
  const future = new Date(startOfTodayIST().getTime() + 5 * 864e5)
  const mk = (status: string) => ProductionJob.create({
    orgId: ORG, product: 'P', productCategory: 'flour', qty: 1, unit: 'kg',
    deliveryDeadline: future, grainVariety: 'ragi', status, createdBy: 'qa',
  })
  const j1 = await mk('dispatched')
  const j2 = await mk('in_progress')
  const po = await PoDraft.create({ orgId: ORG, poNumber: 'QA', poExpiryDate: future, status: 'created', createdJobIds: [j1._id, j2._id], createdBy: 'qa' })

  await maybeCompletePo(ORG, String(j1._id))
  assert.equal((await PoDraft.findById(po._id))!.get('status'), 'created', 'one in-progress -> not completed')

  await ProductionJob.findByIdAndUpdate(j2._id, { status: 'dispatched' })
  await maybeCompletePo(ORG, String(j2._id))
  assert.equal((await PoDraft.findById(po._id))!.get('status'), 'completed', 'all dispatched -> completed')

  await reopenPo(ORG, String(po._id), future, 'qa')
  assert.equal((await PoDraft.findById(po._id))!.get('status'), 'created', 'reopen completed -> created')

  await Promise.all([PoDraft.deleteMany({ orgId: ORG }), ProductionJob.deleteMany({ orgId: ORG })])
  console.log('test-po-completion: PASS')
  process.exit(0)
}
main().catch(e => { console.error(e); process.exit(1) })
```

- [ ] **Step 2: Run the test — verify it fails**

Run: `cd /Users/tahsinali/code/mflow/backend && npx ts-node src/test-po-completion.ts`
Expected: FAIL — `maybeCompletePo` not exported.

- [ ] **Step 3: Implement `maybeCompletePo`**

Append to `backend/src/services/poExpiry.ts`:

```typescript
// When all non-cancelled jobs of a (created) PO are dispatched, flip it to completed.
export async function maybeCompletePo(orgId: string, jobId: string): Promise<void> {
  const po = await PoDraft.findOne({ orgId, createdJobIds: jobId, status: 'created' })
  if (!po) return
  const jobs = await ProductionJob.find({ _id: { $in: po.get('createdJobIds') as any[] } }).select('status')
  const active = jobs.filter(j => j.get('status') !== 'cancelled')
  if (active.length > 0 && active.every(j => j.get('status') === 'dispatched')) {
    po.set('status', 'completed')
    await po.save()
  }
}
```

- [ ] **Step 4: Call it from the dispatch path**

In `backend/src/services/taskEngine.ts`, add the import near the other service/model imports:

```typescript
import { maybeCompletePo } from './poExpiry'
```

In the `dispatcher_dispatch` block, right after `await ProductionJob.findByIdAndUpdate(task.jobId, { status: 'dispatched' })` (`taskEngine.ts:198`):

```typescript
    await ProductionJob.findByIdAndUpdate(task.jobId, { status: 'dispatched' })
    await maybeCompletePo(task.orgId, String(task.jobId))
```

- [ ] **Step 5: Run the test — verify it passes**

Run: `cd /Users/tahsinali/code/mflow/backend && npx ts-node src/test-po-completion.ts`
Expected: PASS — `test-po-completion: PASS`.

- [ ] **Step 6: Wire into `npm test`**

Append to the `test` script: ` && ts-node src/test-po-completion.ts`

- [ ] **Step 7: Typecheck + suite**

Run: `cd /Users/tahsinali/code/mflow/backend && npx tsc --noEmit && npm test`
Expected: tsc clean; all scripts pass.

- [ ] **Step 8: Commit**

```bash
git add backend/src/services/poExpiry.ts backend/src/services/taskEngine.ts backend/src/test-po-completion.ts backend/package.json
git commit -m "feat(po-lifecycle): auto-complete PO when all jobs dispatched

Co-Authored-By: Claude Opus 4.8 <noreply@anthropic.com>"
```

---

### Task 5: Monitoring service (risk classifier, signature, rows) + `GET /monitor`

**Files:**
- Create: `backend/src/services/poMonitor.ts`, `backend/src/test-po-monitor.ts`
- Modify: `backend/src/routes/po.ts`, `backend/package.json`

**Interfaces:**
- Consumes: `startOfTodayIST` (Task 1); `PoDraft`, `ProductionJob`, `Task`.
- Produces:
  - `classifyTask(t: TaskLite, now?: Date): 'overdue' | 'at_risk' | 'on_track'`
  - `classifyPoRisk(tasks: TaskLite[], now?: Date): RiskLevel` (`'on_track' | 'at_risk' | 'behind'`)
  - `stateSignature(tasks: TaskLite[]): string`
  - `buildMonitorRows(orgId: string, now?: Date): Promise<MonitorRow[]>`
  - `GET /api/po/monitor`
  - exported types `RiskLevel`, `TaskLite { status: string; dueDate?: Date | null }`, `MonitorRow`.

- [ ] **Step 1: Write the failing test**

Create `backend/src/test-po-monitor.ts`:

```typescript
import assert from 'assert'
import { classifyTask, classifyPoRisk, stateSignature } from './services/poMonitor'
import { startOfTodayIST } from './services/poExpiry'

const now = new Date('2026-06-18T12:00:00+05:30')
const sot = startOfTodayIST(now).getTime()
const day = 864e5

assert.equal(classifyTask({ status: 'ready', dueDate: new Date(sot - day) }, now), 'overdue')
assert.equal(classifyTask({ status: 'done', dueDate: new Date(sot - day) }, now), 'on_track', 'done is never overdue')
assert.equal(classifyTask({ status: 'locked', dueDate: new Date(sot + day) }, now), 'at_risk')
assert.equal(classifyTask({ status: 'locked', dueDate: new Date(sot + 10 * day) }, now), 'on_track')
assert.equal(classifyTask({ status: 'ready', dueDate: null }, now), 'on_track')

assert.equal(classifyPoRisk([{ status: 'ready', dueDate: new Date(sot - day) }], now), 'behind')
assert.equal(classifyPoRisk([{ status: 'locked', dueDate: new Date(sot + day) }], now), 'at_risk')
assert.equal(classifyPoRisk([{ status: 'done', dueDate: new Date(sot - day) }], now), 'on_track')

const t = [{ status: 'ready', dueDate: new Date(sot) }, { status: 'locked', dueDate: new Date(sot + day) }]
assert.equal(stateSignature(t), stateSignature([...t].reverse()), 'signature order-independent')
assert.notEqual(
  stateSignature(t),
  stateSignature([{ status: 'done', dueDate: new Date(sot) }, { status: 'locked', dueDate: new Date(sot + day) }]),
  'signature changes when a status changes',
)
console.log('test-po-monitor: PASS')
process.exit(0)
```

- [ ] **Step 2: Run the test — verify it fails**

Run: `cd /Users/tahsinali/code/mflow/backend && npx ts-node src/test-po-monitor.ts`
Expected: FAIL — `Cannot find module './services/poMonitor'`.

- [ ] **Step 3: Implement `poMonitor.ts`**

Create `backend/src/services/poMonitor.ts`:

```typescript
import crypto from 'crypto'
import PoDraft from '../models/PoDraft'
import ProductionJob from '../models/ProductionJob'
import Task from '../models/Task'
import { startOfTodayIST } from './poExpiry'

export type RiskLevel = 'on_track' | 'at_risk' | 'behind'
export interface TaskLite { status: string; dueDate?: Date | null }

const AT_RISK_DAYS = 2
const NOT_STARTED = ['locked', 'blocked', 'ready']

export function classifyTask(t: TaskLite, now: Date = new Date()): 'overdue' | 'at_risk' | 'on_track' {
  if (!t.dueDate) return 'on_track'
  const due = new Date(t.dueDate).getTime()
  const sot = startOfTodayIST(now).getTime()
  if (t.status !== 'done' && due < sot) return 'overdue'
  if (NOT_STARTED.includes(t.status) && due < sot + AT_RISK_DAYS * 864e5) return 'at_risk'
  return 'on_track'
}

export function classifyPoRisk(tasks: TaskLite[], now: Date = new Date()): RiskLevel {
  let atRisk = false
  for (const t of tasks) {
    const f = classifyTask(t, now)
    if (f === 'overdue') return 'behind'
    if (f === 'at_risk') atRisk = true
  }
  return atRisk ? 'at_risk' : 'on_track'
}

export function stateSignature(tasks: TaskLite[]): string {
  const norm = tasks.map(t => `${t.status}:${t.dueDate ? new Date(t.dueDate).getTime() : 0}`).sort().join('|')
  return crypto.createHash('sha1').update(norm).digest('hex')
}

export interface MonitorRow {
  _id: string; poNumber?: string; clientName?: string; poExpiryDate?: Date; riskLevel: RiskLevel
  jobs: Array<{ jobId: string; variety: string | null; status: string;
    tasks: Array<{ taskType: string; dueDate: Date | null; status: string; flag: string }> }>
  recommendation: any | null; recommendationStale: boolean
}

export async function buildMonitorRows(orgId: string, now: Date = new Date()): Promise<MonitorRow[]> {
  const pos = await PoDraft.find({ orgId, status: 'created' })
  const rows: MonitorRow[] = []
  for (const po of pos) {
    const jobIds = (po.get('createdJobIds') as any[]) ?? []
    const jobs = jobIds.length ? await ProductionJob.find({ _id: { $in: jobIds } }).select('grainVariety status') : []
    const tasksByJob = new Map<string, any[]>()
    const allTasks: TaskLite[] = []
    for (const job of jobs) {
      const ts = await Task.find({ jobId: job._id }).select('taskType dueDate status')
      tasksByJob.set(String(job._id), ts)
      for (const t of ts) allTasks.push({ status: t.get('status'), dueDate: t.get('dueDate') })
    }
    const sig = stateSignature(allTasks)
    const rec = po.get('recommendation')
    const hasRec = !!(rec && rec.generatedAt)
    rows.push({
      _id: String(po._id), poNumber: po.get('poNumber'), clientName: po.get('clientName'),
      poExpiryDate: po.get('poExpiryDate'), riskLevel: classifyPoRisk(allTasks, now),
      jobs: jobs.map(job => ({
        jobId: String(job._id), variety: (job.get('grainVariety') as string | null) ?? null, status: job.get('status'),
        tasks: (tasksByJob.get(String(job._id)) ?? []).map(t => ({
          taskType: t.get('taskType'), dueDate: (t.get('dueDate') as Date) ?? null, status: t.get('status'),
          flag: classifyTask({ status: t.get('status'), dueDate: t.get('dueDate') }, now),
        })),
      })),
      recommendation: hasRec ? rec : null,
      recommendationStale: hasRec && rec.stateSignature !== sig,
    })
  }
  const order: Record<RiskLevel, number> = { behind: 0, at_risk: 1, on_track: 2 }
  return rows.sort((x, y) => order[x.riskLevel] - order[y.riskLevel])
}
```

- [ ] **Step 4: Run the test — verify it passes**

Run: `cd /Users/tahsinali/code/mflow/backend && npx ts-node src/test-po-monitor.ts`
Expected: PASS — `test-po-monitor: PASS`.

- [ ] **Step 5: Add `GET /monitor` to `po.ts`**

Add import `import { buildMonitorRows } from '../services/poMonitor'`. Register **before `GET /:id`** (alongside `GET /expired`):

```typescript
router.get('/monitor', requireAuth, async (req, res) => {
  if (!VIEW_ROLES.includes(res.locals.role)) return res.status(403).json({ error: 'forbidden' })
  res.json(await buildMonitorRows(res.locals.orgId))
})
```

- [ ] **Step 6: Wire test + typecheck + suite**

Append to the `test` script: ` && ts-node src/test-po-monitor.ts`
Run: `cd /Users/tahsinali/code/mflow/backend && npx tsc --noEmit && npm test`
Expected: tsc clean; all scripts pass.

- [ ] **Step 7: Commit**

```bash
git add backend/src/services/poMonitor.ts backend/src/test-po-monitor.ts backend/src/routes/po.ts backend/package.json
git commit -m "feat(po-monitor): risk classifier + state signature + monitor rows + GET /monitor

Co-Authored-By: Claude Opus 4.8 <noreply@anthropic.com>"
```

---

### Task 6: PO Monitor manager page + admin link

**Files:**
- Create: `frontend/src/po/PoMonitorPage.tsx`
- Modify: `frontend/src/App.tsx`, `frontend/src/admin/SystemAdminPage.tsx`

**Interfaces:**
- Consumes: `GET /api/po/monitor` (`MonitorRow[]` from Task 5).
- Produces: route `/po/monitor`; admin nav link. (Recommendation button is added in Task 8.)

- [ ] **Step 1: Create the page**

Create `frontend/src/po/PoMonitorPage.tsx`:

```tsx
import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { apiGet } from '../api/client'

interface TaskRow { taskType: string; dueDate: string | null; status: string; flag: string }
interface JobRow { jobId: string; variety: string | null; status: string; tasks: TaskRow[] }
interface Rec { generatedAt?: string; riskLevel?: string; summary?: string; actions?: { text: string; urgency: string }[] }
interface MonitorRow {
  _id: string; poNumber?: string; clientName?: string; poExpiryDate?: string; riskLevel: string
  jobs: JobRow[]; recommendation: Rec | null; recommendationStale: boolean
}

const RISK: Record<string, { label: string; cls: string }> = {
  behind: { label: 'BEHIND', cls: 'bg-red-100 text-red-700' },
  at_risk: { label: 'AT RISK', cls: 'bg-amber-100 text-amber-700' },
  on_track: { label: 'ON TRACK', cls: 'bg-green-100 text-green-700' },
}
const FLAG: Record<string, string> = { overdue: 'text-red-600', at_risk: 'text-amber-600', on_track: 'text-gray-400' }
const dateVal = (d?: string | null) => (d ? d.slice(0, 10) : '—')

export default function PoMonitorPage() {
  const nav = useNavigate()
  const [rows, setRows] = useState<MonitorRow[]>([])
  const [open, setOpen] = useState<string | null>(null)

  const load = async () => setRows(await apiGet<MonitorRow[]>('/po/monitor'))
  useEffect(() => { load() }, [])

  return (
    <div className="min-h-screen bg-gray-50 p-4 max-w-md mx-auto space-y-3">
      <div className="flex justify-between items-baseline">
        <h1 className="font-semibold text-gray-900">PO Monitor</h1>
        <button onClick={() => nav('/admin')} className="text-sm text-gray-500">← Admin</button>
      </div>
      {rows.length === 0 && <p className="text-sm text-gray-400">No active POs.</p>}
      {rows.map(po => {
        const risk = RISK[po.riskLevel] ?? RISK.on_track
        return (
          <div key={po._id} className="bg-white rounded-lg p-3 shadow-sm space-y-1">
            <div className="flex justify-between items-baseline">
              <button onClick={() => setOpen(open === po._id ? null : po._id)} className="text-sm font-medium text-gray-900 text-left">
                {po.poNumber || '(no PO#)'} <span className="text-gray-400">▾</span>
              </button>
              <span className={`text-[10px] font-bold px-2 py-0.5 rounded-full ${risk.cls}`}>{risk.label}</span>
            </div>
            <p className="text-xs text-gray-400">{po.clientName} · dispatch by {dateVal(po.poExpiryDate)}</p>
            {open === po._id && (
              <div className="pt-1 space-y-2">
                {po.jobs.map(j => (
                  <div key={j.jobId} className="border-t pt-1">
                    <p className="text-xs text-gray-700">{j.variety ?? '—'} · {j.status}</p>
                    <ul className="text-[11px]">
                      {j.tasks.map((t, i) => (
                        <li key={i} className={FLAG[t.flag] ?? 'text-gray-400'}>
                          {t.taskType} · {t.status} · due {dateVal(t.dueDate)}{t.flag !== 'on_track' ? ` · ${t.flag}` : ''}
                        </li>
                      ))}
                    </ul>
                  </div>
                ))}
              </div>
            )}
          </div>
        )
      })}
    </div>
  )
}
```

- [ ] **Step 2: Register route in `App.tsx`**

Add `import PoMonitorPage from './po/PoMonitorPage'` and the route near `/po/expired`:

```tsx
          <Route path="/po/monitor" element={<ProtectedRoute><PoMonitorPage /></ProtectedRoute>} />
```

- [ ] **Step 3: Admin link in `SystemAdminPage.tsx`** (after the Expired POs link)

```tsx
      <a href="/po/monitor" className="text-sm text-blue-600 ml-3">→ PO Monitor</a>
```

- [ ] **Step 4: Typecheck frontend**

Run: `cd /Users/tahsinali/code/mflow/frontend && npx tsc -b`
Expected: clean build.

- [ ] **Step 5: Commit**

```bash
git add frontend/src/po/PoMonitorPage.tsx frontend/src/App.tsx frontend/src/admin/SystemAdminPage.tsx
git commit -m "feat(po-monitor): PO Monitor page (risk badges + task drill-in) + admin link

Co-Authored-By: Claude Opus 4.8 <noreply@anthropic.com>"
```

---

### Task 7: LLM recommendations service + `POST /:id/recommend`

**Files:**
- Modify: `backend/src/services/poMonitor.ts`, `backend/src/routes/po.ts`, `backend/package.json`
- Create: `backend/src/test-po-recommend.ts`

**Interfaces:**
- Consumes: `classifyPoRisk`, `stateSignature` (Task 5); the `@anthropic-ai/sdk` pattern from `skuDetermination.ts`.
- Produces: `recommendForPo(orgId: string, poId: string, now?: Date): Promise<RecResult>` where `RecResult = { riskLevel: RiskLevel; summary: string; actions: { text: string; urgency: string }[] }`; route `POST /api/po/:id/recommend`.

- [ ] **Step 1: Write the failing test (degradation path)**

Create `backend/src/test-po-recommend.ts` (forces the no-key degradation path — deterministic, no network):

```typescript
import 'dotenv/config'
import assert from 'assert'
import { connectDB } from './db'
import PoDraft from './models/PoDraft'
import ProductionJob from './models/ProductionJob'
import Task from './models/Task'
import { recommendForPo } from './services/poMonitor'
import { startOfTodayIST } from './services/poExpiry'

const ORG = 'qa-po-recommend'
async function main() {
  await connectDB()
  delete process.env.ANTHROPIC_API_KEY   // force graceful degradation (no LLM call)
  await Promise.all([PoDraft.deleteMany({ orgId: ORG }), ProductionJob.deleteMany({ orgId: ORG }), Task.deleteMany({ orgId: ORG })])
  const sot = startOfTodayIST().getTime()
  const job = await ProductionJob.create({ orgId: ORG, product: 'P', productCategory: 'flour', qty: 1, unit: 'kg', deliveryDeadline: new Date(sot), grainVariety: 'ragi', status: 'in_progress', createdBy: 'qa' })
  await Task.create({ orgId: ORG, jobId: job._id, taskType: 'miller_x', roleRequired: 'miller', status: 'ready', dueDate: new Date(sot - 864e5), sequence: 1 })
  const po = await PoDraft.create({ orgId: ORG, poNumber: 'QA', poExpiryDate: new Date(sot), status: 'created', createdJobIds: [job._id], createdBy: 'qa' })

  const r = await recommendForPo(ORG, String(po._id))
  assert.equal(r.riskLevel, 'behind', 'degraded risk reflects the overdue task')
  assert.deepEqual(r.actions, [], 'no API key -> empty actions')
  const stored = (await PoDraft.findById(po._id))!.get('recommendation')
  assert.ok(stored && stored.generatedAt, 'recommendation cached on PO')
  assert.equal(stored.riskLevel, 'behind')
  assert.ok(stored.stateSignature, 'state signature stored')

  await Promise.all([PoDraft.deleteMany({ orgId: ORG }), ProductionJob.deleteMany({ orgId: ORG }), Task.deleteMany({ orgId: ORG })])
  console.log('test-po-recommend: PASS')
  process.exit(0)
}
main().catch(e => { console.error(e); process.exit(1) })
```

- [ ] **Step 2: Run the test — verify it fails**

Run: `cd /Users/tahsinali/code/mflow/backend && npx ts-node src/test-po-recommend.ts`
Expected: FAIL — `recommendForPo` not exported.

- [ ] **Step 3: Implement `recommendForPo`**

Add to the imports of `backend/src/services/poMonitor.ts`:

```typescript
import Anthropic from '@anthropic-ai/sdk'
```

Append:

```typescript
export interface RecResult { riskLevel: RiskLevel; summary: string; actions: { text: string; urgency: string }[] }

function buildSnapshot(po: any, jobs: any[], tasksByJob: Map<string, any[]>, risk: RiskLevel, now: Date) {
  return {
    poNumber: po.get('poNumber'), dispatchBy: po.get('poExpiryDate'), today: now.toISOString(), riskLevel: risk,
    jobs: jobs.map(j => ({
      variety: j.get('grainVariety'), status: j.get('status'),
      tasks: (tasksByJob.get(String(j._id)) ?? []).map((t: any) => ({
        stage: t.get('taskType'), status: t.get('status'), dueDate: t.get('dueDate'),
        assignedTo: t.get('assignedToName') ?? null,
      })),
    })),
  }
}

// On-demand LLM advice for one PO; caches the result on the PO. Degrades to deterministic risk
// + empty actions when no ANTHROPIC_API_KEY or on any LLM/parse error (never throws to caller
// except not_found).
export async function recommendForPo(orgId: string, poId: string, now: Date = new Date()): Promise<RecResult> {
  const po = await PoDraft.findOne({ _id: poId, orgId })
  if (!po) throw new Error('not_found')
  const jobIds = (po.get('createdJobIds') as any[]) ?? []
  const jobs = jobIds.length ? await ProductionJob.find({ _id: { $in: jobIds } }).select('grainVariety status') : []
  const tasksByJob = new Map<string, any[]>()
  const allTasks: TaskLite[] = []
  for (const job of jobs) {
    const ts = await Task.find({ jobId: job._id }).select('taskType dueDate status assignedToName')
    tasksByJob.set(String(job._id), ts)
    for (const t of ts) allTasks.push({ status: t.get('status'), dueDate: t.get('dueDate') })
  }
  const sig = stateSignature(allTasks)
  const risk = classifyPoRisk(allTasks, now)

  let result: RecResult = { riskLevel: risk, summary: 'LLM advice unavailable — showing schedule risk only.', actions: [] }
  const apiKey = process.env.ANTHROPIC_API_KEY
  if (apiKey) {
    const snapshot = buildSnapshot(po, jobs, tasksByJob, risk, now)
    const prompt = `You are a flour-mill production planner. Given a purchase order's jobs and their backward-scheduled tasks (dueDate = stage deadline), recommend concrete actions to dispatch the PO on time.
Return ONLY JSON: {"riskLevel":"on_track|at_risk|behind","summary":"<=140 chars","actions":[{"text":"<imperative action>","urgency":"high|medium|low"}]}.
Keep actions specific (name the stage/variety; expedite or reassign). PO:
${JSON.stringify(snapshot)}`
    try {
      const client = new Anthropic({ apiKey })
      const resp = await client.messages.create({ model: 'claude-opus-4-8', max_tokens: 500, messages: [{ role: 'user', content: prompt }] })
      const text = resp.content.filter((b): b is Anthropic.TextBlock => b.type === 'text').map(b => b.text).join('')
      const json = JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1))
      const lvl: RiskLevel = ['on_track', 'at_risk', 'behind'].includes(json.riskLevel) ? json.riskLevel : risk
      const actions = Array.isArray(json.actions)
        ? json.actions.filter((a: any) => a && typeof a.text === 'string').map((a: any) => ({
            text: String(a.text), urgency: ['high', 'medium', 'low'].includes(a.urgency) ? a.urgency : 'medium',
          }))
        : []
      result = { riskLevel: lvl, summary: (typeof json.summary === 'string' ? json.summary : '').slice(0, 200) || `Schedule risk: ${risk}.`, actions }
    } catch (e) {
      console.error('[po recommend] LLM failed, degrading', e)
    }
  }
  po.set('recommendation', { generatedAt: now, stateSignature: sig, ...result })
  await po.save()
  return result
}
```

- [ ] **Step 4: Run the test — verify it passes**

Run: `cd /Users/tahsinali/code/mflow/backend && npx ts-node src/test-po-recommend.ts`
Expected: PASS — `test-po-recommend: PASS`.

- [ ] **Step 5: Add the route to `po.ts`**

Extend the monitor import and add the handler with the other `/:id/...` routes:

```typescript
import { buildMonitorRows, recommendForPo } from '../services/poMonitor'
```
```typescript
router.post('/:id/recommend', requireAuth, async (req, res) => {
  if (!VIEW_ROLES.includes(res.locals.role)) return res.status(403).json({ error: 'forbidden' })
  try {
    res.json(await recommendForPo(res.locals.orgId, req.params.id))
  } catch (err) {
    const code = err instanceof Error ? err.message : 'recommend_failed'
    if (code !== 'not_found') console.error('[po recommend]', err)
    res.status(code === 'not_found' ? 404 : 500).json({ error: code })
  }
})
```

- [ ] **Step 6: Wire test + typecheck + suite**

Append to the `test` script: ` && ts-node src/test-po-recommend.ts`
Run: `cd /Users/tahsinali/code/mflow/backend && npx tsc --noEmit && npm test`
Expected: tsc clean; all scripts pass.

- [ ] **Step 7: Commit**

```bash
git add backend/src/services/poMonitor.ts backend/src/routes/po.ts backend/src/test-po-recommend.ts backend/package.json
git commit -m "feat(po-monitor): on-demand LLM recommendations + cache + POST /:id/recommend

Co-Authored-By: Claude Opus 4.8 <noreply@anthropic.com>"
```

---

### Task 8: Recommendations UI in the PO Monitor page

**Files:**
- Modify: `frontend/src/po/PoMonitorPage.tsx` (created in Task 6)

**Interfaces:**
- Consumes: `POST /api/po/:id/recommend` (Task 7); the `recommendation` / `recommendationStale` fields already on `MonitorRow`.
- Produces: per-PO "Get/Refresh recommendations" control + display in the drill-in.

- [ ] **Step 1: Import `apiPost`**

Change the import line in `PoMonitorPage.tsx`:

```tsx
import { apiGet, apiPost } from '../api/client'
```

- [ ] **Step 2: Add busy/error state + `recommend` handler**

After the `const load = ...` / `useEffect(...)` lines, add:

```tsx
  const [busy, setBusy] = useState<string | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const recommend = async (id: string) => {
    setBusy(id); setErr(null)
    try { await apiPost(`/po/${id}/recommend`); await load() }
    catch { setErr("Couldn't get recommendations — check the backend connection.") }
    finally { setBusy(null) }
  }
```

- [ ] **Step 3: Show the error line under the header**

Immediately after the header `</div>` (the one containing the `← Admin` button), add:

```tsx
      {err && <p className="text-xs text-red-600">{err}</p>}
```

- [ ] **Step 4: Render the recommendation block in the drill-in**

Inside `{open === po._id && (...)}`, after the `po.jobs.map(...)` block and before the closing `</div>` of that drill-in container, add:

```tsx
                <div className="border-t pt-2">
                  {po.recommendation ? (
                    <div className="space-y-1">
                      <p className="text-[11px] text-gray-700">{po.recommendation.summary}
                        {po.recommendationStale && <span className="ml-1 text-amber-600">(stale — refresh)</span>}</p>
                      <ul className="text-[11px] text-gray-600 list-disc ml-4">
                        {(po.recommendation.actions ?? []).map((a, i) => (
                          <li key={i}>
                            <b className={a.urgency === 'high' ? 'text-red-600' : a.urgency === 'medium' ? 'text-amber-600' : 'text-gray-500'}>[{a.urgency}]</b> {a.text}
                          </li>
                        ))}
                      </ul>
                    </div>
                  ) : <p className="text-[11px] text-gray-400">No recommendations yet.</p>}
                  <button onClick={() => recommend(po._id)} disabled={busy === po._id}
                    className="text-xs text-blue-600 mt-1 disabled:opacity-50">
                    {busy === po._id ? 'Thinking…' : po.recommendation ? 'Refresh recommendations' : 'Get recommendations'}</button>
                </div>
```

- [ ] **Step 5: Typecheck frontend**

Run: `cd /Users/tahsinali/code/mflow/frontend && npx tsc -b`
Expected: clean build.

- [ ] **Step 6: Commit**

```bash
git add frontend/src/po/PoMonitorPage.tsx
git commit -m "feat(po-monitor): on-demand recommendation controls + display in PO Monitor

Co-Authored-By: Claude Opus 4.8 <noreply@anthropic.com>"
```

---

## Notes for the maintainer (manual verification)

Tahsin tests in-browser himself. After the tasks:

1. **Expiry/visibility:** make a PO past-due with an unfinished job, `POST /api/po/sweep-expired` (or restart the backend), then `/po/expired` shows it with the left-behind summary; the worker no longer sees its halted tasks. Reopen with a future date → it returns to `created` and the job/tasks restore.
2. **Completion:** dispatch the last job of a PO → it disappears from `/po/monitor` and is `completed`.
3. **Monitor + recommendations:** `/po/monitor` shows active POs with risk badges and task drill-in; "Get recommendations" returns LLM advice (or the degraded schedule-risk line if `ANTHROPIC_API_KEY` is unset), and the cached result shows "(stale — refresh)" after the PO's task state changes.
