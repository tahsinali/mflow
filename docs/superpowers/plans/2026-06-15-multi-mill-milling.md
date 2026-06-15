# Multi-Mill Milling Subsystem (MM1 + Per-Mill Timer/Remedy) — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let a job run on many mills concurrently — each a `MillRun` record drawn from a shared `Equipment` pool with its own lifecycle (pre-clean → setup → trial → running ⇄ cooling → stopped → post-clean → done) — replacing the 6 linear miller milling tasks with one `miller_milling` host task, and re-keying the 45-min mill-check timer/alert per mill-run with a temperature/fineness remedy.

**Architecture:** A new `millruns` collection + `/mill-runs` routes (miller-only writes, atomic status-guarded transitions, derived pool availability). A `MillingHostForm` hosts mill-run management on the new `miller_milling` task. The Week-3 RTDB timer re-keys from `timers/{orgId}/{taskId}` to `timers/{orgId}/{millRunId}`; a miller-level watcher surfaces the alert across screens. Milled total = Σ hopper loads, aggregated in `completeTask`.

**Tech Stack:** Express 5 + Mongoose (backend), React 19 + Vite + TS + Tailwind v4 + Firebase RTDB (frontend). No test framework — verification is `npx tsc --noEmit` (both ends) + `npm run build` (frontend) + manual browser steps.

**Spec:** `docs/superpowers/specs/2026-06-15-multi-mill-milling-design.md`

---

## File Structure

**Backend**
- Create `backend/src/models/MillRun.ts` — the MillRun model + lifecycle.
- Modify `backend/src/models/Organization.ts` — add `millTempMaxC` setting.
- Modify `backend/src/models/ProductionJob.ts` — add `milledTotalKg`.
- Create `backend/src/routes/millRuns.ts` — pool/CRUD/lifecycle/loads/checks.
- Modify `backend/src/index.ts` — mount `/api/mill-runs`.
- Modify `backend/src/workflows/flour.ts` — drop 6 milling tasks, add `miller_milling`, re-parent.
- Modify `backend/src/services/taskEngine.ts` — milling completion guard + milledTotal aggregation.
- Modify `backend/src/seed-org.ts` — 5 → 10 mills.
- Modify `database.rules.json` — `$taskId` → `$millRunId`.

**Frontend**
- Modify `frontend/src/miller/useMillTimer.ts` — re-key per `millRunId`, add `millRunId` to payload.
- Modify `frontend/src/miller/MillCheckAlert.tsx` — fineness read + 3 remedy actions.
- Create `frontend/src/miller/MillCheckWatcher.tsx` — miller-level overdue-alert watcher.
- Create `frontend/src/tasks/forms/MillingHostForm.tsx` — mill-run management UI.
- Modify `frontend/src/tasks/taskForms.tsx` — register `miller_milling`.
- Modify `frontend/src/tasks/TaskCard.tsx` — drop dead `miller_full_milling_run` timer wiring + label.
- Modify `frontend/src/tasks/TaskQueue.tsx` — mount `MillCheckWatcher`.

---

### Task 1: Backend — MillRun model

**Files:**
- Create: `backend/src/models/MillRun.ts`

- [ ] **Step 1: Write the model**

`backend/src/models/MillRun.ts`:
```ts
import mongoose from 'mongoose'

const HopperLoadSchema = new mongoose.Schema({
  sacks: { type: Number, required: true },
  kgPerSack: { type: Number, required: true },
  kg: { type: Number, required: true },
  at: { type: Date, default: Date.now },
}, { _id: false })

const InRunCheckSchema = new mongoose.Schema({
  at: { type: Date, default: Date.now },
  temperature: { type: Number, required: true },
  fineness: { type: String, enum: ['normal', 'fine', 'coarse'], required: true },
  remedied: { type: Boolean, default: false },
  action: { type: String, enum: ['corrected', 'cooled', null], default: null },
  notes: { type: String, default: '' },
}, { _id: false })

const MillRunSchema = new mongoose.Schema({
  orgId: { type: String, required: true, index: true },
  jobId: { type: mongoose.Schema.Types.ObjectId, ref: 'ProductionJob', required: true, index: true },
  equipmentId: { type: mongoose.Schema.Types.ObjectId, ref: 'Equipment', required: true },
  millNumber: { type: Number, required: true },
  status: {
    type: String,
    enum: ['pre_clean', 'setup', 'trial', 'running', 'cooling', 'stopped', 'post_clean', 'done'],
    default: 'pre_clean',
  },
  preClean: { items: [String], grainVerified: Boolean, at: Date },
  setup: { stoneGapMm: Number, rpm: Number, at: Date },
  trial: { handFeel: { type: String, enum: ['normal', 'fine', 'coarse'] }, notes: String, at: Date },
  hopperLoads: { type: [HopperLoadSchema], default: [] },
  inRunChecks: { type: [InRunCheckSchema], default: [] },
  postClean: { items: [String], at: Date },
  createdBy: { type: String, required: true },
}, { timestamps: true })

MillRunSchema.index({ orgId: 1, jobId: 1, status: 1 })
MillRunSchema.index({ orgId: 1, equipmentId: 1, status: 1 })

export default mongoose.model('MillRun', MillRunSchema)
```

- [ ] **Step 2: Verify it compiles**

Run: `cd backend && npx tsc --noEmit`
Expected: no errors.

- [ ] **Step 3: Commit**

```bash
git add backend/src/models/MillRun.ts
git commit -m "feat: MillRun model (per-machine lifecycle, loads, in-run checks)"
```

---

### Task 2: Backend — Organization.millTempMaxC + ProductionJob.milledTotalKg

**Files:**
- Modify: `backend/src/models/Organization.ts`
- Modify: `backend/src/models/ProductionJob.ts`

- [ ] **Step 1: Add the org setting**

In `backend/src/models/Organization.ts`, inside `settings`, add right after the `jobAtRiskHoursBeforeDeadline` line:
```ts
    millTempMaxC: { type: Number, default: 50 },
```

- [ ] **Step 2: Add milledTotalKg to the job**

In `backend/src/models/ProductionJob.ts`, add a field alongside the other top-level fields (e.g. right after the `batchCode` / quantity fields, before `createdBy`):
```ts
  milledTotalKg: Number,
```

- [ ] **Step 3: Verify it compiles**

Run: `cd backend && npx tsc --noEmit`
Expected: no errors.

- [ ] **Step 4: Commit**

```bash
git add backend/src/models/Organization.ts backend/src/models/ProductionJob.ts
git commit -m "feat: org.settings.millTempMaxC (default 50) + job.milledTotalKg"
```

---

### Task 3: Backend — /mill-runs routes + mount

**Files:**
- Create: `backend/src/routes/millRuns.ts`
- Modify: `backend/src/index.ts`

- [ ] **Step 1: Write the routes**

`backend/src/routes/millRuns.ts`:
```ts
import { Router } from 'express'
import MillRun from '../models/MillRun'
import Equipment from '../models/Equipment'
import ProductionJob from '../models/ProductionJob'
import { requireAuth } from '../middleware/auth'

const router = Router()

// A machine is "busy" if it has a mill-run in any non-done state, in any job.
const BUSY_STATES = ['pre_clean', 'setup', 'trial', 'running', 'cooling', 'stopped', 'post_clean']
const FINENESS = ['normal', 'fine', 'coarse']

async function ownJob(orgId: string, jobId: unknown) {
  if (!jobId) return null
  return ProductionJob.findOne({ _id: jobId as string, orgId })
}

// Free stone mills for the pool picker
router.get('/equipment/available', requireAuth, async (_req, res) => {
  const orgId = res.locals.orgId as string
  const busy = await MillRun.find({ orgId, status: { $in: BUSY_STATES } }).distinct('equipmentId')
  const mills = await Equipment.find({
    orgId, type: 'stone_mill', isActive: true, _id: { $nin: busy },
  }).sort({ machineNumber: 1 })
  res.json(mills)
})

// List a job's mill-runs
router.get('/', requireAuth, async (req, res) => {
  const jobId = req.query.jobId as string
  if (!jobId) return res.status(400).json({ error: 'missing_jobId' })
  const runs = await MillRun.find({ orgId: res.locals.orgId, jobId }).sort({ createdAt: 1 })
  res.json(runs)
})

// Pull a machine into a job (miller only)
router.post('/', requireAuth, async (req, res) => {
  if (res.locals.role !== 'miller') return res.status(403).json({ error: 'forbidden' })
  try {
    const orgId = res.locals.orgId as string
    const job = await ownJob(orgId, req.body?.jobId)
    if (!job) return res.status(404).json({ error: 'job_not_found' })
    const equipment = await Equipment.findOne({ _id: req.body?.equipmentId, orgId, type: 'stone_mill', isActive: true })
    if (!equipment) return res.status(404).json({ error: 'equipment_not_found' })
    const busy = await MillRun.findOne({ orgId, equipmentId: equipment._id, status: { $in: BUSY_STATES } })
    if (busy) return res.status(409).json({ error: 'equipment_busy' })
    const run = await MillRun.create({
      orgId, jobId: job._id, equipmentId: equipment._id,
      millNumber: equipment.get('machineNumber'), status: 'pre_clean', createdBy: res.locals.uid,
    })
    res.json(run)
  } catch (err) {
    console.error('[millrun create]', err)
    res.status(400).json({ error: 'millrun_create_failed' })
  }
})

export default router
```

- [ ] **Step 2: Mount the router**

In `backend/src/index.ts`, add the import alongside the other route imports:
```ts
import millRunsRouter from './routes/millRuns'
```
And the mount alongside the other `app.use('/api/...')` lines:
```ts
app.use('/api/mill-runs', millRunsRouter)
```

- [ ] **Step 3: Verify it compiles**

Run: `cd backend && npx tsc --noEmit`
Expected: no errors.

- [ ] **Step 4: Commit** (do NOT restart the server — the controller handles that)

```bash
git add backend/src/routes/millRuns.ts backend/src/index.ts
git commit -m "feat: /mill-runs pool + create routes (miller-only, busy guard)"
```

---

### Task 4: Backend — mill-run lifecycle transitions, loads, checks, delete

**Files:**
- Modify: `backend/src/routes/millRuns.ts`

- [ ] **Step 1: Add the transition/loads/checks/delete routes**

In `backend/src/routes/millRuns.ts`, add these routes immediately before `export default router`:
```ts
// Allowed status transitions (current -> next)
const TRANSITIONS: Record<string, string[]> = {
  pre_clean: ['setup'],
  setup: ['trial'],
  trial: ['running'],
  running: ['cooling', 'stopped'],
  cooling: ['running'],
  stopped: ['post_clean'],
  post_clean: ['done'],
}

// Advance a mill-run's lifecycle (miller only). Body: { to, data }
router.patch('/:id', requireAuth, async (req, res) => {
  if (res.locals.role !== 'miller') return res.status(403).json({ error: 'forbidden' })
  const to = String(req.body?.to ?? '')
  const data = (req.body?.data ?? {}) as Record<string, unknown>
  try {
    const run = await MillRun.findOne({ _id: req.params.id, orgId: res.locals.orgId })
    if (!run) return res.status(404).json({ error: 'not_found' })
    const from = run.get('status') as string
    if (!TRANSITIONS[from]?.includes(to)) return res.status(409).json({ error: 'bad_transition' })

    const set: Record<string, unknown> = { status: to }
    if (to === 'setup') set.preClean = { items: data.items ?? [], grainVerified: !!data.grainVerified, at: new Date() }
    if (to === 'trial') set.setup = { stoneGapMm: Number(data.stoneGapMm), rpm: Number(data.rpm), at: new Date() }
    if (to === 'running' && from === 'trial') {
      const hf = String(data.handFeel)
      if (!FINENESS.includes(hf)) return res.status(400).json({ error: 'invalid_value' })
      set.trial = { handFeel: hf, notes: typeof data.notes === 'string' ? data.notes : '', at: new Date() }
    }
    if (to === 'done') set.postClean = { items: data.items ?? [], at: new Date() }

    const updated = await MillRun.findOneAndUpdate(
      { _id: run._id, orgId: res.locals.orgId, status: from },
      { $set: set }, { new: true }
    )
    if (!updated) return res.status(409).json({ error: 'state_changed' })
    res.json(updated)
  } catch (err) {
    console.error('[millrun update]', err)
    res.status(400).json({ error: 'millrun_update_failed' })
  }
})

// Append a hopper load (miller only, running only)
router.post('/:id/loads', requireAuth, async (req, res) => {
  if (res.locals.role !== 'miller') return res.status(403).json({ error: 'forbidden' })
  const sacks = Number(req.body?.sacks)
  const kgPerSack = Number(req.body?.kgPerSack)
  if (!Number.isFinite(sacks) || sacks <= 0 || !Number.isFinite(kgPerSack) || kgPerSack <= 0) {
    return res.status(400).json({ error: 'invalid_value' })
  }
  try {
    const updated = await MillRun.findOneAndUpdate(
      { _id: req.params.id, orgId: res.locals.orgId, status: 'running' },
      { $push: { hopperLoads: { sacks, kgPerSack, kg: sacks * kgPerSack, at: new Date() } } },
      { new: true }
    )
    if (!updated) return res.status(409).json({ error: 'not_running' })
    res.json(updated)
  } catch (err) {
    console.error('[millrun load]', err)
    res.status(400).json({ error: 'millrun_load_failed' })
  }
})

// Append an in-run check (miller only, running/cooling)
router.post('/:id/checks', requireAuth, async (req, res) => {
  if (res.locals.role !== 'miller') return res.status(403).json({ error: 'forbidden' })
  const temperature = Number(req.body?.temperature)
  const fineness = String(req.body?.fineness)
  const action = req.body?.action == null ? null : String(req.body.action)
  if (!Number.isFinite(temperature) || !FINENESS.includes(fineness)) return res.status(400).json({ error: 'invalid_value' })
  if (action !== null && !['corrected', 'cooled'].includes(action)) return res.status(400).json({ error: 'invalid_value' })
  try {
    const updated = await MillRun.findOneAndUpdate(
      { _id: req.params.id, orgId: res.locals.orgId, status: { $in: ['running', 'cooling'] } },
      { $push: { inRunChecks: {
        temperature, fineness, action,
        remedied: action === 'corrected',
        notes: typeof req.body?.notes === 'string' ? req.body.notes : '', at: new Date(),
      } } },
      { new: true }
    )
    if (!updated) return res.status(409).json({ error: 'not_active' })
    res.json(updated)
  } catch (err) {
    console.error('[millrun check]', err)
    res.status(400).json({ error: 'millrun_check_failed' })
  }
})

// Remove a mis-added machine (miller only, pre_clean + no loads)
router.delete('/:id', requireAuth, async (req, res) => {
  if (res.locals.role !== 'miller') return res.status(403).json({ error: 'forbidden' })
  try {
    const deleted = await MillRun.findOneAndDelete({
      _id: req.params.id, orgId: res.locals.orgId, status: 'pre_clean', 'hopperLoads.0': { $exists: false },
    })
    if (!deleted) return res.status(409).json({ error: 'not_removable' })
    res.json({ ok: true })
  } catch (err) {
    console.error('[millrun delete]', err)
    res.status(400).json({ error: 'millrun_delete_failed' })
  }
})
```

- [ ] **Step 2: Verify it compiles**

Run: `cd backend && npx tsc --noEmit`
Expected: no errors.

- [ ] **Step 3: Commit**

```bash
git add backend/src/routes/millRuns.ts
git commit -m "feat: mill-run lifecycle transitions, loads, in-run checks, delete"
```

---

### Task 5: Backend — workflow change (collapse milling into one host task)

**Files:**
- Modify: `backend/src/workflows/flour.ts`

- [ ] **Step 1: Replace the milling + sieve-setup block**

In `backend/src/workflows/flour.ts`, replace this block:
```ts
export const flourWorkflow: TaskTemplate[] = [
  // Grain inspection (first task — inventory receipt step removed; grain comes from the job target)
  { taskType: 'qm_grain_inspection', roleRequired: 'quality_manager', sequence: 2, dependsOn: [], displayName: 'Grain Inspection' },
  // Milling — clean the mill first, then set it up.
  { taskType: 'miller_clean_mill_pre_run', roleRequired: 'miller', sequence: 3, dependsOn: ['qm_grain_inspection'], displayName: 'Pre-Run Mill Clean' },
  { taskType: 'miller_mill_setup', roleRequired: 'miller', sequence: 4, dependsOn: ['miller_clean_mill_pre_run'], displayName: 'Mill Setup' },
  { taskType: 'miller_trial_run', roleRequired: 'miller', sequence: 5, dependsOn: ['miller_mill_setup'], displayName: 'Trial Run (2kg)' },
  { taskType: 'qm_trial_psd_check', roleRequired: 'quality_manager', sequence: 6, dependsOn: ['miller_trial_run'], displayName: 'Trial PSD Check' },
  { taskType: 'miller_log_hopper_input', roleRequired: 'miller', sequence: 7, dependsOn: ['qm_trial_psd_check'], displayName: 'Log Hopper Input' },
  { taskType: 'miller_full_milling_run', roleRequired: 'miller', sequence: 8, dependsOn: ['miller_log_hopper_input'], displayName: 'Full Milling Run' },
  { taskType: 'miller_clean_mill_post_run', roleRequired: 'miller', sequence: 9, dependsOn: ['miller_full_milling_run'], displayName: 'Post-Run Mill Clean' },
  // Sieving
  // Depends on the milling run (not the miller's post-run clean) so sieving can
  // start as soon as flour is available, in parallel with mill cleanup.
  { taskType: 'siever_sieve_setup', roleRequired: 'siever', sequence: 10, dependsOn: ['miller_full_milling_run'], displayName: 'Sieve Setup' },
```
with:
```ts
export const flourWorkflow: TaskTemplate[] = [
  // Grain inspection (first task — inventory receipt step removed; grain comes from the job target)
  { taskType: 'qm_grain_inspection', roleRequired: 'quality_manager', sequence: 2, dependsOn: [], displayName: 'Grain Inspection' },
  // Milling — one host task manages many concurrent mills, each its own
  // pre-clean → setup → trial → running ⇄ cooling → stopped → post-clean.
  { taskType: 'miller_milling', roleRequired: 'miller', sequence: 4, dependsOn: ['qm_grain_inspection'], displayName: 'Milling' },
  // Job-level trial PSD — advisory hand-feel, parallel to milling (never gates).
  { taskType: 'qm_trial_psd_check', roleRequired: 'quality_manager', sequence: 6, dependsOn: ['qm_grain_inspection'], displayName: 'Trial PSD Check' },
  // Sieving — depends on the milling host task.
  { taskType: 'siever_sieve_setup', roleRequired: 'siever', sequence: 10, dependsOn: ['miller_milling'], displayName: 'Sieve Setup' },
```

- [ ] **Step 2: Verify it compiles**

Run: `cd backend && npx tsc --noEmit`
Expected: no errors.

- [ ] **Step 3: Commit**

```bash
git add backend/src/workflows/flour.ts
git commit -m "feat: collapse 6 milling tasks into miller_milling host task; parallel trial PSD"
```

---

### Task 6: Backend — milling completion guard + milled-total aggregation

**Files:**
- Modify: `backend/src/services/taskEngine.ts`

- [ ] **Step 1: Import MillRun**

In `backend/src/services/taskEngine.ts`, add to the imports at the top:
```ts
import MillRun from '../models/MillRun'
```

- [ ] **Step 2: Guard completion — all mill-runs must be done**

In `completeTask`, immediately after this line:
```ts
  if (task.status !== 'in_progress') throw new Error('Task is not in progress')
```
add:
```ts
  // Milling host task: cannot complete while any machine is still active.
  if (task.taskType === 'miller_milling') {
    const runs = await MillRun.find({ orgId: task.orgId, jobId: task.jobId })
    if (runs.length === 0 || runs.some(r => (r.get('status') as string) !== 'done')) {
      throw new Error('Mill runs not all done')
    }
  }
```

- [ ] **Step 3: Aggregate milled total on completion**

In `completeTask`, immediately after this line:
```ts
  if (!updated) throw new Error('Task completion failed — state changed concurrently')
```
add:
```ts
  // Milling host task: milled total = sum of all hopper loads across this job's mill-runs.
  if (task.taskType === 'miller_milling') {
    const runs = await MillRun.find({ orgId: task.orgId, jobId: task.jobId })
    const milledTotalKg = runs.reduce(
      (sum, r) => sum + (r.get('hopperLoads') as Array<{ kg: number }>).reduce((a, l) => a + l.kg, 0),
      0
    )
    await ProductionJob.findByIdAndUpdate(task.jobId, { milledTotalKg })
  }
```

- [ ] **Step 4: Verify it compiles**

Run: `cd backend && npx tsc --noEmit`
Expected: no errors.

- [ ] **Step 5: Commit**

```bash
git add backend/src/services/taskEngine.ts
git commit -m "feat: milling completion guard (all mills done) + milledTotalKg aggregation"
```

---

### Task 7: Backend — seed 10 mills + RTDB rules re-key

**Files:**
- Modify: `backend/src/seed-org.ts`
- Modify: `database.rules.json`

- [ ] **Step 1: Seed 10 mills**

In `backend/src/seed-org.ts`, change:
```ts
  const mills = Array.from({ length: 5 }, (_, i) => ({
```
to:
```ts
  const mills = Array.from({ length: 10 }, (_, i) => ({
```

- [ ] **Step 2: Re-key the RTDB timer rules per mill-run**

Replace the entire contents of `database.rules.json` with:
```json
{
  "rules": {
    "timers": {
      "$orgId": {
        ".read": "auth != null && auth.token.orgId === $orgId",
        "$millRunId": {
          ".write": "auth != null && auth.token.orgId === $orgId && newData.child('millerUid').val() === auth.uid",
          ".validate": "newData.hasChildren(['jobId', 'millNumber', 'millerUid', 'millerName', 'startedAt', 'dueAt', 'checkCount', 'status'])",
          "millerUid": { ".validate": "newData.val() === auth.uid" },
          "status": { ".validate": "newData.val() === 'active' || newData.val() === 'checked' || newData.val() === 'stopped'" }
        }
      }
    }
  }
}
```

- [ ] **Step 3: Re-run the org seed** (creates the 5 additional mills)

Run: `cd backend && npx ts-node src/seed-org.ts`
Expected: `Org created` then `Equipment seeded`. Mills 6–10 now exist (1–5 upserted unchanged).

- [ ] **Step 4: Deploy the RTDB rules**

Run: `cd ~/code/mflow && firebase deploy --only database`
Expected: `Deploy complete!` (rules now validate the `$millRunId` node).

- [ ] **Step 5: Commit**

```bash
git add backend/src/seed-org.ts database.rules.json
git commit -m "feat: seed 10 mills; RTDB timer rules keyed per mill-run"
```

---

### Task 8: Frontend — re-key timer hooks per mill-run

**Files:**
- Modify: `frontend/src/miller/useMillTimer.ts`
- Modify: `frontend/src/miller/useAllMillTimers.ts`
- Modify: `frontend/src/miller/MillStatusBar.tsx`

- [ ] **Step 1: Rewrite `useMillTimer.ts` (keyed by `millRunId`)**

Replace the entire contents of `frontend/src/miller/useMillTimer.ts` with:
```ts
import { useEffect, useState } from 'react'
import { ref, set, onValue, off, update } from 'firebase/database'
import { db } from '../firebase'

export interface MillTimerData {
  millRunId: string
  jobId: string
  millNumber: number
  millerUid: string
  millerName: string
  startedAt: number
  dueAt: number
  checkCount: number
  status: 'active' | 'checked' | 'stopped'
  lastCheckAt: number | null
  lastTemperature: number | null
}

export function useMillTimer(orgId: string, millRunId: string) {
  const [timer, setTimer] = useState<MillTimerData | null>(null)

  useEffect(() => {
    if (!millRunId || !orgId) return
    const timerRef = ref(db, `timers/${orgId}/${millRunId}`)
    onValue(timerRef, (snap) => setTimer(snap.val() as MillTimerData | null))
    return () => off(timerRef)
  }, [orgId, millRunId])

  const startTimer = async (data: {
    millRunId: string
    jobId: string
    millNumber: number
    millerUid: string
    millerName: string
  }) => {
    const now = Date.now()
    const timerRef = ref(db, `timers/${orgId}/${data.millRunId}`)
    await set(timerRef, {
      ...data,
      startedAt: now,
      dueAt: now + 45 * 60 * 1000,
      checkCount: 0,
      status: 'active',
      lastCheckAt: null,
      lastTemperature: null,
    } satisfies MillTimerData)
  }

  const resetTimer = async (temperature: number) => {
    const timerRef = ref(db, `timers/${orgId}/${millRunId}`)
    const now = Date.now()
    await update(timerRef, {
      dueAt: now + 45 * 60 * 1000,
      checkCount: (timer?.checkCount ?? 0) + 1,
      status: 'active',
      lastCheckAt: now,
      lastTemperature: temperature,
    })
  }

  const stopTimer = async () => {
    const timerRef = ref(db, `timers/${orgId}/${millRunId}`)
    await update(timerRef, { status: 'stopped' })
  }

  return { timer, startTimer, resetTimer, stopTimer }
}
```

- [ ] **Step 2: Rewrite `useAllMillTimers.ts` (key field → `millRunId`)**

Replace the entire contents of `frontend/src/miller/useAllMillTimers.ts` with:
```ts
import { useEffect, useState } from 'react'
import { ref, onValue, off } from 'firebase/database'
import { db } from '../firebase'
import type { MillTimerData } from './useMillTimer'

export type ActiveMillTimer = MillTimerData

export function useAllMillTimers(orgId: string) {
  const [timers, setTimers] = useState<ActiveMillTimer[]>([])

  useEffect(() => {
    if (!orgId) return
    const timersRef = ref(db, `timers/${orgId}`)
    onValue(timersRef, (snap) => {
      const data = snap.val() as Record<string, MillTimerData> | null
      if (!data) { setTimers([]); return }
      const active = Object.entries(data)
        .filter(([, t]) => t.status === 'active')
        .map(([millRunId, t]) => ({ ...t, millRunId }))
      setTimers(active)
    })
    return () => off(timersRef)
  }, [orgId])

  return timers
}
```

- [ ] **Step 3: Fix the `MillStatusBar` React key**

In `frontend/src/miller/MillStatusBar.tsx`, change:
```tsx
          key={t.taskId}
```
to:
```tsx
          key={t.millRunId}
```

- [ ] **Step 4: Verify it compiles** (TaskCard still references the old hook — expect that to be fixed in Task 11; for now check only these files don't introduce new errors beyond TaskCard)

Run: `cd frontend && npx tsc --noEmit`
Expected: the only errors, if any, are in `TaskCard.tsx` (resolved in Task 11). If other files error, fix before committing.

- [ ] **Step 5: Commit**

```bash
git add frontend/src/miller/useMillTimer.ts frontend/src/miller/useAllMillTimers.ts frontend/src/miller/MillStatusBar.tsx
git commit -m "feat: re-key mill timers per mill-run (millRunId)"
```

---

### Task 9: GET /mill-runs/config + MillCheckAlert remedy UI

**Files:**
- Modify: `backend/src/routes/millRuns.ts`
- Modify: `frontend/src/miller/MillCheckAlert.tsx`

- [ ] **Step 1: Expose the temp threshold (backend)**

In `backend/src/routes/millRuns.ts`, add to the imports:
```ts
import Organization from '../models/Organization'
```
Then add this route immediately before `export default router`:
```ts
// Org milling config for the alert (temp threshold)
router.get('/config', requireAuth, async (_req, res) => {
  const org = await Organization.findOne({ slug: res.locals.orgId })
  res.json({ millTempMaxC: (org?.get('settings')?.millTempMaxC as number) ?? 50 })
})
```

- [ ] **Step 2: Verify backend compiles**

Run: `cd backend && npx tsc --noEmit`
Expected: no errors.

- [ ] **Step 3: Rewrite `MillCheckAlert.tsx` (fineness + remedy actions)**

Replace the entire contents of `frontend/src/miller/MillCheckAlert.tsx` with:
```tsx
import { useState, useEffect } from 'react'
import { startAlarm, stopAlarm } from './audioAlert'

export type CheckAction = 'continue' | 'corrected' | 'cooled' | 'stopped'

export interface CheckResult {
  temperature: number
  fineness: 'normal' | 'fine' | 'coarse'
  action: CheckAction
  notes: string
}

interface Props {
  millNumber: number
  checkCount: number
  tempMaxC: number
  onResolve: (result: CheckResult) => Promise<void>
}

const FINENESS: Array<'normal' | 'fine' | 'coarse'> = ['normal', 'fine', 'coarse']

export default function MillCheckAlert({ millNumber, checkCount, tempMaxC, onResolve }: Props) {
  const [temperature, setTemperature] = useState<number | ''>('')
  const [fineness, setFineness] = useState<'normal' | 'fine' | 'coarse'>('normal')
  const [notes, setNotes] = useState('')
  const [loading, setLoading] = useState(false)

  useEffect(() => { startAlarm(); return () => stopAlarm() }, [])

  const tempHigh = temperature !== '' && Number(temperature) > tempMaxC
  const needsRemedy = tempHigh || fineness !== 'normal'

  const resolve = async (action: CheckAction) => {
    if (temperature === '') return
    setLoading(true)
    stopAlarm()
    try {
      await onResolve({ temperature: Number(temperature), fineness, action, notes })
    } finally {
      setLoading(false)
    }
  }

  return (
    <div className="fixed inset-0 z-50 bg-red-600 flex flex-col items-center justify-center p-6">
      <div className="w-full max-w-sm bg-white rounded-2xl p-6 shadow-2xl">
        <div className="text-center mb-6">
          <div className="text-5xl mb-3">⚠️</div>
          <h1 className="text-2xl font-bold text-gray-900">Mill Check Required</h1>
          <p className="text-gray-500 mt-1">Mill {millNumber} · Check #{checkCount + 1}</p>
        </div>

        <div className="space-y-4">
          <div>
            <label className="text-sm font-medium text-gray-700 block mb-1">
              Mill Temperature (°C) <span className="text-red-500">*</span>
            </label>
            <input
              type="number" value={temperature} autoFocus
              onChange={e => setTemperature(e.target.value === '' ? '' : Number(e.target.value))}
              placeholder={`max ${tempMaxC}`}
              className="w-full border-2 border-gray-300 rounded-lg px-3 py-3 text-lg text-center focus:outline-none focus:border-blue-500"
            />
          </div>

          <div>
            <p className="text-sm font-medium text-gray-700 mb-1">Fineness</p>
            <div className="grid grid-cols-3 gap-2">
              {FINENESS.map(f => (
                <button type="button" key={f} onClick={() => setFineness(f)}
                  className={`rounded-lg py-2 text-sm border capitalize ${fineness === f ? (f === 'normal' ? 'bg-green-600 text-white border-green-600' : 'bg-amber-600 text-white border-amber-600') : 'border-gray-200'}`}>{f}</button>
              ))}
            </div>
          </div>

          <div>
            <label className="text-sm font-medium text-gray-700 block mb-1">Notes (optional)</label>
            <input type="text" value={notes} onChange={e => setNotes(e.target.value)}
              placeholder="Any observations…"
              className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm" />
          </div>

          {needsRemedy ? (
            <div className="space-y-2">
              <p className="text-xs text-amber-700 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2">
                {tempHigh ? `Temperature over ${tempMaxC}°C. ` : ''}{fineness !== 'normal' ? `Grind is ${fineness}. ` : ''}Choose an action.
              </p>
              <button onClick={() => resolve('corrected')} disabled={loading || temperature === ''}
                className="w-full bg-blue-600 text-white rounded-lg py-3 font-bold disabled:opacity-50">Mark corrected (keep running)</button>
              <button onClick={() => resolve('cooled')} disabled={loading || temperature === ''}
                className="w-full bg-orange-600 text-white rounded-lg py-3 font-bold disabled:opacity-50">Halt to cool</button>
              <button onClick={() => resolve('stopped')} disabled={loading || temperature === ''}
                className="w-full bg-gray-700 text-white rounded-lg py-3 font-bold disabled:opacity-50">Stop milling</button>
            </div>
          ) : (
            <button onClick={() => resolve('continue')} disabled={loading || temperature === ''}
              className="w-full bg-blue-600 text-white rounded-lg py-3 text-lg font-bold disabled:opacity-50">
              {loading ? 'Logging…' : 'Log Check & Continue'}
            </button>
          )}
        </div>
      </div>
    </div>
  )
}
```

- [ ] **Step 4: Verify frontend compiles** (TaskCard still uses the old `MillCheckAlert` props — fixed in Task 11; expect errors only there)

Run: `cd frontend && npx tsc --noEmit`
Expected: errors only in `TaskCard.tsx`.

- [ ] **Step 5: Commit**

```bash
git add backend/src/routes/millRuns.ts frontend/src/miller/MillCheckAlert.tsx
git commit -m "feat: GET /mill-runs/config; MillCheckAlert fineness + temp/fineness remedy actions"
```

---

### Task 10: Frontend — miller-level overdue watcher + mount

**Files:**
- Create: `frontend/src/miller/MillCheckWatcher.tsx`
- Modify: `frontend/src/tasks/TaskQueue.tsx`

- [ ] **Step 1: Create the watcher**

`frontend/src/miller/MillCheckWatcher.tsx`:
```tsx
import { useEffect, useState } from 'react'
import { useAuth } from '../auth/AuthContext'
import { useAllMillTimers } from './useAllMillTimers'
import { useMillTimer } from './useMillTimer'
import { apiGet, apiPost, apiPatch } from '../api/client'
import MillCheckAlert, { type CheckResult } from './MillCheckAlert'

// One mounted at a time (keyed by millRunId) so the per-mill-run hook is stable.
function MillCheckHandler({ orgId, millRunId, millNumber, checkCount, tempMaxC, onDone }: {
  orgId: string; millRunId: string; millNumber: number; checkCount: number; tempMaxC: number; onDone: () => void
}) {
  const { resetTimer, stopTimer } = useMillTimer(orgId, millRunId)

  const resolve = async (r: CheckResult) => {
    const action = r.action === 'corrected' ? 'corrected' : r.action === 'cooled' ? 'cooled' : null
    await apiPost(`/mill-runs/${millRunId}/checks`, {
      temperature: r.temperature, fineness: r.fineness, action, notes: r.notes,
    })
    if (r.action === 'cooled') {
      await apiPatch(`/mill-runs/${millRunId}`, { to: 'cooling' }); await stopTimer()
    } else if (r.action === 'stopped') {
      await apiPatch(`/mill-runs/${millRunId}`, { to: 'stopped' }); await stopTimer()
    } else {
      await resetTimer(r.temperature) // 'continue' or 'corrected' — keep running
    }
    onDone()
  }

  return <MillCheckAlert millNumber={millNumber} checkCount={checkCount} tempMaxC={tempMaxC} onResolve={resolve} />
}

export default function MillCheckWatcher() {
  const { user } = useAuth()
  const orgId = user?.role === 'miller' ? (user?.orgId ?? '') : ''
  const timers = useAllMillTimers(orgId)
  const [now, setNow] = useState(Date.now())
  const [tempMaxC, setTempMaxC] = useState(50)

  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(id)
  }, [])

  useEffect(() => {
    if (orgId) apiGet<{ millTempMaxC: number }>('/mill-runs/config')
      .then(c => setTempMaxC(c.millTempMaxC)).catch(() => {})
  }, [orgId])

  if (!orgId) return null
  const overdue = timers.filter(t => t.millerUid === user?.uid).find(t => t.dueAt <= now)
  if (!overdue) return null

  return (
    <MillCheckHandler
      key={overdue.millRunId}
      orgId={orgId}
      millRunId={overdue.millRunId}
      millNumber={overdue.millNumber}
      checkCount={overdue.checkCount}
      tempMaxC={tempMaxC}
      onDone={() => setNow(Date.now())}
    />
  )
}
```

- [ ] **Step 2: Mount it in TaskQueue**

In `frontend/src/tasks/TaskQueue.tsx`, add the import alongside the `MillStatusBar` import:
```ts
import MillCheckWatcher from '../miller/MillCheckWatcher'
```
And render it right after the `<MillStatusBar />` line:
```tsx
      <MillStatusBar />
      <MillCheckWatcher />
```

- [ ] **Step 3: Verify frontend compiles** (TaskCard errors from Tasks 8–9 still expected until Task 11)

Run: `cd frontend && npx tsc --noEmit`
Expected: errors only in `TaskCard.tsx`.

- [ ] **Step 4: Commit**

```bash
git add frontend/src/miller/MillCheckWatcher.tsx frontend/src/tasks/TaskQueue.tsx
git commit -m "feat: miller-level mill-check watcher — surfaces overdue alert across screens"
```

---

### Task 11: Frontend — MillingHostForm, register, TaskCard cleanup

**Files:**
- Modify: `frontend/src/miller/useMillTimer.ts`
- Create: `frontend/src/tasks/forms/MillingHostForm.tsx`
- Modify: `frontend/src/tasks/taskForms.tsx`
- Modify: `frontend/src/tasks/TaskCard.tsx`

- [ ] **Step 1: Add standalone timer-node helpers**

In `frontend/src/miller/useMillTimer.ts`, append after the `useMillTimer` function (the host form starts/stops timers for many mill-runs and can't call the hook per-item):
```ts
// Standalone RTDB writes for callers that aren't a single-timer hook (e.g. the host form).
export async function startMillTimerNode(orgId: string, data: {
  millRunId: string; jobId: string; millNumber: number; millerUid: string; millerName: string
}) {
  const now = Date.now()
  await set(ref(db, `timers/${orgId}/${data.millRunId}`), {
    ...data, startedAt: now, dueAt: now + 45 * 60 * 1000, checkCount: 0,
    status: 'active', lastCheckAt: null, lastTemperature: null,
  } satisfies MillTimerData)
}

export async function stopMillTimerNode(orgId: string, millRunId: string) {
  await update(ref(db, `timers/${orgId}/${millRunId}`), { status: 'stopped' })
}
```

- [ ] **Step 2: Create the host form**

`frontend/src/tasks/forms/MillingHostForm.tsx`:
```tsx
import { useEffect, useState } from 'react'
import type { TaskFormProps } from '../types'
import { useAuth } from '../../auth/AuthContext'
import { apiGet, apiPost, apiPatch, apiDelete } from '../../api/client'
import { startMillTimerNode, stopMillTimerNode } from '../../miller/useMillTimer'

interface HopperLoad { sacks: number; kgPerSack: number; kg: number }
interface MillRun {
  _id: string
  millNumber: number
  status: 'pre_clean' | 'setup' | 'trial' | 'running' | 'cooling' | 'stopped' | 'post_clean' | 'done'
  hopperLoads: HopperLoad[]
}
interface Equip { _id: string; machineNumber: number; name: string }

const PRECLEAN_ITEMS = ['Hopper emptied', 'Stones brushed', 'Residue cleared']
const POSTCLEAN_ITEMS = ['Flour swept', 'Hopper emptied', 'Surfaces wiped']
const FINENESS: Array<'normal' | 'fine' | 'coarse'> = ['normal', 'fine', 'coarse']

export default function MillingHostForm({ task, onSubmit, loading }: TaskFormProps) {
  const { user } = useAuth()
  const orgId = user?.orgId ?? ''
  const jobId = task.jobId?._id ?? ''
  const grain = task.jobId?.grainVariety ?? 'grain'

  const [runs, setRuns] = useState<MillRun[]>([])
  const [avail, setAvail] = useState<Equip[]>([])
  const [busy, setBusy] = useState(false)
  const [gap, setGap] = useState<Record<string, number | ''>>({})
  const [rpm, setRpm] = useState<Record<string, number | ''>>({})
  const [feel, setFeel] = useState<Record<string, 'normal' | 'fine' | 'coarse'>>({})
  const [sacks, setSacks] = useState<Record<string, number | ''>>({})
  const [kgPerSack, setKgPerSack] = useState<Record<string, number | ''>>({})

  const load = () => {
    if (!jobId) return
    apiGet<MillRun[]>(`/mill-runs?jobId=${jobId}`).then(setRuns).catch(() => {})
    apiGet<Equip[]>(`/mill-runs/equipment/available?jobId=${jobId}`).then(setAvail).catch(() => {})
  }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { load() }, [jobId])

  const totalKg = runs.reduce((s, r) => s + r.hopperLoads.reduce((a, l) => a + l.kg, 0), 0)
  const allDone = runs.length > 0 && runs.every(r => r.status === 'done')

  const pull = async (equipmentId: string) => {
    setBusy(true)
    try { await apiPost('/mill-runs', { jobId, equipmentId }); load() }
    catch (e) { console.error(e) } finally { setBusy(false) }
  }
  const patch = async (id: string, to: string, data?: Record<string, unknown>) => {
    setBusy(true)
    try { await apiPatch(`/mill-runs/${id}`, { to, data }); load() }
    catch (e) { console.error(e) } finally { setBusy(false) }
  }
  const startRunning = async (r: MillRun) => {
    setBusy(true)
    try {
      await apiPatch(`/mill-runs/${r._id}`, { to: 'running', data: { handFeel: feel[r._id] ?? 'normal' } })
      await startMillTimerNode(orgId, { millRunId: r._id, jobId, millNumber: r.millNumber, millerUid: user?.uid ?? '', millerName: user?.displayName ?? '' })
      load()
    } catch (e) { console.error(e) } finally { setBusy(false) }
  }
  const resume = async (r: MillRun) => {
    setBusy(true)
    try {
      await apiPatch(`/mill-runs/${r._id}`, { to: 'running' })
      await startMillTimerNode(orgId, { millRunId: r._id, jobId, millNumber: r.millNumber, millerUid: user?.uid ?? '', millerName: user?.displayName ?? '' })
      load()
    } catch (e) { console.error(e) } finally { setBusy(false) }
  }
  const stop = async (r: MillRun) => {
    setBusy(true)
    try { await apiPatch(`/mill-runs/${r._id}`, { to: 'stopped' }); await stopMillTimerNode(orgId, r._id); load() }
    catch (e) { console.error(e) } finally { setBusy(false) }
  }
  const finishClean = async (r: MillRun) => {
    setBusy(true)
    try {
      await apiPatch(`/mill-runs/${r._id}`, { to: 'post_clean' })
      await apiPatch(`/mill-runs/${r._id}`, { to: 'done', data: { items: POSTCLEAN_ITEMS } })
      load()
    } catch (e) { console.error(e) } finally { setBusy(false) }
  }
  const addLoad = async (r: MillRun) => {
    const s = sacks[r._id], k = kgPerSack[r._id]
    if (!s || !k) return
    setBusy(true)
    try { await apiPost(`/mill-runs/${r._id}/loads`, { sacks: Number(s), kgPerSack: Number(k) }); setSacks(p => ({ ...p, [r._id]: '' })); load() }
    catch (e) { console.error(e) } finally { setBusy(false) }
  }
  const remove = async (id: string) => {
    if (!window.confirm('Remove this machine?')) return
    setBusy(true)
    try { await apiDelete(`/mill-runs/${id}`); load() }
    catch (e) { console.error(e) } finally { setBusy(false) }
  }

  return (
    <div className="space-y-3 mt-2">
      <div className="flex items-center justify-between text-xs text-gray-500">
        <span>Mills ({runs.length})</span>
        <span>Milled total: <b>{totalKg} kg</b></span>
      </div>

      {avail.length > 0 && (
        <div>
          <p className="text-xs text-gray-600 mb-1">Pull a machine in</p>
          <div className="flex flex-wrap gap-2">
            {avail.map(e => (
              <button key={e._id} type="button" disabled={busy} onClick={() => pull(e._id)}
                className="text-xs border border-blue-200 text-blue-700 rounded-lg px-3 py-1.5 disabled:opacity-50">+ Mill {e.machineNumber}</button>
            ))}
          </div>
        </div>
      )}

      {runs.map(r => (
        <div key={r._id} className="border border-gray-200 rounded-lg p-3 space-y-2">
          <div className="flex items-center justify-between">
            <p className="font-medium text-sm">Mill {r.millNumber}</p>
            <span className="text-xs text-gray-500 capitalize">{r.status.replace('_', ' ')}</span>
          </div>

          {r.status === 'pre_clean' && (
            <div className="space-y-2">
              <p className="text-xs text-gray-500">Clean & verify for {grain}. (Photo capture added later.)</p>
              <button disabled={busy} onClick={() => patch(r._id, 'setup', { items: PRECLEAN_ITEMS, grainVerified: true })}
                className="w-full bg-blue-600 text-white rounded-lg py-2 text-sm disabled:opacity-50">Pre-clean done → Setup</button>
              <button disabled={busy} onClick={() => remove(r._id)} className="w-full border rounded-lg py-2 text-xs text-red-600">Remove machine</button>
            </div>
          )}

          {r.status === 'setup' && (
            <div className="space-y-2">
              <input type="number" step="0.1" placeholder="Stone gap (mm)" value={gap[r._id] ?? ''}
                onChange={e => setGap(p => ({ ...p, [r._id]: e.target.value === '' ? '' : Number(e.target.value) }))}
                className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm" />
              <input type="number" placeholder="RPM" value={rpm[r._id] ?? ''}
                onChange={e => setRpm(p => ({ ...p, [r._id]: e.target.value === '' ? '' : Number(e.target.value) }))}
                className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm" />
              <button disabled={busy || !gap[r._id] || !rpm[r._id]}
                onClick={() => patch(r._id, 'trial', { stoneGapMm: Number(gap[r._id]), rpm: Number(rpm[r._id]) })}
                className="w-full bg-blue-600 text-white rounded-lg py-2 text-sm disabled:opacity-50">Setup done → Trial</button>
            </div>
          )}

          {r.status === 'trial' && (
            <div className="space-y-2">
              <div className="grid grid-cols-3 gap-2">
                {FINENESS.map(f => (
                  <button type="button" key={f} onClick={() => setFeel(p => ({ ...p, [r._id]: f }))}
                    className={`rounded-lg py-2 text-xs border capitalize ${(feel[r._id] ?? 'normal') === f ? 'bg-green-600 text-white border-green-600' : 'border-gray-200'}`}>{f}</button>
                ))}
              </div>
              {(feel[r._id] ?? 'normal') !== 'normal' && (
                <p className="text-xs text-amber-700">Grind is {feel[r._id]} — adjust gap & re-trial. (Advisory.)</p>
              )}
              <button disabled={busy} onClick={() => startRunning(r)}
                className="w-full bg-green-600 text-white rounded-lg py-2 text-sm disabled:opacity-50">Start running</button>
            </div>
          )}

          {r.status === 'running' && (
            <div className="space-y-2">
              <div className="flex gap-2">
                <input type="number" placeholder="sacks" value={sacks[r._id] ?? ''}
                  onChange={e => setSacks(p => ({ ...p, [r._id]: e.target.value === '' ? '' : Number(e.target.value) }))}
                  className="w-1/2 border border-gray-200 rounded-lg px-3 py-2 text-sm" />
                <input type="number" placeholder="kg/sack" value={kgPerSack[r._id] ?? ''}
                  onChange={e => setKgPerSack(p => ({ ...p, [r._id]: e.target.value === '' ? '' : Number(e.target.value) }))}
                  className="w-1/2 border border-gray-200 rounded-lg px-3 py-2 text-sm" />
              </div>
              <button disabled={busy} onClick={() => addLoad(r)} className="w-full border border-blue-200 text-blue-700 rounded-lg py-2 text-sm disabled:opacity-50">+ Add hopper load</button>
              <p className="text-xs text-gray-500">Loaded: {r.hopperLoads.reduce((a, l) => a + l.kg, 0)} kg · countdown in the Mills bar above.</p>
              <button disabled={busy} onClick={() => stop(r)} className="w-full bg-gray-700 text-white rounded-lg py-2 text-sm disabled:opacity-50">Stop</button>
            </div>
          )}

          {r.status === 'cooling' && (
            <div className="space-y-2">
              <p className="text-xs text-orange-700">Cooling — timer paused.</p>
              <button disabled={busy} onClick={() => resume(r)} className="w-full bg-green-600 text-white rounded-lg py-2 text-sm disabled:opacity-50">Resume</button>
              <button disabled={busy} onClick={() => stop(r)} className="w-full bg-gray-700 text-white rounded-lg py-2 text-sm disabled:opacity-50">Stop</button>
            </div>
          )}

          {r.status === 'stopped' && (
            <button disabled={busy} onClick={() => finishClean(r)} className="w-full bg-blue-600 text-white rounded-lg py-2 text-sm disabled:opacity-50">Post-clean done → Done</button>
          )}

          {r.status === 'done' && <p className="text-xs text-green-700">✓ Done</p>}
        </div>
      ))}

      <button onClick={() => onSubmit({ millRunCount: runs.length, milledTotalKg: totalKg, method: 'milling_host' })}
        disabled={loading || !allDone}
        className="w-full bg-green-600 text-white rounded-lg py-2.5 font-medium disabled:opacity-50">
        {loading ? 'Saving…' : allDone ? 'Complete Milling' : 'Complete Milling (all mills must be done)'}
      </button>
    </div>
  )
}
```

- [ ] **Step 3: Register the host form**

In `frontend/src/tasks/taskForms.tsx`, add the import alongside the other form imports:
```ts
import MillingHostForm from './forms/MillingHostForm'
```
And add the registry entry inside `TASK_FORMS`:
```ts
  miller_milling: MillingHostForm,
```

- [ ] **Step 4: Clean up TaskCard (remove dead milling-run timer wiring)**

Replace the entire contents of `frontend/src/tasks/TaskCard.tsx` with:
```tsx
import { useState } from 'react'
import { apiPost } from '../api/client'
import { useAuth } from '../auth/AuthContext'
import { TASK_FORMS } from './taskForms'
import type { Task } from './types'

export const TASK_DISPLAY: Record<string, string> = {
  qm_grain_inspection: 'Grain Inspection',
  miller_milling: 'Milling',
  miller_mill_setup: 'Mill Setup',
  miller_clean_mill_pre_run: 'Pre-Run Mill Clean',
  miller_trial_run: 'Trial Run (2kg)',
  qm_trial_psd_check: 'Trial PSD Check',
  miller_log_hopper_input: 'Log Hopper Input',
  miller_full_milling_run: 'Full Milling Run',
  miller_clean_mill_post_run: 'Post-Run Mill Clean',
  siever_sieve_setup: 'Sieve Setup',
  siever_confirm_mesh_fitted: 'Confirm Mesh Fitted',
  siever_clean_sieve_pre_run: 'Pre-Run Sieve Clean',
  siever_sieve_run: 'Sieve Run',
  siever_log_choker: 'Log Choker Output',
  qm_flour_moisture_test: 'Flour Moisture Test',
  siever_clean_sieve_post_run: 'Post-Run Sieve Clean',
  qm_qc_gate_1: 'QC Gate 1',
  packer_print_sample_pouches: 'Print Sample Pouches',
  packer_upload_sample_photo: 'Upload Pouch Photo',
  qm_review_batch_code_photo: 'Review Batch Code Photo',
  packer_code_all_pouches: 'Code All Pouches',
  packer_fill_pouches: 'Fill Pouches',
  packer_seal_pouches: 'Seal Pouches',
  qm_metal_detection: 'Metal Detection',
  qm_qc_gate_2: 'QC Gate 2',
  packer_box_and_carton: 'Box & Carton',
  dispatcher_dispatch: 'Dispatch',
}

// Informational notes shown on a task card (for steps where the next action isn't obvious).
const TASK_NOTES: Record<string, string> = {
  miller_clean_mill_pre_run: 'Photo capture for cleaning will be added later.',
}

export default function TaskCard({ task, onComplete }: { task: Task; onComplete: () => void }) {
  const { user } = useAuth()
  const [loading, setLoading] = useState(false)
  const [expanded, setExpanded] = useState(false)

  const product = task.jobId?.product || 'Unknown Product'
  const displayName = TASK_DISPLAY[task.taskType] || task.taskType

  const job = task.jobId
  const fmtDate = (d?: string) => d ? new Date(d).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' }) : ''
  const jobMeta = job ? [
    job.qty != null ? `${job.qty} ${job.unit ?? 'kg'}` : '',
    job.expiryDate ? `exp ${fmtDate(job.expiryDate)}` : '',
    job.clientName || '',
  ].filter(Boolean).join(' · ') : ''

  const handleStart = async () => {
    setLoading(true)
    try {
      await apiPost(`/tasks/${task._id}/start`, { userName: user?.displayName })
      onComplete()
    } catch (err) {
      console.error('Failed to start task', err)
    } finally {
      setLoading(false)
    }
  }

  const handleTapDone = async (completionData: Record<string, unknown> = { method: 'tap_done' }) => {
    setLoading(true)
    try {
      await apiPost(`/tasks/${task._id}/complete`, { completionData, userName: user?.displayName })
      onComplete()
    } catch (err) {
      console.error('Failed to complete task', err)
    } finally {
      setLoading(false)
    }
  }

  const statusColor = task.status === 'in_progress'
    ? 'border-l-orange-400 bg-orange-50'
    : 'border-l-blue-400 bg-white'

  return (
    <div className={`border-l-4 ${statusColor} rounded-lg p-4 shadow-sm`}>
      <div className="flex items-start justify-between cursor-pointer" onClick={() => setExpanded(!expanded)}>
        <div>
          <p className="text-xs text-gray-400 mb-0.5">{product}</p>
          {jobMeta && <p className="text-[11px] text-gray-400 mb-0.5">{jobMeta}</p>}
          <p className="font-semibold text-gray-900">{displayName}</p>
          <span className={`inline-block mt-1 text-xs px-2 py-0.5 rounded-full ${
            task.status === 'in_progress' ? 'bg-orange-100 text-orange-700' : 'bg-blue-100 text-blue-700'
          }`}>
            {task.status === 'in_progress' ? 'In Progress' : 'Ready'}
          </span>
        </div>
        <span className="text-gray-300 text-lg ml-2">{expanded ? '▲' : '▼'}</span>
      </div>

      {expanded && (
        <div className="mt-4 space-y-2">
          {TASK_NOTES[task.taskType] && (
            <p className="text-xs text-blue-700 bg-blue-50 border border-blue-200 rounded-lg px-3 py-2">{TASK_NOTES[task.taskType]}</p>
          )}
          {task.status === 'ready' && (
            <button onClick={handleStart} disabled={loading}
              className="w-full bg-blue-600 text-white rounded-lg py-2.5 font-medium disabled:opacity-50">
              {loading ? 'Starting…' : 'Start Task'}
            </button>
          )}
          {task.status === 'in_progress' && (() => {
            const FormComp = TASK_FORMS[task.taskType]
            if (FormComp) {
              return <FormComp task={task} loading={loading} onSubmit={(data) => handleTapDone(data)} />
            }
            return (
              <button onClick={() => handleTapDone()} disabled={loading}
                className="w-full bg-green-600 text-white rounded-lg py-2.5 font-medium disabled:opacity-50">
                {loading ? 'Saving…' : 'Mark Done'}
              </button>
            )
          })()}
        </div>
      )}
    </div>
  )
}
```

- [ ] **Step 5: Verify it compiles and builds, then commit**

Run: `cd frontend && npx tsc --noEmit && npm run build`
Expected: no type errors (TaskCard errors from Tasks 8–10 are now resolved); build succeeds.

```bash
git add frontend/src/miller/useMillTimer.ts frontend/src/tasks/forms/MillingHostForm.tsx frontend/src/tasks/taskForms.tsx frontend/src/tasks/TaskCard.tsx
git commit -m "feat: MillingHostForm (mill-run management UI); register miller_milling; drop dead milling timer wiring from TaskCard"
```

---

### Task 12: Manual end-to-end verification

No automated tests — verify in the browser. Backend on :4000, frontend on :5173. Re-seed first so a fresh job uses the new workflow.

- [ ] **Step 1: Re-seed a fresh job**
Run: `cd backend && npx ts-node src/seed-test-job.ts`. Log in as `tahsin@` and confirm a new flour job exists.

- [ ] **Step 2: Workflow shape**
The job opens with **Grain Inspection** ready; after the QM completes it, the **Milling** task is ready for the miller, and **Trial PSD Check** is ready for the QM in parallel (never blocks). The old per-step milling tasks (Mill Setup, Trial Run, Log Hopper, Full Milling Run, pre/post clean) are absent. Total task count is 5 fewer than an old job.

- [ ] **Step 3: Pull mills + lifecycle**
As `miller@`, open **Milling**. "Pull a machine in" lists Mills 1–10. Pull Mill 1 and Mill 2. For each: Pre-clean done → Setup (enter gap/rpm) → Trial (pick Normal) → Start running. Confirm a busy mill no longer appears in the picker.

- [ ] **Step 4: Pool exclusivity across jobs**
Seed a second job (`seed-test-job.ts` again), advance it to Milling, open it as the miller — Mills 1 and 2 (busy on job one) are **not** offered; mid-run, pull a free mill (e.g. Mill 3) into job one and confirm it starts at Pre-clean.

- [ ] **Step 5: Loads + milled total**
On a running mill add hopper loads (sacks × kg/sack); the "Loaded" line and the header "Milled total" sum correctly across mills.

- [ ] **Step 6: Timer + multi-mill alert**
With two mills running, confirm the **Mills** status bar shows two countdowns. (To force the alert quickly, temporarily lower `dueAt` in RTDB or wait.) Two overdue mills each surface the full-screen `MillCheckAlert` in turn (audio plays).

- [ ] **Step 7: Temperature remedy**
In the alert, enter a temperature **over** the org `millTempMaxC` (default 50) → remedy buttons appear. **Halt to cool** → the mill shows "Cooling", its countdown leaves the bar; **Resume** → running again with a fresh 45-min timer. Re-trigger and **Mark corrected** → stays running, timer reset. A `fine`/`coarse` fineness also triggers remedy; `normal` + in-range temp shows only "Log Check & Continue".

- [ ] **Step 8: Completion guard + aggregation**
With one mill still running/cooling, **Complete Milling** is disabled. Stop each mill → Post-clean done → Done. Once all mills are Done, **Complete Milling** enables; completing it unlocks **Sieve Setup** and sets `job.milledTotalKg` = sum of all loads (verify in DB).

- [ ] **Step 9: Security**
As a non-miller (e.g. `vedika@`) the `/mill-runs` writes (create/patch/loads/checks/delete) return 403. In RTDB, a write to another miller's `timers/{orgId}/{millRunId}` node is rejected by the rules (millerUid identity guard). All `/mill-runs` reads are org-scoped.

---

## Self-Review

- **Spec coverage:** `MillRun` model + lifecycle incl. `cooling` (Task 1) ✓; pool availability derived from non-`done` mill-runs via `GET /equipment/available` (Task 3) ✓; one-machine-one-job busy guard on create (Task 3) ✓; lifecycle transitions/loads/checks/delete (Task 4) ✓; workflow collapse to `miller_milling` + parallel advisory trial PSD + sieve re-parent (Task 5) ✓; completion guard + `milledTotalKg` aggregation (Task 6) ✓; seed 10 mills + `millTempMaxC` + RTDB re-key (Tasks 2, 7) ✓; timer re-key per mill-run (Task 8) ✓; `GET /mill-runs/config` + alert fineness/remedy with halt-to-cool (Task 9) ✓; miller-level overdue watcher across screens (Task 10) ✓; `MillingHostForm` pull/lifecycle/loads + Complete Milling, register, TaskCard cleanup (Task 11) ✓; new-jobs-only (no migration), photo-later, no Equipment-management UI all left out of scope as specced ✓.
- **Type consistency:** `MillRun.status` enum (`pre_clean|setup|trial|running|cooling|stopped|post_clean|done`) identical in model (Task 1), route `TRANSITIONS` (Task 4), and the frontend `MillRun` interface (Task 11); `MillTimerData` (with `millRunId`) consistent across `useMillTimer`/`useAllMillTimers`/`MillStatusBar`/watcher; `CheckResult`/`CheckAction` from `MillCheckAlert` consumed unchanged in `MillCheckWatcher`; `startMillTimerNode`/`stopMillTimerNode` signatures match their calls in `MillingHostForm`; `GET /mill-runs/config` returns `{ millTempMaxC }` consumed by the watcher.
- **No placeholders:** every code step contains full source; every command lists expected output; no TBD/TODO.
