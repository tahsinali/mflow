# Edit Last Submission Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let a worker reopen a task they completed (owner-only) to fix a mistake, but only while no dependent task has started; the form reopens prefilled with prior data.

**Architecture:** A `reopenTask` engine function reverses a `done` task to `in_progress` (preserving `completionData`) and re-locks the `ready` successors it had unlocked, guarded by a "no started dependents" check. A `GET /tasks/reopenable` feeds a new TaskQueue section; each multi-step form seeds its initial state from `task.completionData` via shared `prior.ts` helpers.

**Tech Stack:** Express 5 + Mongoose (backend), React 19 + Vite + TS + Tailwind v4 (frontend). No test framework — verification is `npx tsc --noEmit` (both ends) + `npm run build` (frontend) + manual browser steps.

**Spec:** `docs/superpowers/specs/2026-06-14-edit-last-submission-design.md`

---

## File Structure

**Backend**
- Modify `backend/src/services/taskEngine.ts` — add `reopenTask(taskId, uid, role)` + `ConfigAuditLog` import.
- Modify `backend/src/routes/tasks.ts` — add `GET /reopenable` and `POST /:id/reopen`.

**Frontend**
- Create `frontend/src/tasks/forms/prior.ts` — prefill helpers (`priorBag`, `priorNum`, `priorEnum`, `priorStr`, `priorChecks`, `priorPsdValues`).
- Modify `frontend/src/tasks/TaskCard.tsx` — export `TASK_DISPLAY`.
- Modify `frontend/src/tasks/TaskQueue.tsx` — fetch `/tasks/reopenable`, render "Recently completed — tap to fix" section.
- Modify 12 forms to prefill from `task.completionData`:
  `MillSetupForm, LogHopperForm, MillPostCleanForm` (miller),
  `GrainInspectionForm, MoistureForm, TrialPSDForm, QCGate1Form` (QM),
  `SieveSetupForm, ConfirmMeshForm, CleaningChecklistForm, LabelDrumsForm, LogChokerForm` (siever).

---

### Task 1: Backend — reopenTask engine function

**Files:**
- Modify: `backend/src/services/taskEngine.ts`

- [ ] **Step 1: Add the ConfigAuditLog import**

At the top of `backend/src/services/taskEngine.ts`, add after the existing imports:
```ts
import ConfigAuditLog from '../models/ConfigAuditLog'
```

- [ ] **Step 2: Add `reopenTask` at the end of the file (before nothing — it's the last function)**

Append this function to `backend/src/services/taskEngine.ts`:
```ts
// Reopen a completed task so its owner can fix a mistake. Only allowed while no
// dependent task has started (in_progress/done) — re-locks the ready successors
// this completion had unlocked, and preserves completionData for form prefill.
export async function reopenTask(taskId: string, uid: string, role: string) {
  const task = await Task.findById(taskId)
  if (!task) throw new Error('Task not found')
  if (task.roleRequired !== role) throw new Error('Role mismatch')
  if (task.assignedTo !== uid) throw new Error('Not the owner')
  if (task.status !== 'done') throw new Error('Task is not done')

  const job = await ProductionJob.findById(task.jobId)
  if (!job || !['pending', 'in_progress'].includes(job.status)) throw new Error('Job not editable')

  const dependents = await Task.find({ jobId: task.jobId, dependsOn: task._id })
  if (dependents.some(d => d.status === 'in_progress' || d.status === 'done')) {
    throw new Error('A later step has already started')
  }

  const now = new Date()
  const reopened = await Task.findOneAndUpdate(
    { _id: taskId, status: 'done', assignedTo: uid },
    { $set: { status: 'in_progress', startedAt: now }, $unset: { completedAt: '', durationMinutes: '' } }
  )
  if (!reopened) throw new Error('Reopen failed — state changed concurrently')

  for (const dep of dependents) {
    if (dep.status === 'ready') {
      await Task.findByIdAndUpdate(dep._id, { $set: { status: 'locked' }, $unset: { readyAt: '' } })
    }
  }

  await ConfigAuditLog.create({
    orgId: task.orgId, scope: 'task', key: String(task._id), param: 'reopened',
    oldValue: task.completionData ?? null, newValue: null, changedBy: uid,
  })
}
```

- [ ] **Step 3: Verify it compiles**

Run: `cd backend && npx tsc --noEmit`
Expected: no errors.

- [ ] **Step 4: Commit**

```bash
git add backend/src/services/taskEngine.ts
git commit -m "feat: reopenTask engine fn (owner-only, blocks if dependent started)"
```

---

### Task 2: Backend — reopen + reopenable routes

**Files:**
- Modify: `backend/src/routes/tasks.ts`

- [ ] **Step 1: Import reopenTask**

In `backend/src/routes/tasks.ts`, change the taskEngine import line:
```ts
import { startTask, completeTask } from '../services/taskEngine'
```
to:
```ts
import { startTask, completeTask, reopenTask } from '../services/taskEngine'
```

- [ ] **Step 2: Add the reopenable list route**

Add this after the existing `GET /waiting` route (before `GET /job/:jobId`):
```ts
// My completed tasks that can still be reopened (no dependent has started)
router.get('/reopenable', requireAuth, async (req, res) => {
  const { orgId, uid } = res.locals
  const done = await Task.find({ orgId, assignedTo: uid, status: 'done' })
    .populate('jobId').sort({ completedAt: -1 })
  const out = []
  for (const t of done) {
    const job = t.jobId as unknown as { status?: string } | null
    if (!job || !['pending', 'in_progress'].includes(job.status ?? '')) continue
    const started = await Task.exists({
      jobId: t.jobId, dependsOn: t._id, status: { $in: ['in_progress', 'done'] },
    })
    if (!started) out.push(t)
  }
  res.json(out)
})
```

- [ ] **Step 3: Add the reopen action route**

Add this after the existing `POST /:id/complete` route (before `export default router`):
```ts
// Reopen a completed task to correct a mistake
router.post('/:id/reopen', requireAuth, async (req, res) => {
  try {
    await reopenTask(req.params.id as string, res.locals.uid, res.locals.role)
    res.json({ ok: true })
  } catch (err) {
    console.error('[task reopen]', err)
    res.status(400).json({ error: 'task_reopen_failed' })
  }
})
```

- [ ] **Step 4: Verify it compiles**

Run: `cd backend && npx tsc --noEmit`
Expected: no errors.

- [ ] **Step 5: Commit** (do NOT restart the server — the controller handles that)

```bash
git add backend/src/routes/tasks.ts
git commit -m "feat: GET /tasks/reopenable + POST /tasks/:id/reopen"
```

---

### Task 3: Frontend — prefill helpers (prior.ts)

**Files:**
- Create: `frontend/src/tasks/forms/prior.ts`

- [ ] **Step 1: Write the helpers**

`frontend/src/tasks/forms/prior.ts`:
```ts
// Prefill helpers for reopened tasks. The reopen flow preserves completionData;
// a fresh task has completionData = {} so these all fall back to empty defaults.
import { PSD_FIELDS, emptyPsdValues } from '../fields/psdFields'
import type { PsdValues } from '../fields/psdFields'

export type Bag = Record<string, unknown>

export const priorBag = (task: { completionData?: Bag }): Bag => task.completionData ?? {}

export const priorNum = (d: Bag, key: string, fallback: number | '' = ''): number | '' =>
  typeof d[key] === 'number' ? (d[key] as number) : fallback

export function priorEnum<T extends string>(d: Bag, key: string, allowed: readonly T[], fallback: T | null = null): T | null {
  return allowed.includes(d[key] as T) ? (d[key] as T) : fallback
}

export const priorStr = (d: Bag, key: string, fallback = ''): string =>
  typeof d[key] === 'string' ? (d[key] as string) : fallback

export const priorChecks = (d: Bag, key = 'checks'): Record<string, boolean> =>
  d[key] && typeof d[key] === 'object' ? { ...(d[key] as Record<string, boolean>) } : {}

export function priorPsdValues(d: Bag): PsdValues {
  const fr = d.fractions && typeof d.fractions === 'object' ? (d.fractions as Bag) : null
  const out = emptyPsdValues()
  if (fr) for (const f of PSD_FIELDS) if (typeof fr[f.key] === 'number') out[f.key] = fr[f.key] as number
  return out
}
```

- [ ] **Step 2: Verify it compiles**

Run: `cd frontend && npx tsc --noEmit`
Expected: no errors.

- [ ] **Step 3: Commit**

```bash
git add frontend/src/tasks/forms/prior.ts
git commit -m "feat: prior.ts prefill helpers for reopened task forms"
```

---

### Task 4: Frontend — TaskQueue "Recently completed" section

**Files:**
- Modify: `frontend/src/tasks/TaskCard.tsx`
- Modify: `frontend/src/tasks/TaskQueue.tsx`

- [ ] **Step 1: Export TASK_DISPLAY from TaskCard**

In `frontend/src/tasks/TaskCard.tsx`, change the declaration line:
```ts
const TASK_DISPLAY: Record<string, string> = {
```
to:
```ts
export const TASK_DISPLAY: Record<string, string> = {
```

- [ ] **Step 2: Add reopenable fetch + render to TaskQueue**

In `frontend/src/tasks/TaskQueue.tsx`:

(2a) Change the api import line:
```ts
import { apiGet } from '../api/client'
```
to:
```ts
import { apiGet, apiPost } from '../api/client'
```

(2b) Add a TaskCard import for the display map (after the existing `import TaskCard from './TaskCard'` line):
```ts
import { TASK_DISPLAY } from './TaskCard'
```

(2c) Add a `Reopenable` interface next to the existing `Waiting` interface:
```ts
interface Reopenable {
  _id: string
  taskType: string
  jobId: { _id: string; product: string } | null
}
```

(2d) Add reopenable state next to the `waiting` state:
```ts
  const [reopenable, setReopenable] = useState<Reopenable[]>([])
```

(2e) Replace the `fetchTasks` body's `Promise.all` block:
```ts
      const [data, wait] = await Promise.all([
        apiGet<Task[]>('/tasks/my'),
        apiGet<Waiting[]>('/tasks/waiting'),
      ])
      setTasks(data)
      setWaiting(wait)
```
with:
```ts
      const [data, wait, reop] = await Promise.all([
        apiGet<Task[]>('/tasks/my'),
        apiGet<Waiting[]>('/tasks/waiting'),
        apiGet<Reopenable[]>('/tasks/reopenable'),
      ])
      setTasks(data)
      setWaiting(wait)
      setReopenable(reop)
```

(2f) Add a `reopen` handler right after the `fetchTasks` function definition (before the `useEffect`):
```ts
  const reopen = async (id: string) => {
    try { await apiPost(`/tasks/${id}/reopen`, {}); fetchTasks() }
    catch (err) { console.error(err) }
  }
```

(2g) Render the section. Immediately after the `{tasks.map(task => (... ))}` block and before the `{!error && waiting.map(...)}` block, insert:
```tsx
        {!error && reopenable.length > 0 && (
          <div className="space-y-2 pt-1">
            <p className="text-xs font-medium text-gray-400 uppercase tracking-wide">Recently completed — tap to fix</p>
            {reopenable.map(t => (
              <div key={t._id} className="flex justify-between items-center bg-white border border-gray-200 rounded-lg px-4 py-3">
                <div>
                  <p className="text-xs text-gray-400">{t.jobId?.product}</p>
                  <p className="text-sm font-medium text-gray-700">{TASK_DISPLAY[t.taskType] ?? t.taskType}</p>
                </div>
                <button onClick={() => reopen(t._id)} className="text-sm text-blue-600">Reopen</button>
              </div>
            ))}
          </div>
        )}
```

- [ ] **Step 3: Verify it compiles and builds**

Run: `cd frontend && npx tsc --noEmit && npm run build`
Expected: no type errors; build succeeds.

- [ ] **Step 4: Commit**

```bash
git add frontend/src/tasks/TaskCard.tsx frontend/src/tasks/TaskQueue.tsx
git commit -m "feat: 'Recently completed — tap to fix' reopen section in TaskQueue"
```

---

### Task 5: Frontend — prefill miller forms

**Files:**
- Modify (full replace): `frontend/src/tasks/MillSetupForm.tsx`
- Modify (full replace): `frontend/src/tasks/forms/LogHopperForm.tsx`
- Modify (full replace): `frontend/src/tasks/forms/MillPostCleanForm.tsx`

- [ ] **Step 1: MillSetupForm** — replace the entire file with:
```tsx
import { useState } from 'react'
import type { TaskFormProps } from './types'
import { priorBag, priorNum } from './forms/prior'

export default function MillSetupForm({ task, onSubmit, loading }: TaskFormProps) {
  const prior = priorBag(task)
  const [millNumber, setMillNumber] = useState<number>(typeof prior.millNumber === 'number' ? prior.millNumber : 1)
  const [stoneGapMm, setStoneGapMm] = useState<number | ''>(priorNum(prior, 'stoneGapMm'))
  const [rpm, setRpm] = useState<number | ''>(priorNum(prior, 'rpm'))

  const handleSubmit = () => {
    if (stoneGapMm === '' || rpm === '') return
    onSubmit({ millNumber, stoneGapMm: Number(stoneGapMm), rpm: Number(rpm), method: 'mill_setup_form' })
  }

  return (
    <div className="space-y-3 mt-3">
      <div>
        <label className="text-xs font-medium text-gray-600 block mb-1">Mill Number</label>
        <select value={millNumber} onChange={e => setMillNumber(Number(e.target.value))}
          className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm">
          {[1, 2, 3, 4, 5].map(n => (<option key={n} value={n}>Mill {n}</option>))}
        </select>
      </div>
      <div>
        <label className="text-xs font-medium text-gray-600 block mb-1">Stone Gap (mm)</label>
        <input type="number" step="0.1" min="0" value={stoneGapMm}
          onChange={e => setStoneGapMm(e.target.value === '' ? '' : Number(e.target.value))}
          placeholder="e.g. 0.5" className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm" />
      </div>
      <div>
        <label className="text-xs font-medium text-gray-600 block mb-1">RPM</label>
        <input type="number" min="0" value={rpm}
          onChange={e => setRpm(e.target.value === '' ? '' : Number(e.target.value))}
          placeholder="e.g. 1440" className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm" />
      </div>
      <button onClick={handleSubmit} disabled={loading || stoneGapMm === '' || rpm === ''}
        className="w-full bg-green-600 text-white rounded-lg py-2.5 font-medium disabled:opacity-50">
        {loading ? 'Saving…' : 'Complete Setup'}
      </button>
    </div>
  )
}
```

- [ ] **Step 2: LogHopperForm** — replace the entire file with:
```tsx
import { useState } from 'react'
import type { TaskFormProps } from '../types'
import { priorBag, priorNum } from './prior'

export default function LogHopperForm({ task, onSubmit, loading }: TaskFormProps) {
  const prior = priorBag(task)
  const [sacks, setSacks] = useState<number | ''>(priorNum(prior, 'sacks'))
  const [kgPerSack, setKgPerSack] = useState<number | ''>(priorNum(prior, 'kgPerSack', 30))

  const totalKg = (sacks === '' ? 0 : Number(sacks)) * (kgPerSack === '' ? 0 : Number(kgPerSack))
  const canSubmit = sacks !== '' && Number(sacks) > 0 && kgPerSack !== '' && Number(kgPerSack) > 0

  return (
    <div className="space-y-3 mt-2">
      <label className="block text-xs text-gray-600">Number of grain sacks
        <input type="number" step="1" min="0" value={sacks}
          onChange={e => setSacks(e.target.value === '' ? '' : Number(e.target.value))}
          placeholder="sacks loaded into hopper" className="mt-1 w-full border border-gray-200 rounded-lg px-3 py-2 text-sm" />
      </label>
      <label className="block text-xs text-gray-600">Kg per sack
        <input type="number" step="0.1" min="0" value={kgPerSack}
          onChange={e => setKgPerSack(e.target.value === '' ? '' : Number(e.target.value))}
          className="mt-1 w-full border border-gray-200 rounded-lg px-3 py-2 text-sm" />
      </label>
      <div className="bg-white rounded-lg p-3 text-center">
        <p className="text-xs text-gray-400">Total hopper input</p>
        <p className="text-2xl font-bold text-green-600">{totalKg.toFixed(1)} kg</p>
      </div>
      <p className="text-xs text-gray-400">Used downstream to compute sieving yield %.</p>
      <button onClick={() => canSubmit && onSubmit({ sacks: Number(sacks), kgPerSack: Number(kgPerSack), totalKg, method: 'log_hopper_form' })}
        disabled={loading || !canSubmit}
        className="w-full bg-green-600 text-white rounded-lg py-2.5 font-medium disabled:opacity-50">
        {loading ? 'Saving…' : 'Save Hopper Input'}
      </button>
    </div>
  )
}
```

- [ ] **Step 3: MillPostCleanForm** — replace the entire file with:
```tsx
import { useState } from 'react'
import type { TaskFormProps } from '../types'
import { priorBag, priorStr } from './prior'

const NOT_DONE_REASONS = [
  'Not required — same grain will be milled next',
  'Not done — other issue',
]

export default function MillPostCleanForm({ task, onSubmit, loading }: TaskFormProps) {
  const prior = priorBag(task)
  const initMode: 'done' | 'not_done' | null = prior.done === true ? 'done' : prior.done === false ? 'not_done' : null
  const [mode, setMode] = useState<'done' | 'not_done' | null>(initMode)
  const [reason, setReason] = useState(priorStr(prior, 'reason'))

  const canSubmit = mode === 'done' || (mode === 'not_done' && reason !== '')

  const submit = () => {
    if (!canSubmit) return
    if (mode === 'done') onSubmit({ done: true, method: 'mill_post_clean_form' })
    else onSubmit({ done: false, reason, method: 'mill_post_clean_form' })
  }

  return (
    <div className="space-y-3 mt-2">
      <p className="text-xs text-gray-600">Post-run mill clean</p>
      <div className="grid grid-cols-2 gap-2">
        <button type="button" onClick={() => setMode('done')}
          className={`rounded-lg py-2 text-sm border ${mode === 'done' ? 'bg-green-600 text-white border-green-600' : 'border-gray-200'}`}>✓ Cleaned</button>
        <button type="button" onClick={() => setMode('not_done')}
          className={`rounded-lg py-2 text-sm border ${mode === 'not_done' ? 'bg-amber-600 text-white border-amber-600' : 'border-gray-200'}`}>Not done</button>
      </div>
      {mode === 'not_done' && (
        <label className="block text-xs text-gray-600">Reason (required)
          <select value={reason} onChange={e => setReason(e.target.value)}
            className="mt-1 w-full border border-gray-200 rounded-lg px-3 py-2 text-sm bg-white">
            <option value="">Select a reason…</option>
            {NOT_DONE_REASONS.map(r => <option key={r} value={r}>{r}</option>)}
          </select>
        </label>
      )}
      <button onClick={submit} disabled={loading || !canSubmit}
        className="w-full bg-green-600 text-white rounded-lg py-2.5 font-medium disabled:opacity-50">
        {loading ? 'Saving…' : 'Save'}
      </button>
    </div>
  )
}
```

- [ ] **Step 4: Verify + commit**

Run: `cd frontend && npx tsc --noEmit && npm run build`
Expected: no type errors; build succeeds.
```bash
git add frontend/src/tasks/MillSetupForm.tsx frontend/src/tasks/forms/LogHopperForm.tsx frontend/src/tasks/forms/MillPostCleanForm.tsx
git commit -m "feat: prefill miller forms from completionData on reopen"
```

---

### Task 6: Frontend — prefill QM forms

**Files:**
- Modify (full replace): `frontend/src/tasks/forms/GrainInspectionForm.tsx`
- Modify (full replace): `frontend/src/tasks/forms/MoistureForm.tsx`
- Modify (full replace): `frontend/src/tasks/forms/TrialPSDForm.tsx`
- Modify (full replace): `frontend/src/tasks/forms/QCGate1Form.tsx`

- [ ] **Step 1: GrainInspectionForm** — replace the entire file with:
```tsx
import { useState } from 'react'
import type { TaskFormProps } from '../types'
import NumberField from '../fields/NumberField'
import { priorBag, priorNum, priorEnum } from './prior'

type Num = number | ''
const NUM_KEYS = ['moisture', 'foreignMatter', 'broken', 'liveInsects', 'weevilled', 'admixture', 'discoloured', 'bulkDensity'] as const

export default function GrainInspectionForm({ task, onSubmit, loading }: TaskFormProps) {
  const prior = priorBag(task)
  const [v, setV] = useState<Record<string, Num>>(() =>
    Object.fromEntries(NUM_KEYS.map(k => [k, priorNum(prior, k)])) as Record<string, Num>)
  const [odour, setOdour] = useState<'normal' | 'musty' | null>(priorEnum(prior, 'odour', ['normal', 'musty'] as const))
  const [result, setResult] = useState<'pass' | 'fail' | null>(priorEnum(prior, 'result', ['pass', 'fail'] as const))
  const set = (k: string) => (val: Num) => setV(prev => ({ ...prev, [k]: val }))

  const fields: [string, string][] = [
    ['moisture', 'Moisture %'], ['foreignMatter', 'Foreign matter %'],
    ['broken', 'Broken / damaged %'], ['liveInsects', 'Live insects (count)'],
    ['weevilled', 'Weevilled %'], ['admixture', 'Admixture %'],
    ['discoloured', 'Discoloured %'], ['bulkDensity', 'Bulk density (kg/L)'],
  ]

  const submit = () => {
    if (!result) return
    const nums = Object.fromEntries(Object.entries(v).map(([k, val]) => [k, val === '' ? null : val]))
    onSubmit({ ...nums, odour, result, method: 'grain_inspection_form' })
  }

  const seg = (active: boolean, red?: boolean) =>
    `border rounded-lg py-2 text-sm ${active ? (red ? 'bg-red-600 text-white' : 'bg-green-600 text-white') : ''}`

  return (
    <div className="space-y-3 mt-2">
      <p className="text-xs font-medium text-gray-500">Record values — you decide the overall result</p>
      <div className="grid grid-cols-2 gap-2">
        {fields.map(([k, label]) => (
          <NumberField key={k} label={label} value={v[k]} onChange={set(k)} />
        ))}
      </div>
      <div>
        <p className="text-xs text-gray-600 mb-1">Odour</p>
        <div className="grid grid-cols-2 gap-2">
          <button type="button" onClick={() => setOdour('normal')} className={seg(odour === 'normal')}>Normal</button>
          <button type="button" onClick={() => setOdour('musty')} className={seg(odour === 'musty', true)}>Musty</button>
        </div>
      </div>
      <div>
        <p className="text-xs text-gray-600 mb-1">Overall result</p>
        <div className="grid grid-cols-2 gap-2">
          <button type="button" onClick={() => setResult('pass')} className={seg(result === 'pass')}>✓ Pass</button>
          <button type="button" onClick={() => setResult('fail')} className={seg(result === 'fail', true)}>✕ Reject</button>
        </div>
      </div>
      {result === 'fail' && <p className="text-xs text-red-600">Submitting will quarantine the lot (qc_hold) and halt the chain.</p>}
      <button onClick={submit} disabled={loading || !result}
        className="w-full bg-green-600 text-white rounded-lg py-2.5 font-medium disabled:opacity-50">
        {loading ? 'Saving…' : 'Submit Inspection'}
      </button>
    </div>
  )
}
```

- [ ] **Step 2: MoistureForm** — replace the entire file with:
```tsx
import { useState } from 'react'
import type { TaskFormProps } from '../types'
import NumberField from '../fields/NumberField'
import PassFailToggle from '../fields/PassFailToggle'
import { priorBag, priorNum, priorEnum } from './prior'

export default function MoistureForm({ task, onSubmit, loading }: TaskFormProps) {
  const prior = priorBag(task)
  const [moisture, setMoisture] = useState<number | ''>(priorNum(prior, 'moisture'))
  const [result, setResult] = useState<'pass' | 'fail' | null>(priorEnum(prior, 'result', ['pass', 'fail'] as const))

  const submit = () => {
    if (moisture === '' || !result) return
    onSubmit({ moisture: Number(moisture), result, method: 'moisture_form' })
  }

  return (
    <div className="space-y-3 mt-2">
      <NumberField label="Moisture %" value={moisture} onChange={setMoisture} placeholder="e.g. 12.0" step="0.1" />
      <PassFailToggle value={result} onChange={setResult} />
      {result === 'fail' && <p className="text-xs text-red-600">Submitting will quarantine the lot (qc_hold).</p>}
      <button onClick={submit} disabled={loading || moisture === '' || !result}
        className="w-full bg-green-600 text-white rounded-lg py-2.5 font-medium disabled:opacity-50">
        {loading ? 'Saving…' : 'Submit'}
      </button>
    </div>
  )
}
```

- [ ] **Step 3: TrialPSDForm** — replace the entire file with:
```tsx
import { useEffect, useState } from 'react'
import type { TaskFormProps } from '../types'
import { apiGet } from '../../api/client'
import PSDTable from '../fields/PSDTable'
import { evaluatePSD } from '../fields/psdFields'
import type { PsdSpec, PsdValues } from '../fields/psdFields'
import { priorBag, priorEnum, priorStr, priorPsdValues } from './prior'

export default function TrialPSDForm({ task, onSubmit, loading }: TaskFormProps) {
  const productKey = task.jobId?.grainVariety ?? ''
  const prior = priorBag(task)
  const [spec, setSpec] = useState<PsdSpec | null>(null)
  const [state, setState] = useState<'loading' | 'ready' | 'unset'>(productKey ? 'loading' : 'unset')
  const [values, setValues] = useState<PsdValues>(priorPsdValues(prior))
  const [override, setOverride] = useState<'pass' | 'fail' | null>(prior.overridden === true ? priorEnum(prior, 'result', ['pass', 'fail'] as const) : null)
  const [notTested, setNotTested] = useState<boolean>(prior.notTested === true)
  const [note, setNote] = useState<string>(priorStr(prior, 'notes'))

  useEffect(() => {
    if (!productKey) return
    apiGet<{ psdSpec?: PsdSpec }>(`/product-config/${productKey}`)
      .then(cfg => { if (cfg.psdSpec) { setSpec(cfg.psdSpec); setState('ready') } else setState('unset') })
      .catch(() => setState('unset'))
  }, [productKey])

  if (state === 'loading') return <p className="text-xs text-gray-400 mt-2">Loading spec…</p>
  if (state === 'unset' || !spec) return (
    <div className="mt-2 bg-gray-50 border border-gray-200 rounded-lg p-3 text-sm text-gray-600">
      ⚠ PSD spec not configured for this product. Ask your manager to set it in Product Config.
    </div>
  )

  const e = evaluatePSD(spec, values)
  const overridden = !notTested && override !== null && override !== e.psdResult
  const finalResult = notTested ? 'not_tested' : (override ?? e.psdResult)
  const needsNote = notTested || overridden
  const canSubmit = notTested
    ? note.trim().length > 0
    : e.complete && (!overridden || note.trim().length > 0)

  const toggleNotTested = () => { setNotTested(v => !v); setOverride(null) }

  const submit = () => {
    if (!canSubmit) return
    if (notTested) {
      onSubmit({ result: 'not_tested', notTested: true, notes: note, method: 'trial_psd_form' })
      return
    }
    onSubmit({
      fractions: e.fractions, totalRecovery: e.totalRecovery, inRangeCount: e.inRangeCount,
      psdResult: e.psdResult, result: finalResult, overridden, notes: note, method: 'trial_psd_form',
    })
  }

  return (
    <div className="space-y-3 mt-2">
      <div className={notTested ? 'opacity-40 pointer-events-none' : ''}>
        <PSDTable spec={spec} values={values} onChange={setValues} />
      </div>
      {!notTested && finalResult === 'fail' && (
        <p className="text-xs text-amber-700 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2">
          Trial out of spec — adjust mill setup before the full run. (Recorded; run not blocked.)
        </p>
      )}
      {!notTested && (
        <div>
          <p className="text-xs text-gray-500 mb-1">Override result (optional)</p>
          <div className="grid grid-cols-2 gap-2">
            <button type="button" onClick={() => setOverride(o => o === 'pass' ? null : 'pass')}
              className={`rounded-lg py-2 text-sm border ${override === 'pass' ? 'bg-green-600 text-white' : 'border-gray-200'}`}>Pass</button>
            <button type="button" onClick={() => setOverride(o => o === 'fail' ? null : 'fail')}
              className={`rounded-lg py-2 text-sm border ${override === 'fail' ? 'bg-red-600 text-white' : 'border-gray-200'}`}>Fail</button>
          </div>
        </div>
      )}
      <button type="button" onClick={toggleNotTested}
        className={`w-full rounded-lg py-2 text-sm border ${notTested ? 'bg-gray-700 text-white border-gray-700' : 'border-gray-200 text-gray-600'}`}>
        {notTested ? '✓ Marked not tested' : 'Mark as not tested'}
      </button>
      {needsNote && (
        <label className="block text-xs text-gray-600">{notTested ? 'Reason not tested (required)' : 'Override reason (required)'}
          <input value={note} onChange={ev => setNote(ev.target.value)}
            className="mt-1 w-full border border-gray-200 rounded-lg px-3 py-2 text-sm" />
        </label>
      )}
      <button onClick={submit} disabled={loading || !canSubmit}
        className="w-full bg-green-600 text-white rounded-lg py-2.5 font-medium disabled:opacity-50">
        {loading ? 'Saving…' : notTested ? 'Save (Not Tested)' : `Save Trial PSD (${finalResult.toUpperCase()})`}
      </button>
    </div>
  )
}
```

- [ ] **Step 4: QCGate1Form** — replace the entire file with:
```tsx
import { useEffect, useState } from 'react'
import type { TaskFormProps } from '../types'
import ChecklistField from '../fields/ChecklistField'
import PassFailToggle from '../fields/PassFailToggle'
import PSDTable from '../fields/PSDTable'
import { apiGet } from '../../api/client'
import { evaluatePSD } from '../fields/psdFields'
import type { PsdSpec, PsdValues } from '../fields/psdFields'
import { priorBag, priorChecks, priorStr, priorEnum, priorPsdValues } from './prior'

const CHECKS = ['Moisture test passed', 'No foreign matter observed', 'Drums labelled correctly']

export default function QCGate1Form({ task, onSubmit, loading }: TaskFormProps) {
  const productKey = task.jobId?.grainVariety ?? ''
  const prior = priorBag(task)
  const [spec, setSpec] = useState<PsdSpec | null>(null)
  const [values, setValues] = useState<PsdValues>(priorPsdValues(prior))
  const [checks, setChecks] = useState<Record<string, boolean>>(priorChecks(prior))
  const [note, setNote] = useState(priorStr(prior, 'note'))
  const [result, setResult] = useState<'pass' | 'fail' | null>(priorEnum(prior, 'result', ['pass', 'fail'] as const))

  useEffect(() => {
    if (!productKey) return
    apiGet<{ psdSpec?: PsdSpec }>(`/product-config/${productKey}`)
      .then(cfg => { if (cfg.psdSpec) setSpec(cfg.psdSpec) }).catch(() => {})
  }, [productKey])

  const e = spec ? evaluatePSD(spec, values) : null
  const psdComplete = !spec || !!e?.complete
  const conflict = !!e && e.complete && result !== null && (result === 'pass') !== (e.psdResult === 'pass')
  const needsNote = result !== null && (!psdComplete || conflict)
  const canSubmit = !!result && (!needsNote || note.trim().length > 0)

  const submit = () => {
    if (!canSubmit || !result) return
    onSubmit({
      checks, note, result, method: 'qc_gate_1_form',
      ...(e ? {
        fractions: e.fractions, totalRecovery: e.totalRecovery,
        inRangeCount: e.inRangeCount, psdResult: e.psdResult,
        psdComplete: e.complete, overridden: conflict,
      } : {}),
    })
  }

  return (
    <div className="space-y-3 mt-2">
      <p className="text-xs font-medium text-gray-500">Particle size distribution</p>
      {spec
        ? <PSDTable spec={spec} values={values} onChange={setValues} />
        : <p className="text-xs text-amber-600">⚠ PSD spec not configured for this product.</p>}
      <p className="text-xs font-medium text-gray-500 pt-1">Confirm before release</p>
      <ChecklistField items={CHECKS} checked={checks} onChange={setChecks} />
      <PassFailToggle value={result} onChange={setResult} passLabel="✓ Release" failLabel="✕ Hold" />
      {result === 'fail' && <p className="text-xs text-red-600">Holding will quarantine the lot (qc_hold).</p>}
      {needsNote ? (
        <label className="block text-xs text-amber-700">
          {conflict ? `Result differs from PSD (${e?.psdResult.toUpperCase()}). Reason (required)` : 'PSD not fully entered — reason (required)'}
          <input value={note} onChange={ev => setNote(ev.target.value)}
            className="mt-1 w-full border border-amber-300 rounded-lg px-3 py-2 text-sm" />
        </label>
      ) : (
        <label className="block text-xs text-gray-600">Note (optional)
          <input value={note} onChange={ev => setNote(ev.target.value)}
            className="mt-1 w-full border border-gray-200 rounded-lg px-3 py-2 text-sm" />
        </label>
      )}
      <button onClick={submit} disabled={loading || !canSubmit}
        className="w-full bg-green-600 text-white rounded-lg py-2.5 font-medium disabled:opacity-50">
        {loading ? 'Saving…' : 'Submit QC Gate'}
      </button>
    </div>
  )
}
```

- [ ] **Step 5: Verify + commit**

Run: `cd frontend && npx tsc --noEmit && npm run build`
Expected: no type errors; build succeeds.
```bash
git add frontend/src/tasks/forms/GrainInspectionForm.tsx frontend/src/tasks/forms/MoistureForm.tsx frontend/src/tasks/forms/TrialPSDForm.tsx frontend/src/tasks/forms/QCGate1Form.tsx
git commit -m "feat: prefill QM forms from completionData on reopen"
```

---

### Task 7: Frontend — prefill siever forms

**Files:**
- Modify (full replace): `frontend/src/tasks/forms/SieveSetupForm.tsx`
- Modify (full replace): `frontend/src/tasks/forms/ConfirmMeshForm.tsx`
- Modify (full replace): `frontend/src/tasks/forms/CleaningChecklistForm.tsx`
- Modify (full replace): `frontend/src/tasks/forms/LabelDrumsForm.tsx`
- Modify (full replace): `frontend/src/tasks/forms/LogChokerForm.tsx`

- [ ] **Step 1: SieveSetupForm** — replace the entire file with:
```tsx
import { useState } from 'react'
import type { TaskFormProps } from '../types'
import ChoiceSelect from '../fields/ChoiceSelect'
import { priorBag, priorStr } from './prior'

export default function SieveSetupForm({ task, onSubmit, loading }: TaskFormProps) {
  const [meshGrade, setMeshGrade] = useState(priorStr(priorBag(task), 'meshGrade', '40'))
  return (
    <div className="space-y-3 mt-2">
      <ChoiceSelect label="Required mesh grade" value={meshGrade} options={['23', '28', '40', '120']} onChange={setMeshGrade} />
      <button onClick={() => onSubmit({ meshGrade, method: 'sieve_setup_form' })} disabled={loading}
        className="w-full bg-green-600 text-white rounded-lg py-2.5 font-medium disabled:opacity-50">
        {loading ? 'Saving…' : 'Confirm Setup'}
      </button>
    </div>
  )
}
```

- [ ] **Step 2: ConfirmMeshForm** — replace the entire file with:
```tsx
import { useEffect, useState } from 'react'
import type { TaskFormProps } from '../types'
import { apiGet } from '../../api/client'
import PassFailToggle from '../fields/PassFailToggle'
import { priorBag, priorEnum } from './prior'

export default function ConfirmMeshForm({ task, onSubmit, loading }: TaskFormProps) {
  const [meshGrade, setMeshGrade] = useState<string>('—')
  const [integrity, setIntegrity] = useState<'pass' | 'fail' | null>(priorEnum(priorBag(task), 'integrity', ['pass', 'fail'] as const))

  useEffect(() => {
    if (!task.jobId) return
    apiGet<{ taskType: string; completionData: Record<string, unknown> }[]>(`/tasks/job/${task.jobId._id}`)
      .then(tasks => {
        const setup = tasks.find(t => t.taskType === 'siever_sieve_setup')
        if (setup?.completionData?.meshGrade) setMeshGrade(String(setup.completionData.meshGrade))
      }).catch(() => {})
  }, [task.jobId])

  return (
    <div className="space-y-3 mt-2">
      <div className="bg-white rounded-lg p-3 text-center"><p className="text-xs text-gray-400">Required mesh</p><p className="text-2xl font-bold">{meshGrade}</p></div>
      <p className="text-xs text-gray-600">Mesh integrity — inspect for tears</p>
      <PassFailToggle value={integrity} onChange={setIntegrity} passLabel="✓ Intact" failLabel="✕ Torn" />
      <button onClick={() => integrity && onSubmit({ meshGrade, integrity, method: 'confirm_mesh_form' })}
        disabled={loading || !integrity}
        className="w-full bg-green-600 text-white rounded-lg py-2.5 font-medium disabled:opacity-50">
        {loading ? 'Saving…' : 'Confirm & Continue'}
      </button>
    </div>
  )
}
```

- [ ] **Step 3: CleaningChecklistForm** — replace the entire file with:
```tsx
import { useState } from 'react'
import type { TaskFormProps } from '../types'
import ChecklistField from '../fields/ChecklistField'
import { priorBag, priorChecks } from './prior'

const ITEMS = ['Sieve body wiped down', 'Mesh brushed clean', 'Collection tray cleared']

export default function CleaningChecklistForm({ task, onSubmit, loading }: TaskFormProps) {
  const [checks, setChecks] = useState<Record<string, boolean>>(priorChecks(priorBag(task)))
  const allDone = ITEMS.every(i => checks[i])
  return (
    <div className="space-y-3 mt-2">
      <ChecklistField items={ITEMS} checked={checks} onChange={setChecks} />
      <p className="text-xs text-gray-300">Photo capture deferred to a later week</p>
      <button onClick={() => onSubmit({ checks, method: 'cleaning_checklist' })} disabled={loading || !allDone}
        className="w-full bg-green-600 text-white rounded-lg py-2.5 font-medium disabled:opacity-50">
        {loading ? 'Saving…' : 'Mark Clean Done'}
      </button>
    </div>
  )
}
```

- [ ] **Step 4: LabelDrumsForm** — replace the entire file with:
```tsx
import { useEffect, useState } from 'react'
import type { TaskFormProps } from '../types'
import { apiGet } from '../../api/client'
import { priorBag, priorNum } from './prior'

export default function LabelDrumsForm({ task, onSubmit, loading }: TaskFormProps) {
  const prior = priorBag(task)
  const productKey = task.jobId?.grainVariety ?? ''
  const productName = task.jobId?.product ?? 'this product'
  const [kgPerDrum, setKgPerDrum] = useState<number | null>(null)
  const [state, setState] = useState<'loading' | 'ready' | 'unset'>(productKey ? 'loading' : 'unset')
  const [drums, setDrums] = useState<number>(typeof prior.fullDrums === 'number' ? prior.fullDrums : 0)
  const [partial, setPartial] = useState<number | ''>(priorNum(prior, 'partialFraction', 0))

  useEffect(() => {
    if (!productKey) return
    apiGet<{ kgPerDrum: number }>(`/product-config/${productKey}`)
      .then(cfg => { setKgPerDrum(cfg.kgPerDrum); setState('ready') })
      .catch(() => setState('unset'))
  }, [productKey])

  if (state === 'loading') return <p className="text-xs text-gray-400 mt-2">Loading config…</p>
  if (state === 'unset') return (
    <div className="mt-2 bg-gray-50 border border-gray-200 rounded-lg p-3 text-sm text-gray-600">
      ⚠ kg/drum not set for {productName}. Weigh a full drum of {productName} flour and ask your manager to configure it.
    </div>
  )

  const flourKg = (drums + (partial === '' ? 0 : Number(partial))) * (kgPerDrum ?? 0)
  return (
    <div className="space-y-3 mt-2">
      <div className="flex items-center justify-between">
        <span className="text-sm text-gray-600">Full drums</span>
        <div className="flex items-center gap-3">
          <button type="button" onClick={() => setDrums(d => Math.max(0, d - 1))} className="w-9 h-9 rounded-lg bg-gray-200 text-lg font-bold">−</button>
          <span className="text-xl font-bold w-8 text-center">{drums}</span>
          <button type="button" onClick={() => setDrums(d => d + 1)} className="w-9 h-9 rounded-lg bg-blue-600 text-white text-lg font-bold">+</button>
        </div>
      </div>
      <label className="block text-xs text-gray-600">Partial last drum (0–1)
        <input type="number" step="0.05" min="0" max="1" value={partial}
          onChange={e => setPartial(e.target.value === '' ? '' : Number(e.target.value))}
          className="mt-1 w-full border border-gray-200 rounded-lg px-3 py-2 text-sm" />
      </label>
      <div className="bg-white rounded-lg p-3 text-center">
        <p className="text-xs text-gray-400">Calculated flour ({productName} · {kgPerDrum} kg/drum)</p>
        <p className="text-2xl font-bold text-green-600">{flourKg.toFixed(1)} kg</p>
      </div>
      <button onClick={() => onSubmit({ fullDrums: drums, partialFraction: partial === '' ? 0 : Number(partial), kgPerDrum, flourKg, method: 'label_drums_form' })}
        disabled={loading} className="w-full bg-green-600 text-white rounded-lg py-2.5 font-medium disabled:opacity-50">
        {loading ? 'Saving…' : 'Save Drums'}
      </button>
    </div>
  )
}
```

- [ ] **Step 5: LogChokerForm** — replace the entire file with:
```tsx
import { useEffect, useState } from 'react'
import type { TaskFormProps } from '../types'
import { apiGet } from '../../api/client'
import { priorBag, priorNum } from './prior'

export default function LogChokerForm({ task, onSubmit, loading }: TaskFormProps) {
  const prior = priorBag(task)
  const [flourKg, setFlourKg] = useState<number>(typeof prior.flourKg === 'number' ? prior.flourKg : 0)
  const [inputKg, setInputKg] = useState<number | ''>(priorNum(prior, 'inputKg'))
  const [chokerKg, setChokerKg] = useState<number | ''>(priorNum(prior, 'chokerKg'))

  useEffect(() => {
    if (!task.jobId) return
    apiGet<{ taskType: string; completionData: Record<string, unknown> }[]>(`/tasks/job/${task.jobId._id}`)
      .then(tasks => {
        const drumsT = tasks.find(t => t.taskType === 'siever_label_flour_drums')
        const hopperT = tasks.find(t => t.taskType === 'miller_log_hopper_input')
        if (typeof drumsT?.completionData?.flourKg === 'number') setFlourKg(drumsT.completionData.flourKg as number)
        if (typeof hopperT?.completionData?.totalKg === 'number') setInputKg(prev => prev === '' ? (hopperT.completionData.totalKg as number) : prev)
      }).catch(() => {})
  }, [task.jobId])

  const inK = inputKg === '' ? 0 : Number(inputKg)
  const chK = chokerKg === '' ? 0 : Number(chokerKg)
  const yieldPct = inK > 0 ? ((flourKg + chK) / inK) * 100 : 0

  return (
    <div className="space-y-3 mt-2">
      <p className="text-xs text-gray-500">Flour logged: <b>{flourKg.toFixed(1)} kg</b></p>
      <label className="block text-xs text-gray-600">Miller input (kg)
        <input type="number" step="0.1" value={inputKg} onChange={e => setInputKg(e.target.value === '' ? '' : Number(e.target.value))}
          className="mt-1 w-full border border-gray-200 rounded-lg px-3 py-2 text-sm" />
      </label>
      <label className="block text-xs text-gray-600">Choker output (kg)
        <input type="number" step="0.1" value={chokerKg} onChange={e => setChokerKg(e.target.value === '' ? '' : Number(e.target.value))}
          className="mt-1 w-full border border-gray-200 rounded-lg px-3 py-2 text-sm" />
      </label>
      <div className="bg-white rounded-lg p-3 text-center">
        <p className="text-xs text-gray-400">Yield % = (flour + choker) ÷ input</p>
        <p className={`text-2xl font-bold ${yieldPct > 0 && yieldPct < 80 ? 'text-red-600' : 'text-green-600'}`}>{yieldPct.toFixed(1)}%</p>
      </div>
      <button onClick={() => chokerKg !== '' && inputKg !== '' && onSubmit({ chokerKg: chK, flourKg, inputKg: inK, yieldPct: Number(yieldPct.toFixed(1)), method: 'log_choker_form' })}
        disabled={loading || chokerKg === '' || inputKg === ''}
        className="w-full bg-green-600 text-white rounded-lg py-2.5 font-medium disabled:opacity-50">
        {loading ? 'Saving…' : 'Save Choker Log'}
      </button>
    </div>
  )
}
```

- [ ] **Step 6: Verify + commit**

Run: `cd frontend && npx tsc --noEmit && npm run build`
Expected: no type errors; build succeeds.
```bash
git add frontend/src/tasks/forms/SieveSetupForm.tsx frontend/src/tasks/forms/ConfirmMeshForm.tsx frontend/src/tasks/forms/CleaningChecklistForm.tsx frontend/src/tasks/forms/LabelDrumsForm.tsx frontend/src/tasks/forms/LogChokerForm.tsx
git commit -m "feat: prefill siever forms from completionData on reopen"
```

---

### Task 8: Manual end-to-end verification

No automated tests — verify in the browser. Backend on :4000, frontend on :5173.

- [ ] **Step 1: Reopen + prefill (same role, no handoff started)**
On a job at a multi-step step, complete a task with real values (e.g. siever **Sieve Setup** mesh = 40). It now appears under **"Recently completed — tap to fix"** in the queue. Tap **Reopen** → the task returns to in-progress and the form opens **prefilled** (mesh shows 40). Change a value, re-submit → succeeds.

- [ ] **Step 2: Blocked once dependent started**
Complete a task that hands off to another role (e.g. QM **Grain Inspection** → unlocks Mill Setup for the miller). As the miller, **Start** the next task. Back as QM, the just-completed Grain Inspection **no longer appears** under "Recently completed" (its dependent is in progress). Direct `POST /tasks/<id>/reopen` returns `task_reopen_failed`.

- [ ] **Step 3: Re-lock of successor**
Reopen a task whose successor is `ready` (not started). Verify in DB the successor flips `ready → locked` while the reopened task is `in_progress`; re-submitting unlocks it again.

- [ ] **Step 4: Owner-only**
Confirm a different user with the same role cannot see/reopen another user's completed task (reopenable list is filtered by `assignedTo`; the route rejects a non-owner with `task_reopen_failed`).

- [ ] **Step 5: Prefill spot-checks across forms**
Reopen and confirm prefill for at least: Log Hopper (sacks + kg/sack), Grain Inspection (the 8 values + odour + result), Trial PSD (fractions + not-tested/override + note), QC Gate 1 (PSD fractions + checks + result + note), Label Drums (full drums + partial), Log Choker (input + choker). Each should reopen showing what was submitted.

- [ ] **Step 6: Audit**
After a reopen, confirm a `configauditlogs` entry with `scope: 'task'`, `param: 'reopened'`, `key` = the task id.

---

## Self-Review

- **Spec coverage:** owner-only reopen of a `done` task with no started dependents → `in_progress`, completionData preserved (Task 1) ✓; re-lock of `ready` successors (Task 1) ✓; `POST /tasks/:id/reopen` + `GET /tasks/reopenable` (Task 2) ✓; reopen audit entry `scope:'task'/param:'reopened'` (Task 1) ✓; prior.ts prefill helpers (Task 3) ✓; "Recently completed — tap to fix" queue section (Task 4) ✓; all 12 multi-step forms prefill from `completionData` (Tasks 5–7: 3 miller + 4 QM + 5 siever) ✓; server-side re-check guards the race (Task 1 `reopenTask` re-queries dependents) ✓.
- **Type consistency:** `reopenTask(taskId, uid, role)` signature matches the route call (Task 2); `Reopenable` interface (Task 4) matches what `GET /tasks/reopenable` returns; `prior.ts` exports (`priorBag/priorNum/priorEnum/priorStr/priorChecks/priorPsdValues`) defined in Task 3 are exactly the names imported by Tasks 5–7; `PsdValues`/`PsdSpec` reused from `psdFields` unchanged; form `method` strings and `completionData` keys match each form's original submit payload (so prefill reads the same keys it writes).
- **No placeholders:** every code step is a full file or exact import/line change; commands have expected output.
