# Watch Tower "Sitting Signals" Rework Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace the Watch Tower's misleading deadline-buffer risk model with a simple "how long has it been sitting" attention model — two signals (a job is *idle* = nobody's picked up the current step, or *slow* = the current step is dragging past its expected time) — and demote the delivery deadline to plain context.

**Architecture:** Per open job, look only at its *frontier* — the tasks currently `ready` or `in_progress`. A `ready` frontier task unpicked past a flat pickup threshold makes the job **idle**; an `in_progress` frontier task running past `expectedMinutes × 1.5` makes it **slow**. No deadline math, no working-hours model, no 24/7 assumption baked into a risk verdict. The deadline stays only as a displayed context field. Managers also get "noise" flags: a new `idle_job` flag mirrors the existing `watchtower_stale` (slow) flag. A nice-to-have `dispatch_overdue` flag fires when a job due today isn't dispatched by 1:00 PM IST.

**Tech Stack:** Express 5 + Mongoose + TypeScript (backend), React 19 + Vite + Tailwind v4 (frontend), Vitest.

## Global Constraints

- Backend: `npx tsc --noEmit` passes before every commit (`strict: true`, `module: commonjs`, `target: ES2020`). Firebase Admin imports modular only.
- Frontend: verify with `npm run build` (`tsc -b && vite build`), NOT `tsc --noEmit`.
- Vitest: `cd backend && npx vitest run src/<file>.ts`.
- `orgId` always from `res.locals.orgId`. Watch Tower routes are managers-only (`plant_manager` or `ops_manager`).
- **Attention thresholds:** idle = frontier `ready` task older than `PICKUP_THRESHOLD_MIN` (30). slow = frontier `in_progress` task older than `expectedMinutes × OVERRUN_TOLERANCE` (1.5). Both constants already exist in `watchtower.ts`.
- **AttentionState** is exactly `'ok' | 'idle' | 'slow'`. When both apply to a job, `slow` wins (someone's actively on a dragging step).
- **`sitting.minutes`** is rounded whole minutes; `kind` is `'idle' | 'slow'`.
- The delivery deadline is **context only** — no buffer/risk math derived from it in this rework.
- Flags use `emitFlag({ orgId, type, message, source, severity, audience, payload, createdBy })` from `services/flags.ts`. Idempotency is manual (guard before emit), matching the existing `watchtower_stale` pattern.
- IST helper: `startOfIstDay(d: Date): Date` is exported from `services/fgValueReport.ts`. 1:00 PM IST of `now`'s day = `startOfIstDay(now).getTime() + 13*60*60*1000`.

---

## File Structure

- `backend/src/services/watchtower.ts` — pure assessment. Replace `projectedRemainingMinutes` / `bufferHours` / `classifyJobRisk` / `bleedingTask` / `bleedReason` and the `riskLevel`/`bufferHours`/`bleeding` fields with `assessAttention` + reshaped `JobAssessment`. Keep `currentStage`, `staleTasks`, `constraintStage`, `isAgingReady`, `isOverrun`, `mins`, constants.
- `backend/src/services/watchtowerData.ts` — assemble the new shape (sort by attention); add `idle_job` flag emission + clear in the sweep; add `sweepDispatchOverdue` (nice-to-have).
- `backend/src/routes/watchtower.ts` — passthrough (payload shape follows `buildWatchTower`); no route logic change beyond types.
- `frontend/src/watchtower/api.ts` — `JobAssessment` type: replace risk fields with `attentionState` + `sitting`.
- `frontend/src/watchtower/panes.tsx` + `WatchTowerPage.tsx` — reframe the threat board as an **attention board**; drop the buffer display; deadline shown as context.
- `backend/src/routes/po.ts` — nice-to-have: 1:00 PM IST default for a date-only dispatch target.

The plan is 6 tasks. Tasks 1-3 are the core rework (dashboard). Task 4 adds idle "noise" flags. Tasks 5-6 are the nice-to-have dispatch-overdue flag (5 = 1pm default, 6 = the flag).

> **Scope note:** `services/poMonitor.ts` has its own separate `RiskLevel`/`classifyPoRisk` for the `/po/monitor` page. It is a DIFFERENT subsystem — do NOT touch it. This plan only changes the Watch Tower (`watchtower.ts`, `watchtowerData.ts`, `frontend/src/watchtower/*`) and, for the nice-to-have, `routes/po.ts`.

---

### Task 1: Attention model in `watchtower.ts` (pure)

Replace the deadline-buffer assessment with the idle/slow attention model. Pure functions, fully unit-tested.

**Files:**
- Modify: `backend/src/services/watchtower.ts`
- Test: `backend/src/test-watchtower-attention.ts` (create)

**Interfaces:**
- Produces:
  - `type AttentionState = 'ok' | 'idle' | 'slow'`
  - `interface Sitting { taskType: string; kind: 'idle' | 'slow'; minutes: number; owner: string | null }`
  - `JobAssessment` (reshaped): `{ jobId: string; poNumber: string | null; clientName: string | null; deliveryDeadline: Date; variety: string | null; currentStage: string | null; attentionState: AttentionState; sitting: Sitting | null }` — the `riskLevel`, `bufferHours`, `bleeding` fields are REMOVED.
  - `assessAttention(job: JobInput, now: Date): { attentionState: AttentionState; sitting: Sitting | null }`
  - `assessJob(job: JobInput, now: Date): JobAssessment` (reshaped)
- Removed (delete): `RiskLevel` type, `projectedRemainingMinutes`, `bufferHours`, `classifyJobRisk`, `bleedingTask`, `bleedReason`, `isOverdue`. `CRITICAL_PATH_STAGES`, `SAFETY_THRESHOLD_HOURS`, `WORKING_DAY_HOURS` become unused — delete them too.
- Unchanged (keep): `TaskInput`, `JobInput`, `ConstraintInfo`, `StaleTask`, `mins`, `WAITING_STATUSES`, `currentStage`, `constraintStage`, `staleTasks`, `isAgingReady`, `isOverrun`, `PICKUP_THRESHOLD_MIN`, `OVERRUN_TOLERANCE`, `STALE_FACTOR`.

- [ ] **Step 1: Write the failing test**

Create `backend/src/test-watchtower-attention.ts`:

```ts
import { test } from 'vitest'
import assert from 'assert'
import { assessAttention, assessJob, type JobInput, type TaskInput } from './services/watchtower'

const NOW = new Date('2026-07-01T12:00:00.000Z')
const agoMin = (m: number) => new Date(NOW.getTime() - m * 60_000)

function job(tasks: Partial<TaskInput>[]): JobInput {
  return {
    jobId: 'j1', poNumber: 'PO1', clientName: 'Acme', deliveryDeadline: new Date('2026-07-03T00:00:00Z'),
    grainVariety: 'sharbati', status: 'in_progress',
    tasks: tasks.map(t => ({ taskType: t.taskType ?? 'x', stage: t.stage ?? 'packing', status: t.status ?? 'locked',
      roleRequired: 'packer', assignedToName: t.assignedToName ?? null, readyAt: t.readyAt ?? null,
      startedAt: t.startedAt ?? null, expectedMinutes: t.expectedMinutes ?? 60 })),
  }
}

test('attention: ok when frontier ready is fresh and in_progress within expected', () => {
  const r = assessAttention(job([
    { taskType: 'a', status: 'done' },
    { taskType: 'b', status: 'in_progress', startedAt: agoMin(10), expectedMinutes: 60 },
    { taskType: 'c', status: 'ready', readyAt: agoMin(5) },
  ]), NOW)
  assert.equal(r.attentionState, 'ok')
  assert.equal(r.sitting, null)
})

test('attention: idle when a ready frontier task sits past 30m unpicked', () => {
  const r = assessAttention(job([
    { taskType: 'c', status: 'ready', readyAt: agoMin(45) },
  ]), NOW)
  assert.equal(r.attentionState, 'idle')
  assert.equal(r.sitting!.kind, 'idle')
  assert.equal(r.sitting!.taskType, 'c')
  assert.equal(r.sitting!.minutes, 45)
  assert.equal(r.sitting!.owner, null)
})

test('attention: slow when in_progress runs past 1.5x expected', () => {
  const r = assessAttention(job([
    { taskType: 'b', status: 'in_progress', startedAt: agoMin(100), expectedMinutes: 60, assignedToName: 'Ravi' },
  ]), NOW) // 100 > 60*1.5=90
  assert.equal(r.attentionState, 'slow')
  assert.equal(r.sitting!.kind, 'slow')
  assert.equal(r.sitting!.minutes, 100)
  assert.equal(r.sitting!.owner, 'Ravi')
})

test('attention: slow wins over idle when both present', () => {
  const r = assessAttention(job([
    { taskType: 'b', status: 'in_progress', startedAt: agoMin(100), expectedMinutes: 60 },
    { taskType: 'c', status: 'ready', readyAt: agoMin(200) },
  ]), NOW)
  assert.equal(r.attentionState, 'slow')
})

test('attention: picks the longest-sitting frontier task of that kind', () => {
  const r = assessAttention(job([
    { taskType: 'c', status: 'ready', readyAt: agoMin(40) },
    { taskType: 'd', status: 'ready', readyAt: agoMin(90) },
  ]), NOW)
  assert.equal(r.sitting!.taskType, 'd')
  assert.equal(r.sitting!.minutes, 90)
})

test('assessJob: exposes deadline + stage as context, no risk fields', () => {
  const a = assessJob(job([{ taskType: 'c', status: 'ready', readyAt: agoMin(45), stage: 'milling' }]), NOW)
  assert.equal(a.attentionState, 'idle')
  assert.equal(a.currentStage, 'milling')
  assert.ok(a.deliveryDeadline instanceof Date)
  assert.equal((a as any).riskLevel, undefined)
  assert.equal((a as any).bufferHours, undefined)
})
```

- [ ] **Step 2: Run the test to confirm it fails**

Run: `cd backend && npx vitest run src/test-watchtower-attention.ts`
Expected: FAIL — `assessAttention` not exported.

- [ ] **Step 3: Reshape `watchtower.ts`**

In `backend/src/services/watchtower.ts`:

(a) Delete the `RiskLevel` type line (`export type RiskLevel = ...`) and replace the `JobAssessment` interface with:

```ts
export type AttentionState = 'ok' | 'idle' | 'slow'

export interface Sitting {
  taskType: string
  kind: 'idle' | 'slow'
  minutes: number
  owner: string | null
}

export interface JobAssessment {
  jobId: string
  poNumber: string | null
  clientName: string | null
  deliveryDeadline: Date
  variety: string | null
  currentStage: string | null
  attentionState: AttentionState
  sitting: Sitting | null
}
```

(b) Delete these now-unused functions/constants entirely: `projectedRemainingMinutes`, `bufferHours`, `classifyJobRisk`, `bleedingTask`, `bleedReason`, `isOverdue`, `CRITICAL_PATH_STAGES`, `SAFETY_THRESHOLD_HOURS`, `WORKING_DAY_HOURS`. Keep `isAgingReady` and `isOverrun` (reused below), `PICKUP_THRESHOLD_MIN`, `OVERRUN_TOLERANCE`, `STALE_FACTOR`, `mins`, `WAITING_STATUSES`.

(c) Replace the `assessJob` function with `assessAttention` + a reshaped `assessJob`:

```ts
// A job needs attention when its FRONTIER (ready/in_progress tasks) is sitting:
//   slow  = an in_progress task running past expectedMinutes × OVERRUN_TOLERANCE (someone's on it, dragging)
//   idle  = a ready task unpicked past PICKUP_THRESHOLD_MIN (nobody's doing it)
// slow wins over idle. Within a kind, the longest-sitting task is surfaced. No deadline math.
export function assessAttention(job: JobInput, now: Date): { attentionState: AttentionState; sitting: Sitting | null } {
  const frontier = job.tasks.filter(t => t.status === 'ready' || t.status === 'in_progress')

  let slow: { t: TaskInput; minutes: number } | null = null
  for (const t of frontier) {
    if (t.status !== 'in_progress' || !t.startedAt) continue
    const m = mins(t.startedAt, now)
    if (m > (t.expectedMinutes ?? 60) * OVERRUN_TOLERANCE && (!slow || m > slow.minutes)) slow = { t, minutes: m }
  }
  if (slow) return { attentionState: 'slow', sitting: { taskType: slow.t.taskType, kind: 'slow', minutes: Math.round(slow.minutes), owner: slow.t.assignedToName ?? null } }

  let idle: { t: TaskInput; minutes: number } | null = null
  for (const t of frontier) {
    if (t.status !== 'ready' || !t.readyAt) continue
    const m = mins(t.readyAt, now)
    if (m > PICKUP_THRESHOLD_MIN && (!idle || m > idle.minutes)) idle = { t, minutes: m }
  }
  if (idle) return { attentionState: 'idle', sitting: { taskType: idle.t.taskType, kind: 'idle', minutes: Math.round(idle.minutes), owner: null } }

  return { attentionState: 'ok', sitting: null }
}

export function assessJob(job: JobInput, now: Date): JobAssessment {
  const att = assessAttention(job, now)
  return {
    jobId: job.jobId,
    poNumber: job.poNumber ?? null,
    clientName: job.clientName ?? null,
    deliveryDeadline: job.deliveryDeadline,
    variety: job.grainVariety ?? null,
    currentStage: currentStage(job),
    attentionState: att.attentionState,
    sitting: att.sitting,
  }
}
```

(d) Update `watchTowerSignature` (dedup hash) to key off attention instead of risk. Replace its body's first line:

```ts
export function watchTowerSignature(assessments: JobAssessment[], stale: StaleTask[]): string {
  const a = assessments.map(x => `${x.jobId}:${x.attentionState}:${x.sitting?.minutes ?? 0}`).sort()
  const s = stale.map(x => `${x.jobId}:${x.taskType}`).sort()
  return crypto.createHash('sha1').update([...a, '|', ...s].join('|')).digest('hex')
}
```

- [ ] **Step 4: Run the test to confirm it passes**

Run: `cd backend && npx vitest run src/test-watchtower-attention.ts`
Expected: PASS (6 tests).

- [ ] **Step 5: Typecheck**

Run: `cd backend && npx tsc --noEmit`
Expected: errors ONLY in `services/watchtowerData.ts` (imports `RiskLevel`, sorts by `riskLevel`/`bufferHours`) — fixed in Task 2. If any other file errors, grep `riskLevel\|bufferHours\|RiskLevel` under `services/watchtower` consumers and report.

- [ ] **Step 6: Commit**

```bash
git add backend/src/services/watchtower.ts backend/src/test-watchtower-attention.ts
git commit -m "feat(watchtower): idle/slow attention model, drop deadline-buffer risk"
```

---

### Task 2: Wire the attention shape through data assembly, route, and frontend types

Make `buildWatchTower` sort by attention and update the frontend `JobAssessment` type. Verified by an existing route-contract test plus a fresh assembly test.

**Files:**
- Modify: `backend/src/services/watchtowerData.ts` (import + sort)
- Modify: `frontend/src/watchtower/api.ts` (`JobAssessment` type)
- Test: `backend/src/test-watchtower-attention.ts` (append one assembly test)

**Interfaces:**
- Consumes: `assessJob`, `AttentionState`, `JobAssessment` (Task 1).
- Produces: `buildWatchTower(orgId, now?)` returns `{ threats: JobAssessment[]; constraint; stale; generatedAt }` where `threats` is sorted `slow → idle → ok`, longest-sitting first. Frontend `JobAssessment` matches the backend shape.

- [ ] **Step 1: Write the failing test (append)**

Append to `backend/src/test-watchtower-attention.ts`:

```ts
import { connectDB } from './db'
import ProductionJob from './models/ProductionJob'
import Task from './models/Task'
import { buildWatchTower } from './services/watchtowerData'

test('buildWatchTower: sorts attention jobs first (slow, then idle) longest-sitting first', async () => {
  await connectDB()
  const orgId = 'wt-attn'
  const now = new Date()
  const mk = async (shortId: string, taskType: string, status: string, ageMin: number, exp: number) => {
    const j = await ProductionJob.create({ orgId, product: 'P', productCategory: 'flour', qty: 100, unit: 'kg',
      status: 'in_progress', shortId, deliveryDeadline: new Date(now.getTime() + 2 * 86_400_000), isTest: false,
      productionMode: 'in_house', createdBy: 'qa' } as any)
    const base: any = { orgId, jobId: j._id, taskType, roleRequired: 'packer', sequence: 1, status, expectedMinutes: exp, stage: 'packing' }
    if (status === 'in_progress') base.startedAt = new Date(now.getTime() - ageMin * 60_000)
    if (status === 'ready') base.readyAt = new Date(now.getTime() - ageMin * 60_000)
    await Task.create(base)
    return j
  }
  await mk('WSLOW', 'packer_seal_pouches', 'in_progress', 120, 60) // slow
  await mk('WIDLE', 'packer_fill_pouches', 'ready', 90, 60)         // idle
  await mk('WOK', 'packer_code_all_pouches', 'ready', 5, 60)        // ok

  const payload = await buildWatchTower(orgId, now)
  const order = payload.threats.map(t => t.attentionState)
  assert.equal(order[0], 'slow')
  assert.equal(order[1], 'idle')
  assert.equal(payload.threats.find(t => t.attentionState === 'ok') !== undefined, true)
})
```

> Note: the harness's `Task` schema derives `stage` from the workflow template inside `buildWatchTower` (via `stageMap`), so the `stage` field written above is ignored by assembly — that's fine; these task types map to the `packing` stage anyway.

- [ ] **Step 2: Run it — fails to compile**

Run: `cd backend && npx vitest run src/test-watchtower-attention.ts`
Expected: FAIL — `watchtowerData.ts` still references `RiskLevel`/`riskLevel`/`bufferHours` (compile error).

- [ ] **Step 3: Fix `watchtowerData.ts`**

In `backend/src/services/watchtowerData.ts`:

Change the import (line 6-9) — replace `type RiskLevel` with `type AttentionState`:

```ts
import {
  assessJob, constraintStage, staleTasks,
  type JobInput, type TaskInput, type JobAssessment, type ConstraintInfo, type StaleTask, type AttentionState,
} from './watchtower'
```

Replace the sort block (lines 64-67):

```ts
  const attnRank: Record<AttentionState, number> = { slow: 0, idle: 1, ok: 2 }
  const threats = jobInputs
    .map(j => assessJob(j, now))
    .sort((x, y) => attnRank[x.attentionState] - attnRank[y.attentionState] || (y.sitting?.minutes ?? 0) - (x.sitting?.minutes ?? 0))
```

- [ ] **Step 4: Run test to confirm it passes**

Run: `cd backend && npx vitest run src/test-watchtower-attention.ts`
Expected: PASS (7 tests). Then `cd backend && npx tsc --noEmit` → clean.

- [ ] **Step 5: Update the frontend `JobAssessment` type**

In `frontend/src/watchtower/api.ts`, replace the `RiskLevel`, `JobAssessment` (and `bleeding`) definitions with:

```ts
export type AttentionState = 'ok' | 'idle' | 'slow'
export interface Sitting { taskType: string; kind: 'idle' | 'slow'; minutes: number; owner: string | null }

export interface JobAssessment {
  jobId: string
  poNumber: string | null
  clientName: string | null
  deliveryDeadline: string
  variety: string | null
  currentStage: string | null
  attentionState: AttentionState
  sitting: Sitting | null
}
```

Keep `ConstraintInfo`, `StaleTask`, `WatchTowerPayload`, `fetchWatchTower`, and the `TimelineTask`/`JobTimeline` block unchanged. (This will break `panes.tsx`/`WatchTowerPage.tsx` type-wise — fixed in Task 3.)

- [ ] **Step 6: Commit**

```bash
git add backend/src/services/watchtowerData.ts frontend/src/watchtower/api.ts backend/src/test-watchtower-attention.ts
git commit -m "feat(watchtower): assemble+sort by attention; frontend JobAssessment type"
```

---

### Task 3: Reframe the board as an attention board (frontend)

Replace the deadline-buffer "Threat board" with an "Needs attention" board driven by `attentionState`/`sitting`; deadline becomes a context line. No frontend test infra exists — verify with the build.

**Files:**
- Modify: `frontend/src/watchtower/panes.tsx`
- Modify: `frontend/src/watchtower/WatchTowerPage.tsx`

**Interfaces:**
- Consumes: `JobAssessment` (`attentionState`, `sitting`, `deliveryDeadline`, `currentStage`) from Task 2's `api.ts`.

- [ ] **Step 1: Replace the top of `panes.tsx`**

In `frontend/src/watchtower/panes.tsx`, replace the import line and the `riskColor`/`fmtBuffer` helpers (lines 1-9) with:

```tsx
import type { JobAssessment, ConstraintInfo, StaleTask } from './api'

const attnColor = (s: JobAssessment['attentionState']) =>
  s === 'slow' ? 'bg-red-100 text-red-800 border-red-300'
  : s === 'idle' ? 'bg-amber-100 text-amber-800 border-amber-300'
  : 'bg-green-50 text-green-700 border-green-200'

// "90m" → "1h 30m"
const fmtMins = (m: number) => (m < 60 ? `${m}m` : `${Math.floor(m / 60)}h ${m % 60}m`)
const dueCtx = (iso: string) =>
  new Date(iso).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })
```

- [ ] **Step 2: Replace `ThreatBoard` with `AttentionBoard`**

In the same file, replace the entire `ThreatBoard` function (from `export function ThreatBoard` through its closing `}`) with:

```tsx
export function AttentionBoard({ jobs, onPick }: { jobs: JobAssessment[]; onPick: (jobId: string) => void }) {
  const needing = jobs.filter(t => t.attentionState !== 'ok')
  if (needing.length === 0) return null
  return (
    <section className="space-y-1">
      <h2 className="text-sm font-semibold text-gray-600">
        Needs attention — {needing.length} of {jobs.length} open POs are sitting · tap a row for its timeline
      </h2>
      <div className="rounded-lg border border-gray-200 divide-y">
        {needing.map(t => (
          <button key={t.jobId} onClick={() => onPick(t.jobId)}
            className={`w-full text-left px-4 py-3 flex items-center justify-between border-l-4 ${attnColor(t.attentionState)}`}>
            <div>
              <div className="font-semibold">{t.poNumber ?? 'Ad-hoc'} · {t.clientName ?? '—'} · {t.variety ?? ''}</div>
              <div className="text-sm opacity-80">
                {t.sitting
                  ? t.sitting.kind === 'idle'
                    ? `${t.sitting.taskType} — nobody's started it for ${fmtMins(t.sitting.minutes)}`
                    : `${t.sitting.taskType} — running ${fmtMins(t.sitting.minutes)}${t.sitting.owner ? ` (${t.sitting.owner})` : ''}`
                  : (t.currentStage ?? 'not started')}
              </div>
            </div>
            <div className="text-xs text-right whitespace-nowrap opacity-70">
              <div className="uppercase font-bold">{t.attentionState === 'slow' ? 'slow' : 'idle'}</div>
              <div>due {dueCtx(t.deliveryDeadline)}</div>
            </div>
          </button>
        ))}
      </div>
    </section>
  )
}
```

- [ ] **Step 3: Update `WatchTowerPage.tsx`**

In `frontend/src/watchtower/WatchTowerPage.tsx`:

Change the import (line 3) from `ThreatBoard` to `AttentionBoard`:

```tsx
import { HorizonStrip, AttentionBoard, ConstraintCallout, PulsePane, FreshnessPane } from './panes'
```

Change the `healthy` line (line 22):

```tsx
  const healthy = data.threats.every(t => t.attentionState === 'ok') && data.stale.length === 0
```

Replace the `<ThreatBoard ... />` line (line 39):

```tsx
      <AttentionBoard jobs={data.threats} onPick={setDrillJobId} />
```

- [ ] **Step 4: Build the frontend**

Run: `cd frontend && npm run build`
Expected: PASS (`tsc -b && vite build` clean). If `tsc -b` flags an unused `RiskLevel`/`fmtBuffer` import anywhere, remove it.

- [ ] **Step 5: Commit**

```bash
git add frontend/src/watchtower/panes.tsx frontend/src/watchtower/WatchTowerPage.tsx
git commit -m "feat(watchtower): needs-attention board (idle/slow), deadline as context"
```

---

### Task 4: Emit `idle_job` "noise" flags in the sweep

The slow case already emits `watchtower_stale`. Add the missing idle case: when a job's frontier sits unpicked (attentionState `idle`), emit one manager flag; auto-resolve it when the job stops being idle. Idempotent, mirroring the stale flag lifecycle.

**Files:**
- Modify: `backend/src/services/watchtowerData.ts` (`sweepWatchTower`)
- Test: `backend/src/test-watchtower-idle-flag.ts` (create)

**Interfaces:**
- Consumes: `buildWatchTower` (returns `threats` with `attentionState`/`sitting`), `emitFlag`, `SystemFlag`.
- Produces: `sweepWatchTower` also emits/resolves `idle_job` flags. Return type gains `idleFlagged: number`.

- [ ] **Step 1: Write the failing test**

Create `backend/src/test-watchtower-idle-flag.ts`:

```ts
import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import ProductionJob from './models/ProductionJob'
import Task from './models/Task'
import SystemFlag from './models/SystemFlag'
import { sweepWatchTower } from './services/watchtowerData'

async function idleJob(orgId: string, shortId: string, ageMin: number, now: Date) {
  const j = await ProductionJob.create({ orgId, product: 'P', productCategory: 'flour', qty: 100, unit: 'kg',
    status: 'in_progress', shortId, deliveryDeadline: new Date(now.getTime() + 2 * 86_400_000), isTest: false,
    productionMode: 'in_house', createdBy: 'qa' } as any)
  await Task.create({ orgId, jobId: j._id, taskType: 'packer_fill_pouches', roleRequired: 'packer', sequence: 1,
    status: 'ready', readyAt: new Date(now.getTime() - ageMin * 60_000), expectedMinutes: 60 })
  return j
}

test('sweep emits one idle_job flag for an unpicked job, no duplicate on re-sweep', async () => {
  await connectDB()
  const orgId = 'wt-idle'
  const now = new Date()
  const j = await idleJob(orgId, 'IDLE1', 90, now)

  await sweepWatchTower(orgId, now)
  let flags = await SystemFlag.find({ orgId, type: 'idle_job', status: 'open', 'payload.jobId': String(j._id) })
  assert.equal(flags.length, 1)
  assert.equal(flags[0].get('severity'), 'warning')
  assert.deepEqual((flags[0].get('audience') as string[]).sort(), ['ops_manager', 'plant_manager'])

  await sweepWatchTower(orgId, now) // idempotent
  flags = await SystemFlag.find({ orgId, type: 'idle_job', status: 'open', 'payload.jobId': String(j._id) })
  assert.equal(flags.length, 1)
})

test('sweep resolves the idle_job flag once the job stops being idle', async () => {
  await connectDB()
  const orgId = 'wt-idle-clear'
  const now = new Date()
  const j = await idleJob(orgId, 'IDLE2', 90, now)
  await sweepWatchTower(orgId, now)

  // Someone picks it up → no longer idle.
  await Task.updateOne({ jobId: j._id }, { $set: { status: 'in_progress', startedAt: now } })
  await sweepWatchTower(orgId, now)

  const open = await SystemFlag.find({ orgId, type: 'idle_job', status: 'open', 'payload.jobId': String(j._id) })
  assert.equal(open.length, 0)
})
```

- [ ] **Step 2: Run it — fails**

Run: `cd backend && npx vitest run src/test-watchtower-idle-flag.ts`
Expected: FAIL — no `idle_job` flag emitted.

- [ ] **Step 3: Add idle emission + clear to `sweepWatchTower`**

In `backend/src/services/watchtowerData.ts`, add `SystemFlag` to the imports (top of file, next to the model imports):

```ts
import SystemFlag from '../models/SystemFlag'
```

Then inside `sweepWatchTower`, after the stale-clear loop (loop `2.`) and before `return`, add:

```ts
  // 3. Idle "noise": a job whose frontier is sitting unpicked. One open flag per job; resolve on recovery.
  let idleFlagged = 0
  const idleJobs = payload.threats.filter(t => t.attentionState === 'idle')
  const idleJobIds = new Set(idleJobs.map(t => t.jobId))
  for (const t of idleJobs) {
    const existing = await SystemFlag.findOne({ orgId, type: 'idle_job', status: 'open', 'payload.jobId': t.jobId })
    if (existing) continue
    await emitFlag({
      orgId, type: 'idle_job', severity: 'warning', source: 'watchtower',
      audience: ['plant_manager', 'ops_manager'],
      message: `${t.poNumber ?? 'Job'} — ${t.sitting?.taskType ?? 'next step'} unpicked ${t.sitting?.minutes ?? 0}m (no one started it)`,
      payload: { jobId: t.jobId, taskType: t.sitting?.taskType ?? null, minutes: t.sitting?.minutes ?? 0 },
      createdBy: 'system',
    })
    idleFlagged++
  }
  // Resolve open idle flags for jobs that are no longer idle.
  const openIdle = await SystemFlag.find({ orgId, type: 'idle_job', status: 'open' }).select('payload')
  for (const f of openIdle) {
    const jid = (f.get('payload') as { jobId?: string })?.jobId
    if (jid && !idleJobIds.has(jid)) {
      await SystemFlag.findByIdAndUpdate(f._id, { $set: { status: 'resolved', resolvedBy: 'system', resolvedAt: now } })
    }
  }
```

Then change the `return` of `sweepWatchTower` to include `idleFlagged`:

```ts
  return { newlyStale, cleared, escalated, idleFlagged }
```

And update the function's return-type annotation to add `idleFlagged: number`, and `sweepAllOrgs` to tally it (add `let totalIdle = 0`, `totalIdle += result.idleFlagged`, and include `idleFlagged: totalIdle` in its return + type). Keep it consistent with the existing `newlyStale`/`cleared`/`escalated` tallying.

- [ ] **Step 4: Run test to confirm it passes**

Run: `cd backend && npx vitest run src/test-watchtower-idle-flag.ts`
Expected: PASS (2 tests). Then `npx tsc --noEmit` → clean.

- [ ] **Step 5: Commit**

```bash
git add backend/src/services/watchtowerData.ts backend/src/test-watchtower-idle-flag.ts
git commit -m "feat(watchtower): emit+resolve idle_job flags for unpicked jobs"
```

---

### Task 5 (nice-to-have): default a date-only dispatch target to 1:00 PM IST

So "not dispatched by 1 PM" (Task 6) is well-defined and the deadline display isn't midnight. Backend-only — no UI change. A date-only `dispatchTargetDate` is anchored to 13:00 IST; an already-timed value passes through.

**Files:**
- Modify: `backend/src/routes/po.ts`
- Test: `backend/src/test-dispatch-target-parse.ts` (create)

**Interfaces:**
- Produces: exported `parseDispatchTarget(s: string): Date` in `routes/po.ts` — `"YYYY-MM-DD"` → 13:00 IST instant; any other string → `new Date(s)`.

- [ ] **Step 1: Write the failing test**

Create `backend/src/test-dispatch-target-parse.ts`:

```ts
import { test } from 'vitest'
import assert from 'assert'
import { parseDispatchTarget } from './routes/po'

test('date-only dispatch target anchors to 1:00 PM IST (07:30 UTC)', () => {
  const d = parseDispatchTarget('2026-07-06')
  assert.equal(d.toISOString(), '2026-07-06T07:30:00.000Z') // 13:00 IST = 07:30 UTC
})

test('a timed ISO passes through unchanged', () => {
  const d = parseDispatchTarget('2026-07-06T10:00:00+05:30')
  assert.equal(d.toISOString(), '2026-07-06T04:30:00.000Z')
})
```

- [ ] **Step 2: Run it — fails**

Run: `cd backend && npx vitest run src/test-dispatch-target-parse.ts`
Expected: FAIL — `parseDispatchTarget` not exported.

- [ ] **Step 3: Add + use the helper in `po.ts`**

In `backend/src/routes/po.ts`, add near the top (after the existing `isRush` helper, before the routes):

```ts
// Dispatch target carries a real time-of-day (default 1:00 PM IST) so downstream signals don't treat
// a date-only value as midnight UTC. An offset-aware ISO parses as-is; a bare YYYY-MM-DD → 13:00 IST.
const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000
export function parseDispatchTarget(s: string): Date {
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    const [y, m, d] = s.split('-').map(Number)
    return new Date(Date.UTC(y, m - 1, d, 13, 0, 0) - IST_OFFSET_MS)
  }
  return new Date(s)
}
```

Then in the PATCH `/:id` handler, replace the dispatch-date line:

```ts
  if (req.body?.dispatchTargetDate) draft.set('dispatchTargetDate', parseDispatchTarget(String(req.body.dispatchTargetDate)))
```

- [ ] **Step 4: Run test to confirm it passes**

Run: `cd backend && npx vitest run src/test-dispatch-target-parse.ts`
Expected: PASS (2 tests). Then `npx tsc --noEmit` → clean.

- [ ] **Step 5: Commit**

```bash
git add backend/src/routes/po.ts backend/src/test-dispatch-target-parse.ts
git commit -m "feat(po): default date-only dispatch target to 1:00 PM IST"
```

---

### Task 6 (nice-to-have): `dispatch_overdue` flag when a job isn't dispatched by 1:00 PM

If a job's dispatch day is today (IST) and it's past 1:00 PM IST and the challan isn't done (`dispatchState !== 'dispatched'`), flag managers. One open flag per job.

**Files:**
- Modify: `backend/src/services/watchtowerData.ts`
- Test: `backend/src/test-dispatch-overdue-flag.ts` (create)

**Interfaces:**
- Consumes: `startOfIstDay` (from `services/fgValueReport.ts`), `ProductionJob`, `SystemFlag`, `emitFlag`.
- Produces: `sweepDispatchOverdue(orgId: string, now: Date): Promise<number>` (count flagged), called from `sweepWatchTower`.

- [ ] **Step 1: Write the failing test**

Create `backend/src/test-dispatch-overdue-flag.ts`:

```ts
import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import ProductionJob from './models/ProductionJob'
import SystemFlag from './models/SystemFlag'
import { sweepDispatchOverdue } from './services/watchtowerData'

// A fixed "now" at 14:30 IST (09:00 UTC) on 2026-07-06 → past the 1 PM cutoff that day.
const NOW = new Date('2026-07-06T09:00:00.000Z')
const DUE_TODAY = new Date('2026-07-06T07:30:00.000Z') // 1 PM IST on the same day

async function mkJob(orgId: string, shortId: string, dispatchState: string, deadline: Date) {
  return ProductionJob.create({ orgId, product: 'P', productCategory: 'flour', qty: 100, unit: 'kg',
    status: 'completed', shortId, deliveryDeadline: deadline, dispatchState, isTest: false,
    productionMode: 'in_house', createdBy: 'qa' } as any)
}

test('flags a not-dispatched job due today once past 1 PM; idempotent', async () => {
  await connectDB()
  const orgId = 'disp-od'
  const j = await mkJob(orgId, 'OD1', 'not_dispatched', DUE_TODAY)
  const n = await sweepDispatchOverdue(orgId, NOW)
  assert.equal(n, 1)
  const f = await SystemFlag.find({ orgId, type: 'dispatch_overdue', status: 'open', 'payload.jobId': String(j._id) })
  assert.equal(f.length, 1)
  assert.equal(await sweepDispatchOverdue(orgId, NOW), 0) // no duplicate
})

test('does NOT flag a job already dispatched, or one due a later day', async () => {
  await connectDB()
  const orgId = 'disp-od2'
  await mkJob(orgId, 'OD2', 'dispatched', DUE_TODAY)
  await mkJob(orgId, 'OD3', 'not_dispatched', new Date('2026-07-08T07:30:00.000Z')) // due later
  assert.equal(await sweepDispatchOverdue(orgId, NOW), 0)
})

test('does NOT flag before 1 PM IST', async () => {
  await connectDB()
  const orgId = 'disp-od3'
  await mkJob(orgId, 'OD4', 'not_dispatched', DUE_TODAY)
  const before1pm = new Date('2026-07-06T05:00:00.000Z') // 10:30 IST
  assert.equal(await sweepDispatchOverdue(orgId, before1pm), 0)
})
```

- [ ] **Step 2: Run it — fails**

Run: `cd backend && npx vitest run src/test-dispatch-overdue-flag.ts`
Expected: FAIL — `sweepDispatchOverdue` not exported.

- [ ] **Step 3: Implement `sweepDispatchOverdue` + call it**

In `backend/src/services/watchtowerData.ts`, add the import near the top:

```ts
import { startOfIstDay } from './fgValueReport'
```

Add the function (place it just before `sweepAllOrgs`):

```ts
// Nice-to-have: a job whose dispatch day is TODAY (IST), it's past 1:00 PM IST, and the challan isn't
// done (dispatchState !== 'dispatched') → one manager flag per job. Idempotent via an open-flag guard.
export async function sweepDispatchOverdue(orgId: string, now: Date): Promise<number> {
  const startToday = startOfIstDay(now).getTime()
  const onePmIst = startToday + 13 * 60 * 60 * 1000
  if (now.getTime() < onePmIst) return 0 // not past the cutoff yet

  const jobs = await ProductionJob.find({
    orgId,
    dispatchState: { $ne: 'dispatched' },
    status: { $in: ['pending', 'in_progress', 'qc_hold', 'completed'] },
    deliveryDeadline: { $ne: null },
  }).select('shortId poNumber deliveryDeadline')

  let flagged = 0
  for (const j of jobs) {
    const dl = j.get('deliveryDeadline') as Date
    if (startOfIstDay(dl).getTime() !== startToday) continue // not due today
    const jobId = String(j._id)
    const existing = await SystemFlag.findOne({ orgId, type: 'dispatch_overdue', status: 'open', 'payload.jobId': jobId })
    if (existing) continue
    await emitFlag({
      orgId, type: 'dispatch_overdue', severity: 'warning', source: 'watchtower',
      audience: ['plant_manager', 'ops_manager'],
      message: `${j.get('poNumber') ?? j.get('shortId') ?? 'Job'} — not dispatched by 1:00 PM (challan pending)`,
      payload: { jobId, shortId: j.get('shortId') ?? null },
      createdBy: 'system',
    })
    flagged++
  }
  return flagged
}
```

Then call it inside `sweepWatchTower`, just before its `return`, folding the count into the return object:

```ts
  const dispatchFlagged = await sweepDispatchOverdue(orgId, now)
  return { newlyStale, cleared, escalated, idleFlagged, dispatchFlagged }
```

Update `sweepWatchTower`'s return-type annotation to add `dispatchFlagged: number`, and `sweepAllOrgs` to tally it (`let totalDispatch = 0`; `totalDispatch += result.dispatchFlagged`; add to its return + type), consistent with the other counters.

- [ ] **Step 4: Run test to confirm it passes**

Run: `cd backend && npx vitest run src/test-dispatch-overdue-flag.ts`
Expected: PASS (3 tests). Then `npx tsc --noEmit` → clean.

- [ ] **Step 5: Commit**

```bash
git add backend/src/services/watchtowerData.ts backend/src/test-dispatch-overdue-flag.ts
git commit -m "feat(watchtower): dispatch_overdue flag when not dispatched by 1 PM IST"
```

---

## Final Verification

- [ ] **Backend suite** — `cd backend && npm test` → all pass (existing + 4 new suites).
- [ ] **Backend typecheck** — `cd backend && npx tsc --noEmit` → clean.
- [ ] **Frontend build** — `cd frontend && npm run build` → clean.
- [ ] **Manual smoke (hand to Tahsin — no headless browser here):** log in as `demo@millstory.in` on localhost; open Watch Tower. Jobs with a ready step sitting >30m show **idle (amber)**; a step running >1.5× its expected shows **slow (red)**; the row's right column shows the due date as context (no "8.9h over" buffer). Trigger a sweep (`POST /watchtower/sweep` as a manager) and confirm an `idle_job` flag appears on `/flags` for an unpicked job, and clears once started.

## Notes & Deferred (YAGNI)

- **No working-hours model.** A step sitting overnight will read its full elapsed age at 8 AM — accepted as soft, dismissable noise, not a hard verdict. If the overnight noise ever annoys, the cheap follow-up is ONE org-level operating window that pauses the clock — deliberately omitted now.
- **Deadline feasibility stays at PO creation** (backward-scheduling + rush-clamp). The Watch Tower answers "what's stuck now," not "will we make the deadline."
- **`watchtower_stale` (slow) is unchanged** — it already covers the dragging case at the 2× threshold and drives the Freshness pane. The attention board's `slow` (1.5×) is the dashboard signal; the stale flag is the emitted one. They intentionally coexist.
- **`poMonitor.ts` untouched** — its `/po/monitor` risk model is a separate subsystem.

---

## Self-Review

**Spec coverage:**
- "create noise about how long a job has been sitting" → idle attention (Task 1) + `idle_job` flag (Task 4); slow attention (Task 1) + existing `watchtower_stale`. ✓
- "two scenarios: not started (idle) vs going slow" → `AttentionState` idle/slow, `slow` wins tie (Task 1). ✓
- "demote the deadline / don't assume 24/7" → removed `bufferHours`/`classifyJobRisk`; deadline is context-only on the board (Tasks 1, 3). ✓
- "nice-to-have: default 1 PM, flag if challan not done by 1 PM" → Task 5 (1 PM default) + Task 6 (`dispatch_overdue`). ✓

**Type consistency:** `AttentionState`=`'ok'|'idle'|'slow'` and `Sitting {taskType,kind,minutes,owner}` identical across `watchtower.ts`, `watchtowerData.ts`, and frontend `api.ts`/`panes.tsx`. `assessAttention` returns `{attentionState, sitting}`; `assessJob` spreads it. Sweep return `{newlyStale, cleared, escalated, idleFlagged, dispatchFlagged}` consistent in `sweepWatchTower`/`sweepAllOrgs`. `parseDispatchTarget(string): Date` and `sweepDispatchOverdue(orgId, now): Promise<number>` match their call sites. ✓

**Placeholder scan:** every code step carries full code; no TBD/omissions. ✓
