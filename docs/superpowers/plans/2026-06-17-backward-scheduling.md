# Backward-Scheduled Per-Task Due Dates — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Derive a per-task `dueDate` by working backward from a job's dispatch date through org-level per-stage lead-times (working days, skipping off-days + holidays), and flag/clamp rush jobs that have no lead time.

**Architecture:** A pure `scheduling.ts` helper computes per-stage due dates from the dispatch date (`deliveryDeadline`) + org settings. `createTasksForJob` loads the job + org settings internally and stamps each task's `dueDate` from its workflow `stage`, setting `ProductionJob.rushClamped` when any stage clamps to today. The existing day-split (`consolidation.ts`) and urgency sort (`TaskQueue.byUrgency`) switch their date source to `task.dueDate ?? job.deliveryDeadline`, so each role buckets on its own stage horizon. A RUSH badge surfaces clamped jobs; an admin panel edits the offsets/off-days/holidays.

**Tech Stack:** Express 5 + Mongoose (backend), React 19 + Vite + Tailwind v4 (frontend), TypeScript both ends. No automated test framework — the pure helper is verified by a `ts-node` assertion script; everything else by `tsc` + `vite build` + manual browser checks.

**Verification commands (used throughout):**
- Backend types: `cd ~/code/mflow/backend && npx tsc --noEmit`
- Frontend types: `cd ~/code/mflow/frontend && npx tsc -b`
- ts-node script: `cd ~/code/mflow/backend && npx ts-node src/<script>.ts`

**Spec:** `docs/superpowers/specs/2026-06-17-backward-scheduling-design.md`

---

## File Structure

| File | Responsibility | Action |
|------|----------------|--------|
| `backend/src/workflows/flour.ts` | Add `stage` to each task template | Modify |
| `backend/src/models/Organization.ts` | Add `leadTimeOffsetDays`, `weeklyOffDays`, `holidays` to `settings` | Modify |
| `backend/src/services/scheduling.ts` | Pure date math: `subtractWorkingDays`, `computeStageDueDates` | Create |
| `backend/src/test-scheduling.ts` | Assertion script for the helper (the "test") | Create |
| `backend/src/models/Task.ts` | Add `dueDate` | Modify |
| `backend/src/models/ProductionJob.ts` | Add `rushClamped` | Modify |
| `backend/src/services/taskEngine.ts` | Stamp `dueDate` per stage + set `rushClamped` in `createTasksForJob` | Modify |
| `backend/src/routes/admin.ts` | GET + PATCH `/admin/scheduling-config` (plant_manager, audited) | Modify |
| `backend/src/backfill-due-dates.ts` | One-off backfill for open jobs | Create |
| `frontend/src/tasks/types.ts` | Add `dueDate` (Task) + `rushClamped` (job) | Modify |
| `frontend/src/tasks/consolidation.ts` | Bucket on `task.dueDate` | Modify |
| `frontend/src/tasks/TaskQueue.tsx` | `byUrgency` due source + rush boost | Modify |
| `frontend/src/tasks/TaskCard.tsx` | RUSH badge | Modify |
| `frontend/src/tasks/VarietyRunCard.tsx` | RUSH badge on consolidated card | Modify |
| `frontend/src/admin/SystemAdminPage.tsx` | Scheduling config editor | Modify |

---

## Task 1: Tag workflow tasks with a stage

**Files:**
- Modify: `backend/src/workflows/flour.ts`

- [ ] **Step 1: Add `stage` to the `TaskTemplate` interface**

In `backend/src/workflows/flour.ts`, add the field and a `Stage` type:

```ts
export type Stage = 'milling' | 'sieving' | 'packing' | 'dispatch'

export interface TaskTemplate {
  taskType: string
  roleRequired: string
  sequence: number
  dependsOn: string[]
  displayName: string
  stage: Stage
}
```

- [ ] **Step 2: Add `stage` to every entry in `flourWorkflow`**

Tag each task (add `stage: '...'` to each object literal):
- `milling`: `qm_grain_inspection`, `miller_milling`, `qm_trial_psd_check`
- `sieving`: `siever_sieve_setup`, `siever_confirm_mesh_fitted`, `siever_clean_sieve_pre_run`, `siever_sieve_run`, `siever_log_choker`, `qm_flour_moisture_test`, `siever_clean_sieve_post_run`
- `packing`: `qm_release_batch_code`, `packer_print_sample_pouches`, `packer_upload_sample_photo`, `qm_review_batch_code_photo`, `packer_code_all_pouches`, `packer_fill_pouches`, `packer_seal_pouches`, `qm_metal_detection`, `qm_qc_gate_2`, `packer_box_and_carton`
- `dispatch`: `dispatcher_dispatch`

Example for the first two entries:

```ts
  { taskType: 'qm_grain_inspection', roleRequired: 'quality_manager', sequence: 2, dependsOn: [], displayName: 'Grain Inspection', stage: 'milling' },
  { taskType: 'miller_milling', roleRequired: 'miller', sequence: 4, dependsOn: ['qm_grain_inspection'], displayName: 'Milling', stage: 'milling' },
```

- [ ] **Step 3: Verify types compile**

Run: `cd ~/code/mflow/backend && npx tsc --noEmit`
Expected: PASS (no errors). If it errors that some `flourWorkflow` entry is missing `stage`, add it.

- [ ] **Step 4: Commit**

```bash
cd ~/code/mflow && git add backend/src/workflows/flour.ts
git commit -m "feat(scheduling): tag flour workflow tasks with stage"
```

---

## Task 2: Add scheduling config to Organization settings

**Files:**
- Modify: `backend/src/models/Organization.ts`

- [ ] **Step 1: Add the three fields inside `settings`**

In `backend/src/models/Organization.ts`, add to the `settings` object (next to `millCheckIntervalMinutes`):

```ts
    leadTimeOffsetDays: {
      milling:  { type: Number, default: 2 },
      sieving:  { type: Number, default: 2 },
      packing:  { type: Number, default: 1 },
      dispatch: { type: Number, default: 0 },
    },
    weeklyOffDays: { type: [Number], default: [0] }, // JS getDay(): 0=Sun … 6=Sat
    holidays: { type: [String], default: [] },       // ISO 'yyyy-mm-dd'
```

- [ ] **Step 2: Verify types compile**

Run: `cd ~/code/mflow/backend && npx tsc --noEmit`
Expected: PASS.

- [ ] **Step 3: Commit**

```bash
cd ~/code/mflow && git add backend/src/models/Organization.ts
git commit -m "feat(scheduling): add lead-time offsets, off-days, holidays to org settings"
```

---

## Task 3: Pure scheduling helper (with assertion test)

**Files:**
- Create: `backend/src/services/scheduling.ts`
- Create (test): `backend/src/test-scheduling.ts`

- [ ] **Step 1: Write the failing assertion script**

Create `backend/src/test-scheduling.ts`:

```ts
import assert from 'assert'
import { subtractWorkingDays, computeStageDueDates } from './services/scheduling'

const iso = (d: Date) => d.toISOString().slice(0, 10)
const sunOff = { weeklyOffDays: [0], holidays: [] as string[] }

// 2026-06-17 is a Wednesday. 2 working days back (Sun off) = Mon 2026-06-15.
assert.equal(iso(subtractWorkingDays('2026-06-17', 2, sunOff)), '2026-06-15')

// Crossing a Sunday: Mon 2026-06-22 minus 1 working day -> Sat 2026-06-20 (Sun skipped; Sat works).
assert.equal(iso(subtractWorkingDays('2026-06-22', 1, sunOff)), '2026-06-20')

// Holiday skip: 2026-06-16 (Tue) is a holiday; 06-17 minus 1 wd -> 06-15.
assert.equal(iso(subtractWorkingDays('2026-06-17', 1, { weeklyOffDays: [0], holidays: ['2026-06-16'] })), '2026-06-15')

// Offset 0 returns the dispatch date unchanged.
assert.equal(iso(subtractWorkingDays('2026-06-21', 0, sunOff)), '2026-06-21') // even a Sunday

const settings = { leadTimeOffsetDays: { milling: 2, sieving: 2, packing: 1, dispatch: 0 }, weeklyOffDays: [0], holidays: [] as string[] }

// Rush: dispatch today (06-17), mill -2 -> would be in the past -> clamps to today + rushClamped.
const rush = computeStageDueDates('2026-06-17', settings, '2026-06-17')
assert.equal(rush.rushClamped, true)
assert.equal(iso(rush.dueByStage.milling), '2026-06-17')
assert.equal(iso(rush.dueByStage.dispatch), '2026-06-17')

// Normal: dispatch Fri 2026-06-26; mill -2 wd = Wed 06-24, pack -1 wd = Thu 06-25, dispatch = 06-26.
const normal = computeStageDueDates('2026-06-26', settings, '2026-06-17')
assert.equal(normal.rushClamped, false)
assert.equal(iso(normal.dueByStage.milling), '2026-06-24')
assert.equal(iso(normal.dueByStage.packing), '2026-06-25')
assert.equal(iso(normal.dueByStage.dispatch), '2026-06-26')

console.log('✓ scheduling helper assertions passed')
```

- [ ] **Step 2: Run it to verify it fails**

Run: `cd ~/code/mflow/backend && npx ts-node src/test-scheduling.ts`
Expected: FAIL — `Cannot find module './services/scheduling'` (file doesn't exist yet).

- [ ] **Step 3: Implement `scheduling.ts`**

Create `backend/src/services/scheduling.ts`:

```ts
import type { Stage } from '../workflows/flour'

// Date-only math anchored at UTC noon, so tz/DST never push a date across a day boundary.
function toUtcNoon(d: Date | string): Date {
  const s = typeof d === 'string' ? d.slice(0, 10) : d.toISOString().slice(0, 10)
  return new Date(`${s}T12:00:00.000Z`)
}
function isoDate(d: Date): string {
  return d.toISOString().slice(0, 10)
}
function addDays(d: Date, n: number): Date {
  const x = new Date(d)
  x.setUTCDate(x.getUTCDate() + n)
  return x
}

export interface WorkingDayConfig {
  weeklyOffDays: number[] // 0=Sun … 6=Sat
  holidays: string[]      // ISO 'yyyy-mm-dd'
}

export function isWorkingDay(d: Date, cfg: WorkingDayConfig): boolean {
  return !cfg.weeklyOffDays.includes(d.getUTCDay()) && !cfg.holidays.includes(isoDate(d))
}

// Step back `n` working days from the dispatch date. Offset 0 returns the dispatch date itself.
export function subtractWorkingDays(dispatch: Date | string, n: number, cfg: WorkingDayConfig): Date {
  let d = toUtcNoon(dispatch)
  let remaining = n
  while (remaining > 0) {
    d = addDays(d, -1)
    if (isWorkingDay(d, cfg)) remaining--
  }
  return d
}

export interface SchedulingSettings {
  leadTimeOffsetDays: Record<Stage, number>
  weeklyOffDays: number[]
  holidays: string[]
}

// Per-stage due dates working backward from dispatch; clamp any past date to today (rush).
export function computeStageDueDates(
  dispatch: Date | string,
  settings: SchedulingSettings,
  today: Date | string,
): { dueByStage: Record<Stage, Date>; rushClamped: boolean } {
  const cfg: WorkingDayConfig = { weeklyOffDays: settings.weeklyOffDays, holidays: settings.holidays }
  const todayNoon = toUtcNoon(today)
  const stages: Stage[] = ['milling', 'sieving', 'packing', 'dispatch']
  const dueByStage = {} as Record<Stage, Date>
  let rushClamped = false
  for (const stage of stages) {
    const raw = subtractWorkingDays(dispatch, settings.leadTimeOffsetDays[stage] ?? 0, cfg)
    if (raw.getTime() < todayNoon.getTime()) {
      rushClamped = true
      dueByStage[stage] = todayNoon
    } else {
      dueByStage[stage] = raw
    }
  }
  return { dueByStage, rushClamped }
}
```

- [ ] **Step 4: Run the assertion script to verify it passes**

Run: `cd ~/code/mflow/backend && npx ts-node src/test-scheduling.ts`
Expected: PASS — prints `✓ scheduling helper assertions passed`.

- [ ] **Step 5: Verify types compile**

Run: `cd ~/code/mflow/backend && npx tsc --noEmit`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
cd ~/code/mflow && git add backend/src/services/scheduling.ts backend/src/test-scheduling.ts
git commit -m "feat(scheduling): pure working-day backward-schedule helper + assertions"
```

---

## Task 4: Add `dueDate` (Task) and `rushClamped` (ProductionJob)

**Files:**
- Modify: `backend/src/models/Task.ts`
- Modify: `backend/src/models/ProductionJob.ts`

- [ ] **Step 1: Add `dueDate` to the Task schema**

In `backend/src/models/Task.ts`, add alongside the other date fields (e.g. near `readyAt`):

```ts
  dueDate: Date, // backward-scheduled stage due date; absent on legacy tasks
```

- [ ] **Step 2: Add `rushClamped` to the ProductionJob schema**

In `backend/src/models/ProductionJob.ts`, add near `priority`:

```ts
  rushClamped: { type: Boolean, default: false }, // true if any stage's due date clamped to today
```

- [ ] **Step 3: Verify types compile**

Run: `cd ~/code/mflow/backend && npx tsc --noEmit`
Expected: PASS.

- [ ] **Step 4: Commit**

```bash
cd ~/code/mflow && git add backend/src/models/Task.ts backend/src/models/ProductionJob.ts
git commit -m "feat(scheduling): add Task.dueDate and ProductionJob.rushClamped"
```

---

## Task 5: Stamp due dates + rush flag at job creation

**Files:**
- Modify: `backend/src/services/taskEngine.ts` (function `createTasksForJob`, lines ~31-67)

`createTasksForJob(jobId, orgId, productCategory)` keeps its signature — it loads the job + org
settings itself, so no caller changes are needed.

- [ ] **Step 1: Add imports at the top of `taskEngine.ts`**

Add to the existing import block:

```ts
import Organization from '../models/Organization'
import { computeStageDueDates, SchedulingSettings } from './scheduling'
```

- [ ] **Step 2: Compute stage due dates before `Task.insertMany`**

Inside `createTasksForJob`, after `const template = workflowMap[productCategory]` (and its guard),
before the `Task.insertMany` call, add:

```ts
  // Backward-schedule per-stage due dates from the job's dispatch date (deliveryDeadline).
  const job = await ProductionJob.findById(jobId)
  const org = await Organization.findOne({ slug: orgId })
  const s = org?.get('settings') as any
  let dueByStage: Record<string, Date> | null = null
  let rushClamped = false
  if (job?.deliveryDeadline && s) {
    const sched: SchedulingSettings = {
      leadTimeOffsetDays: s.leadTimeOffsetDays ?? { milling: 2, sieving: 2, packing: 1, dispatch: 0 },
      weeklyOffDays: s.weeklyOffDays ?? [0],
      holidays: s.holidays ?? [],
    }
    const result = computeStageDueDates(job.deliveryDeadline, sched, new Date())
    dueByStage = result.dueByStage
    rushClamped = result.rushClamped
  }
```

- [ ] **Step 3: Set `dueDate` in the `insertMany` map**

In the `template.map(t => ({ ... }))` passed to `Task.insertMany`, add a `dueDate` field:

```ts
      completionData: {},
      dueDate: dueByStage ? dueByStage[t.stage] : undefined,
```

- [ ] **Step 4: Set `rushClamped` on the job after tasks are created**

After the root-task unlock loop, before `return createdTasks`, add:

```ts
  if (rushClamped) {
    await ProductionJob.findByIdAndUpdate(jobId, { rushClamped: true })
  }
```

- [ ] **Step 5: Verify types compile**

Run: `cd ~/code/mflow/backend && npx tsc --noEmit`
Expected: PASS.

- [ ] **Step 6: Manual smoke test — create a job and inspect a task**

Restart backend (ts-node has no hot reload):
`cd ~/code/mflow/backend && lsof -ti tcp:4000 | xargs kill -9 2>/dev/null; npm run dev` (or `~/code/mflow/dev.sh`).
Then create a job via the UI (plant_manager, dispatch ~5 days out) and confirm in MongoDB that its
milling tasks have a `dueDate` ~2 working days before the dispatch date, and a same-day job sets
`rushClamped: true`. (Use the MongoDB MCP `find` on `tasks` / `productionjobs`, or `/admin`.)

- [ ] **Step 7: Commit**

```bash
cd ~/code/mflow && git add backend/src/services/taskEngine.ts
git commit -m "feat(scheduling): stamp per-stage dueDate + rushClamped on job creation"
```

---

## Task 6: Admin scheduling-config routes (GET + PATCH)

**Files:**
- Modify: `backend/src/routes/admin.ts`

- [ ] **Step 1: Add a GET route returning current scheduling config**

In `backend/src/routes/admin.ts`, add (before `export default router`):

```ts
const DEFAULT_OFFSETS = { milling: 2, sieving: 2, packing: 1, dispatch: 0 }

router.get('/scheduling-config', requireAuth, async (_req, res) => {
  if (!requirePlantManager(res)) return res.status(403).json({ error: 'forbidden' })
  const org = await Organization.findOne({ slug: res.locals.orgId })
  const s = org?.get('settings') as any
  res.json({
    leadTimeOffsetDays: s?.leadTimeOffsetDays ?? DEFAULT_OFFSETS,
    weeklyOffDays: s?.weeklyOffDays ?? [0],
    holidays: s?.holidays ?? [],
  })
})
```

- [ ] **Step 2: Add a PATCH route with validation + audit**

```ts
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/

router.patch('/scheduling-config', requireAuth, async (req, res) => {
  if (!requirePlantManager(res)) return res.status(403).json({ error: 'forbidden' })
  const body = req.body ?? {}
  const set: Record<string, unknown> = {}

  if (body.leadTimeOffsetDays) {
    const o = body.leadTimeOffsetDays
    for (const k of ['milling', 'sieving', 'packing', 'dispatch']) {
      const v = Number(o[k])
      if (!Number.isInteger(v) || v < 0 || v > 30) return res.status(400).json({ error: 'invalid_offset' })
    }
    set['settings.leadTimeOffsetDays'] = {
      milling: Number(o.milling), sieving: Number(o.sieving),
      packing: Number(o.packing), dispatch: Number(o.dispatch),
    }
  }
  if (body.weeklyOffDays) {
    if (!Array.isArray(body.weeklyOffDays) ||
        !body.weeklyOffDays.every((d: unknown) => Number.isInteger(d) && (d as number) >= 0 && (d as number) <= 6)) {
      return res.status(400).json({ error: 'invalid_off_days' })
    }
    set['settings.weeklyOffDays'] = body.weeklyOffDays
  }
  if (body.holidays) {
    if (!Array.isArray(body.holidays) || !body.holidays.every((h: unknown) => typeof h === 'string' && ISO_DATE.test(h))) {
      return res.status(400).json({ error: 'invalid_holidays' })
    }
    set['settings.holidays'] = body.holidays
  }
  if (Object.keys(set).length === 0) return res.status(400).json({ error: 'nothing_to_update' })

  try {
    await Organization.findOneAndUpdate({ slug: res.locals.orgId }, { $set: set })
    await ConfigAuditLog.create({
      orgId: res.locals.orgId, scope: 'org_settings', param: 'scheduling_config',
      oldValue: '', newValue: JSON.stringify(set), changedBy: res.locals.displayName || res.locals.uid,
    })
    res.json({ ok: true })
  } catch (err) {
    console.error('[scheduling-config update]', err)
    res.status(400).json({ error: 'config_update_failed' })
  }
})
```

- [ ] **Step 3: Verify types compile**

Run: `cd ~/code/mflow/backend && npx tsc --noEmit`
Expected: PASS. (`Organization`, `ConfigAuditLog`, `requireAuth`, `requirePlantManager` are already imported in `admin.ts`.)

- [ ] **Step 4: Commit**

```bash
cd ~/code/mflow && git add backend/src/routes/admin.ts
git commit -m "feat(scheduling): admin GET/PATCH scheduling-config (plant_manager, audited)"
```

---

## Task 7: Frontend types — `dueDate` + `rushClamped`

**Files:**
- Modify: `frontend/src/tasks/types.ts`

- [ ] **Step 1: Add `dueDate` to `Task` and `rushClamped` to the job**

In `frontend/src/tasks/types.ts`, update the `Task` interface:

```ts
export interface Task {
  _id: string
  taskType: string
  roleRequired: string
  status: string
  sequence: number
  dueDate?: string // backward-scheduled stage due date (ISO); absent on legacy tasks
  jobId: {
    _id: string; product: string; grainVariety?: string; qty?: number; unit?: string
    clientName?: string; expiryDate?: string; deliveryDeadline?: string
    targetUnits?: number; packSizeGrams?: number; packForm?: string; batchCode?: string; mfgDate?: string
    milledTotalKg?: number
    packedUnits?: number; cartonCount?: number; packedTotalKg?: number
    rushClamped?: boolean
  } | null
  completionData: Record<string, unknown>
}
```

- [ ] **Step 2: Verify types compile**

Run: `cd ~/code/mflow/frontend && npx tsc -b`
Expected: PASS.

- [ ] **Step 3: Commit**

```bash
cd ~/code/mflow && git add frontend/src/tasks/types.ts
git commit -m "feat(scheduling): add dueDate + rushClamped to frontend Task types"
```

---

## Task 8: Bucket the day-split on the task's stage due date

**Files:**
- Modify: `frontend/src/tasks/consolidation.ts` (function `jobDeadline`, lines ~52-58)

- [ ] **Step 1: Prefer `task.dueDate` over the job deadline**

In `frontend/src/tasks/consolidation.ts`, change `jobDeadline` to read the task's own stage due
date first, falling back to the job deadline:

```ts
// Bucketing date (ms) for a task — its backward-scheduled stage due date, falling back to the
// job's delivery deadline for legacy tasks. Missing -> +Infinity for sorting.
function jobDeadline(task: Task): number {
  const raw = task.dueDate ?? task.jobId?.deliveryDeadline
  if (!raw) return Infinity
  const ms = Date.parse(raw)
  return Number.isNaN(ms) ? Infinity : ms
}
```

(No other changes — the day-split, lead selection, and card sort all flow from `jobDeadline`, so
each role's queue now buckets on its own stage horizon.)

- [ ] **Step 2: Verify types compile**

Run: `cd ~/code/mflow/frontend && npx tsc -b`
Expected: PASS.

- [ ] **Step 3: Commit**

```bash
cd ~/code/mflow && git add frontend/src/tasks/consolidation.ts
git commit -m "feat(scheduling): bucket miller/siever day-split on task stage due date"
```

---

## Task 9: Urgency sort — stage due source + rush boost

**Files:**
- Modify: `frontend/src/tasks/TaskQueue.tsx` (function `byUrgency`, lines ~24-35)

- [ ] **Step 1: Add `rushClamped` to the local `Task` view type**

In `TaskQueue.tsx`, the local job augmentation currently adds `priority`. Extend it:

```ts
type Task = BaseTask & {
  readyAt?: string
  jobId: (NonNullable<BaseTask['jobId']> & { priority?: string; rushClamped?: boolean }) | null
}
```

- [ ] **Step 2: Update `byUrgency` — rush first, then stage due date**

Replace the body of `byUrgency`:

```ts
function byUrgency(a: Task, b: Task): number {
  const pa = PRIORITY_RANK[a.jobId?.priority ?? 'normal'] ?? 1
  const pb = PRIORITY_RANK[b.jobId?.priority ?? 'normal'] ?? 1
  if (pa !== pb) return pa - pb
  // Rush-clamped jobs surface above non-rush at the same priority.
  const rra = a.jobId?.rushClamped ? 0 : 1
  const rrb = b.jobId?.rushClamped ? 0 : 1
  if (rra !== rrb) return rra - rrb
  // Stage due date (falls back to job deadline, then expiry) for legacy tasks.
  const da = ts(a.dueDate ?? a.jobId?.deliveryDeadline ?? a.jobId?.expiryDate)
  const db = ts(b.dueDate ?? b.jobId?.deliveryDeadline ?? b.jobId?.expiryDate)
  if (da !== db) return da - db
  const ra = ts(a.readyAt), rb = ts(b.readyAt)
  if (ra !== rb) return ra - rb
  return a.sequence - b.sequence
}
```

- [ ] **Step 3: Verify types compile**

Run: `cd ~/code/mflow/frontend && npx tsc -b`
Expected: PASS.

- [ ] **Step 4: Commit**

```bash
cd ~/code/mflow && git add frontend/src/tasks/TaskQueue.tsx
git commit -m "feat(scheduling): urgency sort uses stage due date + boosts rush jobs"
```

---

## Task 10: RUSH badge on task + consolidated cards

**Files:**
- Modify: `frontend/src/tasks/TaskCard.tsx` (header block, lines ~107-118)
- Modify: `frontend/src/tasks/VarietyRunCard.tsx` (card header / `row1`)

- [ ] **Step 1: Add the RUSH badge to `TaskCard`**

In `frontend/src/tasks/TaskCard.tsx`, inside the header `<div>` (where `product` / `displayName`
render), add a badge when the job is rush-clamped. Place it just before the status pill:

```tsx
          {job?.rushClamped && (
            <span className="inline-block mt-1 mr-1 text-[10px] font-bold tracking-wide px-2 py-0.5 rounded-full bg-red-600 text-white">RUSH</span>
          )}
```

(`job` is already derived in `TaskCard` from `task.jobId`. If the local job type doesn't include
`rushClamped`, it inherits from the shared `Task` type updated in Task 7.)

- [ ] **Step 2: Add the RUSH badge to `VarietyRunCard`**

In `frontend/src/tasks/VarietyRunCard.tsx`, in the card header row (the `row1` with the variety
name + ship badge), render a RUSH badge when any contributing job is rush-clamped. Near the top of
the component, derive the flag:

```tsx
  const isRush = run.tasks.some((t) => t.jobId?.rushClamped)
```

Then in the header, before the ship badge:

```tsx
        {isRush && (
          <span className="text-[10px] font-bold tracking-wide px-2 py-0.5 rounded-full bg-red-600 text-white">RUSH</span>
        )}
```

(If `VarietyRunCard` uses inline-styled spans rather than Tailwind, match the local style — use the
`.rushb` look from `wireframes/miller-queue-scheduled.html`: red background, white text, pill.)

- [ ] **Step 3: Verify types compile + build**

Run: `cd ~/code/mflow/frontend && npx tsc -b`
Expected: PASS.

- [ ] **Step 4: Commit**

```bash
cd ~/code/mflow && git add frontend/src/tasks/TaskCard.tsx frontend/src/tasks/VarietyRunCard.tsx
git commit -m "feat(scheduling): RUSH badge on task and consolidated variety cards"
```

---

## Task 11: Admin scheduling editor (SystemAdminPage)

**Files:**
- Modify: `frontend/src/admin/SystemAdminPage.tsx`

Reference design: `wireframes/admin-leadtime-config.html`. Use Tailwind (the page already does).

- [ ] **Step 1: Add scheduling-config state + load it**

Near the other `useState` hooks in `SystemAdminPage`, add:

```tsx
  type Sched = { leadTimeOffsetDays: { milling: number; sieving: number; packing: number; dispatch: number }; weeklyOffDays: number[]; holidays: string[] }
  const [sched, setSched] = useState<Sched | null>(null)
  const [newHol, setNewHol] = useState('')
```

In the existing `load()` async function, add:

```tsx
    setSched(await apiGet<Sched>('/admin/scheduling-config'))
```

- [ ] **Step 2: Add a save handler**

Add near the other handlers (e.g. next to `saveInterval`):

```tsx
  const saveSched = async () => {
    if (!sched) return
    await apiPatch('/admin/scheduling-config', sched)
    await load()
    alert('Scheduling settings saved.')
  }
```

- [ ] **Step 3: Render the scheduling section**

Add a section in the page body (anywhere among the existing cards):

```tsx
      {sched && (
        <section className="bg-white rounded-lg p-4 shadow-sm mt-4">
          <h2 className="font-semibold text-gray-900 mb-1">Scheduling · Lead Times</h2>
          <p className="text-xs text-gray-500 mb-3">Working days before dispatch each stage is due. Drives backward-scheduled task due dates for new jobs.</p>

          <div className="grid grid-cols-4 gap-2 mb-4">
            {(['milling', 'sieving', 'packing', 'dispatch'] as const).map((k) => (
              <label key={k} className="text-center border border-gray-200 rounded-lg p-2">
                <span className="block text-xs font-medium capitalize">{k}</span>
                <span className="text-gray-400">−</span>
                <input type="number" min={0} max={30} value={sched.leadTimeOffsetDays[k]}
                  onChange={(e) => setSched({ ...sched, leadTimeOffsetDays: { ...sched.leadTimeOffsetDays, [k]: Number(e.target.value) } })}
                  className="w-12 border border-gray-200 rounded text-center" />
              </label>
            ))}
          </div>

          <p className="text-xs font-medium mb-1">Weekly off-days</p>
          <div className="flex gap-1.5 mb-4">
            {['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].map((d, i) => {
              const on = sched.weeklyOffDays.includes(i)
              return (
                <button key={d} onClick={() => setSched({ ...sched, weeklyOffDays: on ? sched.weeklyOffDays.filter((x) => x !== i) : [...sched.weeklyOffDays, i] })}
                  className={`px-3 py-1.5 rounded-lg text-xs border ${on ? 'bg-red-50 border-red-200 text-red-600 font-semibold' : 'bg-white border-gray-200 text-gray-500'}`}>{d}</button>
              )
            })}
          </div>

          <p className="text-xs font-medium mb-1">Holidays ({sched.holidays.length})</p>
          <div className="space-y-1 max-h-48 overflow-y-auto mb-2">
            {sched.holidays.slice().sort().map((h) => (
              <div key={h} className="flex items-center gap-2 border border-gray-200 rounded-lg px-3 py-1.5 text-sm">
                <span className="font-medium tabular-nums">{h}</span>
                <button onClick={() => setSched({ ...sched, holidays: sched.holidays.filter((x) => x !== h) })} className="ml-auto text-gray-400">✕</button>
              </div>
            ))}
          </div>
          <div className="flex gap-2 mb-4">
            <input type="date" value={newHol} onChange={(e) => setNewHol(e.target.value)} className="border border-gray-200 rounded-lg px-2 py-1.5 text-sm" />
            <button onClick={() => { if (newHol && !sched.holidays.includes(newHol)) { setSched({ ...sched, holidays: [...sched.holidays, newHol] }); setNewHol('') } }}
              className="bg-blue-50 text-blue-600 border border-blue-200 rounded-lg px-3 text-sm">+ Add</button>
          </div>

          <button onClick={saveSched} className="bg-gray-900 text-white rounded-lg px-5 py-2 text-sm font-semibold">Save scheduling settings</button>
        </section>
      )}
```

- [ ] **Step 4: Verify types compile + build**

Run: `cd ~/code/mflow/frontend && npx tsc -b && npx vite build`
Expected: PASS.

- [ ] **Step 5: Manual check**

As plant_manager, open `/admin`, change an offset and toggle an off-day, Save, reload — values persist. Confirm a `ConfigAuditLog` entry was written (`param: 'scheduling_config'`).

- [ ] **Step 6: Commit**

```bash
cd ~/code/mflow && git add frontend/src/admin/SystemAdminPage.tsx
git commit -m "feat(scheduling): admin editor for offsets, off-days, holidays"
```

---

## Task 12: Backfill script for open jobs

**Files:**
- Create: `backend/src/backfill-due-dates.ts`

- [ ] **Step 1: Write the backfill script**

Create `backend/src/backfill-due-dates.ts`:

```ts
import mongoose from 'mongoose'
import dotenv from 'dotenv'
import ProductionJob from './models/ProductionJob'
import Task from './models/Task'
import Organization from './models/Organization'
import { flourWorkflow } from './workflows/flour'
import { computeStageDueDates, SchedulingSettings } from './services/scheduling'

dotenv.config()

const ORG = process.argv[2] || 'millstory-bangalore'
const stageOf = new Map(flourWorkflow.map((t) => [t.taskType, t.stage]))
const OPEN = ['pending', 'in_progress', 'qc_hold']

async function main() {
  await mongoose.connect(process.env.MONGODB_URI as string)
  const org = await Organization.findOne({ slug: ORG })
  const s = org?.get('settings') as any
  const sched: SchedulingSettings = {
    leadTimeOffsetDays: s?.leadTimeOffsetDays ?? { milling: 2, sieving: 2, packing: 1, dispatch: 0 },
    weeklyOffDays: s?.weeklyOffDays ?? [0],
    holidays: s?.holidays ?? [],
  }

  const jobs = await ProductionJob.find({ orgId: ORG, status: { $in: OPEN } })
  let jobsUpdated = 0, tasksUpdated = 0
  for (const job of jobs) {
    if (!job.deliveryDeadline) continue
    const { dueByStage, rushClamped } = computeStageDueDates(job.deliveryDeadline, sched, new Date())
    await ProductionJob.findByIdAndUpdate(job._id, { rushClamped })
    jobsUpdated++
    const tasks = await Task.find({ jobId: job._id })
    for (const t of tasks) {
      const stage = stageOf.get(t.taskType)
      if (!stage) continue
      await Task.findByIdAndUpdate(t._id, { dueDate: dueByStage[stage] })
      tasksUpdated++
    }
  }
  console.log(`Backfilled ${jobsUpdated} jobs, ${tasksUpdated} tasks for org ${ORG}.`)
  await mongoose.disconnect()
}

main().catch((e) => { console.error(e); process.exit(1) })
```

- [ ] **Step 2: Verify types compile**

Run: `cd ~/code/mflow/backend && npx tsc --noEmit`
Expected: PASS.

- [ ] **Step 3: Run the backfill (on demand)**

Run: `cd ~/code/mflow/backend && npx ts-node src/backfill-due-dates.ts`
Expected: prints `Backfilled N jobs, M tasks …`. Spot-check a backfilled task's `dueDate` in Mongo.

- [ ] **Step 4: Commit**

```bash
cd ~/code/mflow && git add backend/src/backfill-due-dates.ts
git commit -m "feat(scheduling): backfill script for open jobs' due dates"
```

---

## Final: End-to-end verification

- [ ] **Backend types:** `cd ~/code/mflow/backend && npx tsc --noEmit` → PASS
- [ ] **Frontend types + build:** `cd ~/code/mflow/frontend && npx tsc -b && npx vite build` → PASS
- [ ] **Helper assertions:** `cd ~/code/mflow/backend && npx ts-node src/test-scheduling.ts` → PASS
- [ ] **Restart backend** (ts-node, no hot reload): `~/code/mflow/dev.sh` (or kill :4000 + `npm run dev`)
- [ ] **Browser (with Tahsin — ASK before driving the browser):**
  - Normal job (dispatch ~5 working days out): miller queue shows milling due ~2 working days before dispatch; siever −2; packer −1; dispatcher on the date. Each role buckets on its own date.
  - Rush job (dispatch today/next day): upstream tasks clamp to today, **RUSH** badge shows on the card, job sorts to the top of the queue.
  - Off-day/holiday respected: a stage date that would land on a Sunday or a configured holiday skips to the previous working day.
  - Admin editor: change offsets/off-days/holidays, Save, reload → persists; audit entry written.
  - Legacy open job (created before this work, or run the backfill): still renders; either falls back to the job deadline or shows backfilled stage dates — no crash.

---

## Self-Review (completed during plan authoring)

**Spec coverage** — every spec section maps to a task:
- Stage model → Task 1. Org config fields → Task 2. Pure helper (`subtractWorkingDays`, `computeStageDueDates`) → Task 3. Model fields (`dueDate`, `rushClamped`) → Task 4. Job-creation wire-in → Task 5. Admin editor backend → Task 6 / frontend → Task 11. Frontend consumption (types/consolidation/byUrgency/badge) → Tasks 7–10. Legacy fallback + backfill → Tasks 8/9 (fallback) + Task 12 (script).
- Holiday-verification caveat is a process note (no code task) — surfaced in the spec; seeding a verified 2026 list is an ops step before go-live, not part of this build.

**Type consistency** — `Stage` defined in `flour.ts` (Task 1) and imported by `scheduling.ts` (Task 3), `taskEngine.ts` (Task 5), and the backfill (Task 12). `SchedulingSettings` exported from `scheduling.ts` and reused in Tasks 5 + 12. `dueByStage[t.stage]` (Task 5) relies on the `stage` tag from Task 1. Frontend `dueDate`/`rushClamped` added in Task 7 and consumed in Tasks 8–10.

**Placeholders** — none; every code step shows complete code.

---

## Execution Handoff

Plan complete and saved to `docs/superpowers/plans/2026-06-17-backward-scheduling.md`.
