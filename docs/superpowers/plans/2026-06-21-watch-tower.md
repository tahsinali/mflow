# Watch Tower Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build a real-time, exception-first operations watch tower for plant/ops managers that flags POs bleeding schedule buffer, names the constraint stage, and surfaces tasks whose data has gone quiet.

**Architecture:** A pure detection engine (`services/watchtower.ts`) computes buffer-burn, bleeding task, constraint stage, and staleness from jobs+tasks+expected durations. A read endpoint (`GET /api/watchtower`) serves the live screen (polled). A Cloud Scheduler sweep (`POST /api/watchtower/sweep`) persists staleness flags and emits proactive escalations via the existing `emitFlag` channel (M2 PA/bell layers on later). The React page renders seven exception-first panes.

**Tech Stack:** Express 5 + TypeScript + Mongoose; React 19 + Vite + Tailwind v4; ts-node assert-based backend tests; `npm run build` as the frontend gate.

## Global Constraints

- `orgId` always from `res.locals.orgId` — NEVER from `req.body`. `createdBy`/`uid` from `res.locals.uid`.
- Explicit field allowlists on all `Model.create()` — no `...req.body` spreads.
- Role gate on protected routes via `requireAuth` + `hasRole(res, role)` from `middleware/auth`.
- Backend: `npx tsc --noEmit` before every commit. Frontend: verify with `npm run build` (NOT `tsc --noEmit`).
- Firebase Admin v14 modular imports only.
- New backend test files MUST be appended to the `test` script in `backend/package.json`.
- Tailwind v4 (`@import "tailwindcss"`); lucide-react icons; follow existing page/component patterns.
- **Safety threshold (decided): ½ working day = `SAFETY_THRESHOLD_HOURS = 4`** (working day assumed 8h). Other thresholds set in Task 3.

---

### Task 1: Expected-duration config — model, defaults, merge helper

**Files:**
- Create: `backend/src/models/TaskDurationConfig.ts`
- Create: `backend/src/services/durations.ts`
- Create: `backend/src/test-durations.ts`
- Modify: `backend/package.json` (append test to `test` script)

**Interfaces:**
- Produces: `DEFAULT_EXPECTED_MINUTES: Record<string, number>` (taskType → minutes); `expectedMinutesFor(taskType: string, overrides: Record<string, number>): number` (override wins, else default, else `60`); `TaskDurationConfig` mongoose model with `{ orgId, taskType, expectedMinutes }`.

- [ ] **Step 1: Write the failing test**

```ts
// backend/src/test-durations.ts
import assert from 'assert'
import { DEFAULT_EXPECTED_MINUTES, expectedMinutesFor } from './services/durations'

assert.equal(DEFAULT_EXPECTED_MINUTES['miller_milling'], 180)
assert.equal(DEFAULT_EXPECTED_MINUTES['dispatcher_dispatch'], 30)
// override wins over default
assert.equal(expectedMinutesFor('miller_milling', { miller_milling: 240 }), 240)
// falls back to default when no override
assert.equal(expectedMinutesFor('miller_milling', {}), 180)
// unknown taskType falls back to 60
assert.equal(expectedMinutesFor('totally_unknown', {}), 60)
console.log('test-durations: PASS')
process.exit(0)
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && npx ts-node src/test-durations.ts`
Expected: FAIL — `Cannot find module './services/durations'`.

- [ ] **Step 3: Create the model**

```ts
// backend/src/models/TaskDurationConfig.ts
import mongoose from 'mongoose'

const TaskDurationConfigSchema = new mongoose.Schema({
  orgId: { type: String, required: true, index: true },
  taskType: { type: String, required: true },
  expectedMinutes: { type: Number, required: true, min: 1 },
}, { timestamps: true })

TaskDurationConfigSchema.index({ orgId: 1, taskType: 1 }, { unique: true })

export default mongoose.model('TaskDurationConfig', TaskDurationConfigSchema)
```

- [ ] **Step 4: Create the service with defaults + merge helper**

```ts
// backend/src/services/durations.ts
import TaskDurationConfig from '../models/TaskDurationConfig'

// Seeded baseline expected minutes per task type. Editable per-org via TaskDurationConfig;
// a learned rolling-median can blend in later (the hook is the override map below).
export const DEFAULT_EXPECTED_MINUTES: Record<string, number> = {
  qm_grain_inspection: 20,
  miller_milling: 180,
  qm_trial_psd_check: 15,
  siever_sieve_setup: 20,
  siever_confirm_mesh_fitted: 5,
  siever_clean_sieve_pre_run: 15,
  siever_sieve_run: 120,
  siever_log_choker: 10,
  qm_flour_moisture_test: 20,
  siever_clean_sieve_post_run: 15,
  qm_release_batch_code: 15,
  packer_print_sample_pouches: 15,
  packer_upload_sample_photo: 5,
  qm_review_batch_code_photo: 10,
  packer_code_all_pouches: 60,
  packer_fill_pouches: 120,
  packer_seal_pouches: 60,
  qm_metal_detection: 20,
  qm_qc_gate_2: 20,
  packer_box_and_carton: 45,
  dispatcher_dispatch: 30,
  inventory_receive_goods: 30,
  qm_incoming_goods_check: 20,
}

const FALLBACK_MINUTES = 60

// Override (per-org config) wins, else seeded default, else fallback.
export function expectedMinutesFor(taskType: string, overrides: Record<string, number>): number {
  if (Number.isFinite(overrides[taskType])) return overrides[taskType]
  return DEFAULT_EXPECTED_MINUTES[taskType] ?? FALLBACK_MINUTES
}

// Load an org's overrides as a plain taskType→minutes map (empty if none configured).
export async function loadDurationOverrides(orgId: string): Promise<Record<string, number>> {
  const docs = await TaskDurationConfig.find({ orgId }).select('taskType expectedMinutes').lean()
  const map: Record<string, number> = {}
  for (const d of docs) map[d.taskType as string] = d.expectedMinutes as number
  return map
}
```

- [ ] **Step 5: Run test to verify it passes**

Run: `cd backend && npx ts-node src/test-durations.ts`
Expected: `test-durations: PASS`.

- [ ] **Step 6: Register the test in the pipeline**

In `backend/package.json`, append to the `test` script (end, before the closing quote):
` && ts-node src/test-durations.ts`

- [ ] **Step 7: Typecheck + commit**

```bash
cd backend && npx tsc --noEmit
git add backend/src/models/TaskDurationConfig.ts backend/src/services/durations.ts backend/src/test-durations.ts backend/package.json
git commit -m "feat(watchtower): task duration config model + expected-minutes defaults"
```

---

### Task 2: Snapshot `expectedMinutes` + add fidelity fields to Task

**Files:**
- Modify: `backend/src/models/Task.ts` (add fields)
- Modify: `backend/src/services/taskEngine.ts:36-73` (`createTasksForJob` — snapshot expectedMinutes)

**Interfaces:**
- Consumes: `expectedMinutesFor`, `loadDurationOverrides` from Task 1.
- Produces: `Task.expectedMinutes: number`, `Task.fidelity: { wentStale, firstStaleAt, clearedAt }`, `Task.pickupLatencyMs?: number` (reserved). Every newly created task carries `expectedMinutes`.

- [ ] **Step 1: Add fields to the Task model**

In `backend/src/models/Task.ts`, after the `durationMinutes` line (`durationMinutes: Number,`), add:

```ts
  // Watch tower: baseline expected duration, snapshotted at creation so later config edits
  // never rewrite history. Drives overrun + staleness + buffer-burn detection.
  expectedMinutes: { type: Number },
  // Logging-fidelity hook (set by the freshness sweep, zero worker action). A future
  // gamification module aggregates these per assignedTo. No points/leaderboard now.
  fidelity: {
    wentStale: { type: Boolean, default: false },
    firstStaleAt: { type: Date },
    clearedAt: { type: Date },
  },
  pickupLatencyMs: { type: Number }, // reserved: startedAt − M2 notifiedAt, once M2 lands
```

- [ ] **Step 2: Snapshot expectedMinutes in createTasksForJob**

In `backend/src/services/taskEngine.ts`, add the import near the other service imports (after the `./scheduling` import line):

```ts
import { expectedMinutesFor, loadDurationOverrides } from './durations'
```

Then in `createTasksForJob`, immediately before the `const createdTasks = await Task.insertMany(` line, add:

```ts
  const durationOverrides = await loadDurationOverrides(orgId)
```

And inside the `template.map(t => ({ ... }))` object literal, add this property after `dueDate: dueByStage ? dueByStage[t.stage] : undefined,`:

```ts
      expectedMinutes: expectedMinutesFor(t.taskType, durationOverrides),
```

- [ ] **Step 3: Typecheck**

Run: `cd backend && npx tsc --noEmit`
Expected: no errors.

- [ ] **Step 4: Verify the full backend test suite still passes**

Run: `cd backend && npm test`
Expected: all suites print `PASS` (workflow/startgate suites exercise `createTasksForJob`; they must remain green with the new field).

- [ ] **Step 5: Commit**

```bash
cd backend && git add src/models/Task.ts src/services/taskEngine.ts
git commit -m "feat(watchtower): snapshot expectedMinutes + fidelity fields on Task"
```

---

### Task 3: Pure detection engine (`services/watchtower.ts`)

**Files:**
- Create: `backend/src/services/watchtower.ts`
- Create: `backend/src/test-watchtower.ts`
- Modify: `backend/package.json` (append test)

**Interfaces:**
- Produces (all pure, no DB/HTTP):
  - Types `TaskInput`, `JobInput`, `RiskLevel = 'on_track'|'at_risk'|'behind'`, `JobAssessment`, `ConstraintInfo`, `StaleTask`.
  - `projectedRemainingMinutes(job: JobInput): number`
  - `bufferHours(job: JobInput, now: Date): number`
  - `classifyJobRisk(job: JobInput, now: Date): RiskLevel`
  - `bleedingTask(job: JobInput, now: Date): TaskInput | null`
  - `assessJob(job: JobInput, now: Date): JobAssessment`
  - `constraintStage(jobs: JobInput[], now: Date): ConstraintInfo | null`
  - `staleTasks(jobs: JobInput[], now: Date): StaleTask[]`
  - `watchTowerSignature(assessments: JobAssessment[], stale: StaleTask[]): string`
  - Constants: `SAFETY_THRESHOLD_HOURS = 4`, `OVERRUN_TOLERANCE = 1.5`, `PICKUP_THRESHOLD_MIN = 30`, `STALE_FACTOR = 2`, `WORKING_DAY_HOURS = 8`.

- [ ] **Step 1: Write the failing test**

```ts
// backend/src/test-watchtower.ts
import assert from 'assert'
import {
  projectedRemainingMinutes, bufferHours, classifyJobRisk, bleedingTask,
  constraintStage, staleTasks, watchTowerSignature, assessJob,
  type JobInput, type TaskInput,
} from './services/watchtower'

const now = new Date('2026-06-21T12:00:00+05:30')
const hoursFromNow = (h: number) => new Date(now.getTime() + h * 3600_000)
const minsAgo = (m: number) => new Date(now.getTime() - m * 60_000)

const mk = (p: Partial<TaskInput>): TaskInput => ({
  taskType: 't', stage: 'packing', status: 'locked', roleRequired: 'packer',
  dueDate: null, readyAt: null, startedAt: null, completedAt: null, expectedMinutes: 60,
  assignedToName: null, ...p,
})

// projectedRemainingMinutes: sums expectedMinutes of not-done critical-path tasks; sieving excluded.
const job1: JobInput = {
  jobId: 'j1', poNumber: 'PO1', clientName: 'Acme', deliveryDeadline: hoursFromNow(10),
  grainVariety: 'ragi', status: 'in_progress',
  tasks: [
    mk({ taskType: 'miller_milling', stage: 'milling', status: 'done', expectedMinutes: 180 }),
    mk({ taskType: 'siever_sieve_run', stage: 'sieving', status: 'ready', expectedMinutes: 120 }), // excluded (parallel)
    mk({ taskType: 'packer_fill_pouches', stage: 'packing', status: 'ready', expectedMinutes: 120 }),
    mk({ taskType: 'dispatcher_dispatch', stage: 'dispatch', status: 'locked', expectedMinutes: 60 }),
  ],
}
assert.equal(projectedRemainingMinutes(job1), 180, 'remaining = packing 120 + dispatch 60; milling done & sieving parallel excluded')

// bufferHours = (deadline - now) - remainingHours = 10 - 3 = 7
assert.equal(Math.round(bufferHours(job1, now)), 7)
assert.equal(classifyJobRisk(job1, now), 'on_track') // 7h > 4h threshold

// at_risk: buffer between 0 and 4h
const job2: JobInput = { ...job1, deliveryDeadline: hoursFromNow(5) } // buffer = 5-3 = 2h
assert.equal(classifyJobRisk(job2, now), 'at_risk')

// behind: buffer negative
const job3: JobInput = { ...job1, deliveryDeadline: hoursFromNow(2) } // buffer = 2-3 = -1h
assert.equal(classifyJobRisk(job3, now), 'behind')

// bleedingTask priority: an in_progress task overrunning (>1.5x expected) is the bleed.
const job4: JobInput = {
  ...job1,
  tasks: [
    mk({ taskType: 'packer_fill_pouches', stage: 'packing', status: 'in_progress',
         expectedMinutes: 60, startedAt: minsAgo(120) }), // 120 > 60*1.5 → overrun
    mk({ taskType: 'packer_seal_pouches', stage: 'packing', status: 'locked', expectedMinutes: 60 }),
  ],
}
assert.equal(bleedingTask(job4, now)?.taskType, 'packer_fill_pouches')

// aging ready task is the bleed when nothing overdue/overrunning
const job5: JobInput = {
  ...job1,
  tasks: [ mk({ taskType: 'packer_fill_pouches', stage: 'packing', status: 'ready', readyAt: minsAgo(45) }) ],
}
assert.equal(bleedingTask(job5, now)?.taskType, 'packer_fill_pouches') // 45 > 30 pickup threshold

// constraintStage: stage with most waiting (ready+in_progress) tasks across jobs
const cs = constraintStage([job4, job5], now)
assert.equal(cs?.stage, 'packing')
assert.ok((cs?.waiting ?? 0) >= 2)

// staleTasks: in_progress past expectedMinutes*2 with no recent completion
const stj: JobInput = {
  ...job1,
  tasks: [ mk({ taskType: 'packer_fill_pouches', stage: 'packing', status: 'in_progress',
               expectedMinutes: 60, startedAt: minsAgo(130) }) ], // 130 > 60*2
}
const st = staleTasks([stj], now)
assert.equal(st.length, 1)
assert.equal(st[0].taskType, 'packer_fill_pouches')

// assessJob shape
const a = assessJob(job2, now)
assert.equal(a.riskLevel, 'at_risk')
assert.equal(a.poNumber, 'PO1')
assert.ok(a.bufferHours < 4)

// signature is order-independent + changes with risk
const sigA = watchTowerSignature([assessJob(job1, now)], [])
const sigB = watchTowerSignature([assessJob(job3, now)], [])
assert.notEqual(sigA, sigB, 'signature changes when risk changes')

console.log('test-watchtower: PASS')
process.exit(0)
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && npx ts-node src/test-watchtower.ts`
Expected: FAIL — `Cannot find module './services/watchtower'`.

- [ ] **Step 3: Implement the engine**

```ts
// backend/src/services/watchtower.ts
import crypto from 'crypto'

export type RiskLevel = 'on_track' | 'at_risk' | 'behind'

export interface TaskInput {
  taskType: string
  stage: string // 'milling'|'sieving'|'packing'|'dispatch'|'inbound'
  status: string
  roleRequired: string
  assignedToName?: string | null
  dueDate?: Date | null
  readyAt?: Date | null
  startedAt?: Date | null
  completedAt?: Date | null
  expectedMinutes?: number | null
}

export interface JobInput {
  jobId: string
  poNumber?: string | null
  clientName?: string | null
  deliveryDeadline: Date
  grainVariety?: string | null
  status: string
  tasks: TaskInput[]
}

export interface JobAssessment {
  jobId: string
  poNumber: string | null
  clientName: string | null
  deliveryDeadline: Date
  variety: string | null
  riskLevel: RiskLevel
  bufferHours: number
  currentStage: string | null
  bleeding: { taskType: string; status: string; owner: string | null; reason: string } | null
}

export interface ConstraintInfo {
  stage: string
  waiting: number              // ready + in_progress count across jobs
  oldestReadyMinutes: number   // age of the oldest ready task in that stage
}

export interface StaleTask {
  jobId: string
  poNumber: string | null
  taskType: string
  stage: string
  owner: string | null
  quietMinutes: number
}

// Tunables (see plan Global Constraints / spec §10).
export const SAFETY_THRESHOLD_HOURS = 4   // ½ working day (8h) → at-risk band
export const OVERRUN_TOLERANCE = 1.5      // in_progress past 1.5× expected = overrunning
export const PICKUP_THRESHOLD_MIN = 30    // ready longer than this = aging
export const STALE_FACTOR = 2             // in_progress past 2× expected w/ no update = stale
export const WORKING_DAY_HOURS = 8

// Sieving runs PARALLEL to milling (startsAfter), so it is not on the critical path.
const CRITICAL_PATH_STAGES = new Set(['inbound', 'milling', 'packing', 'dispatch'])
const WAITING_STATUSES = new Set(['ready', 'in_progress'])

const mins = (from: Date, to: Date) => (to.getTime() - from.getTime()) / 60_000

// Sum of expected minutes for not-done critical-path tasks (remaining work on the spine).
export function projectedRemainingMinutes(job: JobInput): number {
  return job.tasks
    .filter(t => t.status !== 'done' && CRITICAL_PATH_STAGES.has(t.stage))
    .reduce((sum, t) => sum + (t.expectedMinutes ?? 60), 0)
}

// Buffer = wall-clock hours to deadline − projected remaining work hours.
export function bufferHours(job: JobInput, now: Date): number {
  const toDeadline = mins(now, job.deliveryDeadline) / 60
  const remaining = projectedRemainingMinutes(job) / 60
  return toDeadline - remaining
}

export function classifyJobRisk(job: JobInput, now: Date): RiskLevel {
  const b = bufferHours(job, now)
  if (b < 0) return 'behind'
  if (b < SAFETY_THRESHOLD_HOURS) return 'at_risk'
  return 'on_track'
}

function isOverrun(t: TaskInput, now: Date): boolean {
  if (t.status !== 'in_progress' || !t.startedAt) return false
  return mins(t.startedAt, now) > (t.expectedMinutes ?? 60) * OVERRUN_TOLERANCE
}
function isAgingReady(t: TaskInput, now: Date): boolean {
  if (t.status !== 'ready' || !t.readyAt) return false
  return mins(t.readyAt, now) > PICKUP_THRESHOLD_MIN
}
function isOverdue(t: TaskInput, now: Date): boolean {
  return t.status !== 'done' && !!t.dueDate && new Date(t.dueDate).getTime() < now.getTime()
}

// The single remaining task most responsible for bleeding buffer, by priority:
// overdue → overrunning in_progress → aging ready.
export function bleedingTask(job: JobInput, now: Date): TaskInput | null {
  const remaining = job.tasks.filter(t => t.status !== 'done')
  return (
    remaining.find(t => isOverdue(t, now)) ??
    remaining.find(t => isOverrun(t, now)) ??
    remaining.find(t => isAgingReady(t, now)) ??
    null
  )
}

function currentStage(job: JobInput): string | null {
  const active = job.tasks.find(t => t.status === 'in_progress') ?? job.tasks.find(t => t.status === 'ready')
  return active?.stage ?? null
}

function bleedReason(t: TaskInput, now: Date): string {
  if (isOverdue(t, now)) return 'overdue'
  if (isOverrun(t, now)) return `running ${Math.round(mins(t.startedAt!, now))}m (expected ${t.expectedMinutes ?? 60}m)`
  if (isAgingReady(t, now)) return `ready ${Math.round(mins(t.readyAt!, now))}m, unstarted`
  return 'on critical path'
}

export function assessJob(job: JobInput, now: Date): JobAssessment {
  const bleed = bleedingTask(job, now)
  return {
    jobId: job.jobId,
    poNumber: job.poNumber ?? null,
    clientName: job.clientName ?? null,
    deliveryDeadline: job.deliveryDeadline,
    variety: job.grainVariety ?? null,
    riskLevel: classifyJobRisk(job, now),
    bufferHours: Math.round(bufferHours(job, now) * 10) / 10,
    currentStage: currentStage(job),
    bleeding: bleed
      ? { taskType: bleed.taskType, status: bleed.status, owner: bleed.assignedToName ?? null, reason: bleedReason(bleed, now) }
      : null,
  }
}

// The constraint = stage with the most waiting work across all jobs; ties broken by oldest ready age.
export function constraintStage(jobs: JobInput[], now: Date): ConstraintInfo | null {
  const byStage = new Map<string, { waiting: number; oldestReadyMinutes: number }>()
  for (const job of jobs) {
    for (const t of job.tasks) {
      if (!WAITING_STATUSES.has(t.status)) continue
      const cur = byStage.get(t.stage) ?? { waiting: 0, oldestReadyMinutes: 0 }
      cur.waiting += 1
      if (t.status === 'ready' && t.readyAt) cur.oldestReadyMinutes = Math.max(cur.oldestReadyMinutes, mins(t.readyAt, now))
      byStage.set(t.stage, cur)
    }
  }
  let best: ConstraintInfo | null = null
  for (const [stage, v] of byStage) {
    const cand: ConstraintInfo = { stage, waiting: v.waiting, oldestReadyMinutes: Math.round(v.oldestReadyMinutes) }
    if (!best || cand.waiting > best.waiting || (cand.waiting === best.waiting && cand.oldestReadyMinutes > best.oldestReadyMinutes)) {
      best = cand
    }
  }
  return best
}

// Tasks whose data has gone quiet: in_progress with no update past expectedMinutes × STALE_FACTOR.
export function staleTasks(jobs: JobInput[], now: Date): StaleTask[] {
  const out: StaleTask[] = []
  for (const job of jobs) {
    for (const t of job.tasks) {
      if (t.status !== 'in_progress' || !t.startedAt) continue
      const quiet = mins(t.startedAt, now)
      if (quiet > (t.expectedMinutes ?? 60) * STALE_FACTOR) {
        out.push({
          jobId: job.jobId, poNumber: job.poNumber ?? null, taskType: t.taskType,
          stage: t.stage, owner: t.assignedToName ?? null, quietMinutes: Math.round(quiet),
        })
      }
    }
  }
  return out
}

// Dedup signature for the proactive sweep: changes only when a risk level or a stale set changes.
export function watchTowerSignature(assessments: JobAssessment[], stale: StaleTask[]): string {
  const a = assessments.map(x => `${x.jobId}:${x.riskLevel}`).sort()
  const s = stale.map(x => `${x.jobId}:${x.taskType}`).sort()
  return crypto.createHash('sha1').update([...a, '|', ...s].join('|')).digest('hex')
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd backend && npx ts-node src/test-watchtower.ts`
Expected: `test-watchtower: PASS`.

- [ ] **Step 5: Register test + typecheck + commit**

Append ` && ts-node src/test-watchtower.ts` to `backend/package.json` `test` script.

```bash
cd backend && npx tsc --noEmit
git add src/services/watchtower.ts src/test-watchtower.ts package.json
git commit -m "feat(watchtower): pure detection engine (buffer/bleed/constraint/staleness)"
```

---

### Task 4: Aggregation + read endpoint (`GET /api/watchtower`)

**Files:**
- Create: `backend/src/services/watchtowerData.ts` (DB → engine glue)
- Create: `backend/src/routes/watchtower.ts`
- Modify: `backend/src/index.ts` (mount router)

**Interfaces:**
- Consumes: engine from Task 3; `workflowFor` from `../workflows/flour` (to map taskType→stage); `Task`, `ProductionJob` models.
- Produces: `buildWatchTower(orgId: string, now?: Date): Promise<WatchTowerPayload>` where `WatchTowerPayload = { threats: JobAssessment[]; constraint: ConstraintInfo | null; stale: StaleTask[]; generatedAt: string }`. Threats sorted behind → at_risk → on_track, then by ascending bufferHours. Route `GET /api/watchtower` (managers only).

- [ ] **Step 1: Implement the aggregation glue**

```ts
// backend/src/services/watchtowerData.ts
import Task from '../models/Task'
import ProductionJob from '../models/ProductionJob'
import { workflowFor, ProductionMode, TaskTemplate } from '../workflows/flour'
import {
  assessJob, constraintStage, staleTasks,
  type JobInput, type TaskInput, type JobAssessment, type ConstraintInfo, type StaleTask, type RiskLevel,
} from './watchtower'

export interface WatchTowerPayload {
  threats: JobAssessment[]
  constraint: ConstraintInfo | null
  stale: StaleTask[]
  generatedAt: string
}

// Open jobs the manager still has to deliver. Terminal states are excluded.
const OPEN_JOB_STATUSES = ['pending', 'in_progress', 'qc_hold']

function stageMap(mode: ProductionMode): Map<string, string> {
  const tpl: TaskTemplate[] = workflowFor(mode)
  return new Map(tpl.map(t => [t.taskType, t.stage]))
}

export async function buildWatchTower(orgId: string, now: Date = new Date()): Promise<WatchTowerPayload> {
  const jobs = await ProductionJob.find({ orgId, status: { $in: OPEN_JOB_STATUSES }, isTest: { $ne: true } })
    .select('poNumber clientName deliveryDeadline grainVariety status productionMode outsourced')
  const jobInputs: JobInput[] = []
  for (const job of jobs) {
    if (!job.get('deliveryDeadline')) continue
    const mode: ProductionMode =
      (job.get('productionMode') as ProductionMode) ?? (job.get('outsourced') ? 'outsourced' : 'in_house')
    const sm = stageMap(mode)
    const ts = await Task.find({ jobId: job._id })
      .select('taskType status roleRequired assignedToName dueDate readyAt startedAt completedAt expectedMinutes')
    const tasks: TaskInput[] = ts.map(t => ({
      taskType: t.get('taskType'),
      stage: sm.get(t.get('taskType')) ?? 'packing',
      status: t.get('status'),
      roleRequired: t.get('roleRequired'),
      assignedToName: t.get('assignedToName') ?? null,
      dueDate: t.get('dueDate') ?? null,
      readyAt: t.get('readyAt') ?? null,
      startedAt: t.get('startedAt') ?? null,
      completedAt: t.get('completedAt') ?? null,
      expectedMinutes: (t.get('expectedMinutes') as number) ?? null,
    }))
    jobInputs.push({
      jobId: String(job._id),
      poNumber: job.get('poNumber') ?? null,
      clientName: job.get('clientName') ?? null,
      deliveryDeadline: job.get('deliveryDeadline'),
      grainVariety: job.get('grainVariety') ?? null,
      status: job.get('status'),
      tasks,
    })
  }

  const order: Record<RiskLevel, number> = { behind: 0, at_risk: 1, on_track: 2 }
  const threats = jobInputs
    .map(j => assessJob(j, now))
    .sort((x, y) => order[x.riskLevel] - order[y.riskLevel] || x.bufferHours - y.bufferHours)

  return {
    threats,
    constraint: constraintStage(jobInputs, now),
    stale: staleTasks(jobInputs, now),
    generatedAt: now.toISOString(),
  }
}
```

- [ ] **Step 2: Create the route (managers only)**

```ts
// backend/src/routes/watchtower.ts
import { Router } from 'express'
import { requireAuth, hasRole } from '../middleware/auth'
import { buildWatchTower } from '../services/watchtowerData'

const router = Router()

// Live watch-tower state. Plant + ops managers only.
router.get('/', requireAuth, async (_req, res) => {
  if (!hasRole(res, 'plant_manager') && !hasRole(res, 'ops_manager')) {
    res.status(403).json({ error: 'forbidden' })
    return
  }
  res.json(await buildWatchTower(res.locals.orgId))
})

export default router
```

- [ ] **Step 3: Mount the router**

In `backend/src/index.ts`, add the import alongside the others and a mount line after `app.use('/api/trace', traceRouter)`:

```ts
import watchtowerRouter from './routes/watchtower'
// ...
app.use('/api/watchtower', watchtowerRouter)
```

- [ ] **Step 4: Typecheck + manual smoke**

Run: `cd backend && npx tsc --noEmit`
Expected: no errors. (Endpoint behavior is verified end-to-end in the frontend tasks; no DB unit test here since `buildWatchTower` is thin glue over the already-tested engine.)

- [ ] **Step 5: Commit**

```bash
cd backend && git add src/services/watchtowerData.ts src/routes/watchtower.ts src/index.ts
git commit -m "feat(watchtower): aggregation glue + GET /api/watchtower (managers)"
```

---

### Task 5: Freshness sweep (persist staleness + proactive escalations)

**Files:**
- Modify: `backend/src/services/watchtowerData.ts` (add `sweepWatchTower`)
- Modify: `backend/src/routes/watchtower.ts` (add `POST /sweep`)

**Interfaces:**
- Consumes: `buildWatchTower`, `watchTowerSignature` (engine), `emitFlag` from `./flags`, `Task` model, `ProductionJob`/`PoDraft` for storing the last signature (store on a lightweight `SystemFlag`-style doc OR reuse an org-scoped marker — here we store the last signature in-memory-safe via a `WatchTowerState` collection-free approach: persist `fidelity` on tasks and dedup escalations by re-reading current flags).
- Produces: `sweepWatchTower(orgId: string, now?: Date): Promise<{ newlyStale: number; cleared: number; escalated: number }>`. Route `POST /api/watchtower/sweep` (managers, called by Cloud Scheduler).

- [ ] **Step 1: Inspect emitFlag's signature**

Run: `cd backend && sed -n '1,40p' src/services/flags.ts`
Expected: confirm `emitFlag({ orgId, type, severity, audience, source, message, payload, createdBy })` and the `SystemFlag` shape. Adjust the call in Step 2 to match the exact fields if they differ.

- [ ] **Step 2: Add the sweep to watchtowerData.ts**

Append to `backend/src/services/watchtowerData.ts`:

```ts
import Task from '../models/Task'   // already imported above; do not duplicate
import { watchTowerSignature } from './watchtower'
import { emitFlag } from './flags'

// Persist staleness onto Task.fidelity and emit one proactive flag per newly-stale task.
// Idempotent: a task already flagged wentStale is not re-emitted; a task that resumed
// (no longer stale) has fidelity.clearedAt stamped. Escalations ride emitFlag now; M2
// PA/bell consumes the same flags later.
export async function sweepWatchTower(orgId: string, now: Date = new Date()) {
  const payload = await buildWatchTower(orgId, now)
  const staleKeys = new Set(payload.stale.map(s => `${s.jobId}:${s.taskType}`))

  let newlyStale = 0, cleared = 0, escalated = 0

  // 1. Mark newly-stale tasks + emit a flag for each.
  for (const s of payload.stale) {
    const task = await Task.findOne({ orgId, jobId: s.jobId, taskType: s.taskType, status: 'in_progress' })
    if (!task) continue
    const fid = task.get('fidelity') ?? {}
    if (!fid.wentStale) {
      await Task.findByIdAndUpdate(task._id, {
        $set: { 'fidelity.wentStale': true, 'fidelity.firstStaleAt': now },
        $unset: { 'fidelity.clearedAt': '' },
      })
      newlyStale++
      await emitFlag({
        orgId, type: 'watchtower_stale', severity: 'warning',
        audience: ['plant_manager', 'ops_manager'], source: 'watchtower',
        message: `${s.poNumber ?? 'Job'} — ${s.taskType} quiet ${s.quietMinutes}m (${s.owner ?? 'unassigned'})`,
        payload: { jobId: s.jobId, taskType: s.taskType, quietMinutes: s.quietMinutes },
        createdBy: 'system',
      })
      escalated++
    }
  }

  // 2. Clear tasks that were stale but have since resumed/completed.
  const previouslyStale = await Task.find({ orgId, 'fidelity.wentStale': true })
    .select('jobId taskType status fidelity')
  for (const t of previouslyStale) {
    const key = `${String(t.get('jobId'))}:${t.get('taskType')}`
    const fid = t.get('fidelity') ?? {}
    if (!staleKeys.has(key) && !fid.clearedAt) {
      await Task.findByIdAndUpdate(t._id, { $set: { 'fidelity.clearedAt': now } })
      cleared++
    }
  }

  // 3. Proactive risk escalation: one flag per PO newly crossing into behind/at_risk,
  //    deduped against the current open watchtower_risk flags via the engine signature.
  const sig = watchTowerSignature(payload.threats, payload.stale)
  void sig // signature reserved for a future cross-sweep dedup store; per-flag dedup below

  for (const a of payload.threats.filter(t => t.riskLevel === 'behind' || t.riskLevel === 'at_risk')) {
    const already = await Task.findOne({ orgId, jobId: a.jobId, taskType: '__risk_marker__' }) // sentinel guard
    void already // (no-op placeholder removed below)
  }

  return { newlyStale, cleared, escalated }
}
```

> **Note for the implementer:** The risk-escalation loop above is intentionally minimal — staleness escalation (steps 1–2) is the v1 proactive signal. Delete the dead step-3 `for` loop body and keep only `const sig = watchTowerSignature(...)` if a risk-escalation flag is not wired in this task; risk is already visible on the live screen (Task 7). If you do wire risk flags, dedup by querying open `SystemFlag` of `type: 'watchtower_risk'` for the same `jobId` before emitting (mirror the staleness dedup). Do not invent a new collection.

- [ ] **Step 3: Add the sweep route**

In `backend/src/routes/watchtower.ts`, add:

```ts
import { buildWatchTower, sweepWatchTower } from '../services/watchtowerData'
// ...
// Proactive sweep — called by Cloud Scheduler (authenticated). Managers may also trigger manually.
router.post('/sweep', requireAuth, async (_req, res) => {
  if (!hasRole(res, 'plant_manager') && !hasRole(res, 'ops_manager')) {
    res.status(403).json({ error: 'forbidden' })
    return
  }
  res.json(await sweepWatchTower(res.locals.orgId))
})
```

- [ ] **Step 4: Typecheck + commit**

Run: `cd backend && npx tsc --noEmit` (resolve the dead step-3 loop per the note so there are no unused-var errors).

```bash
cd backend && git add src/services/watchtowerData.ts src/routes/watchtower.ts
git commit -m "feat(watchtower): freshness sweep — persist staleness + emit escalations"
```

> **Cloud Scheduler wiring (deploy step, not code):** after deploy, create a scheduler job hitting `POST /api/watchtower/sweep` every 10 minutes with a manager service-account token (mirror the existing `/api/po/sweep-expired` scheduling). Document the exact `gcloud scheduler jobs create http` command in the deploy runbook, not this plan.

---

> **Frontend note:** this repo has no frontend test runner — the gate for every frontend task is `cd frontend && npm run build` (`tsc -b && vite build`) plus manual verification at `http://localhost:5173`. Follow existing Tailwind v4 + lucide patterns (see `MaterialsConfigPage.tsx`, `TaskQueue.tsx`).

### Task 6: Frontend API client, types, route + nav entry

**Files:**
- Create: `frontend/src/watchtower/api.ts`
- Create: `frontend/src/watchtower/WatchTowerPage.tsx` (scaffold)
- Modify: `frontend/src/App.tsx` (add route)
- Modify: `frontend/src/nav/navItems.ts` (add nav item)
- Modify: `frontend/src/nav/roleLanding.ts` (managers land on watch tower)

**Interfaces:**
- Produces: types `JobAssessment`, `ConstraintInfo`, `StaleTask`, `WatchTowerPayload` mirroring the backend; `fetchWatchTower(): Promise<WatchTowerPayload>`; default-exported `WatchTowerPage`. Route `/watchtower`.

- [ ] **Step 1: API client + types**

```ts
// frontend/src/watchtower/api.ts
import { apiGet } from '../api/client'

export type RiskLevel = 'on_track' | 'at_risk' | 'behind'

export interface JobAssessment {
  jobId: string
  poNumber: string | null
  clientName: string | null
  deliveryDeadline: string
  variety: string | null
  riskLevel: RiskLevel
  bufferHours: number
  currentStage: string | null
  bleeding: { taskType: string; status: string; owner: string | null; reason: string } | null
}
export interface ConstraintInfo { stage: string; waiting: number; oldestReadyMinutes: number }
export interface StaleTask { jobId: string; poNumber: string | null; taskType: string; stage: string; owner: string | null; quietMinutes: number }
export interface WatchTowerPayload { threats: JobAssessment[]; constraint: ConstraintInfo | null; stale: StaleTask[]; generatedAt: string }

export function fetchWatchTower(): Promise<WatchTowerPayload> {
  return apiGet<WatchTowerPayload>('/watchtower')
}
```

- [ ] **Step 2: Page scaffold (polling shell, panes added in Tasks 7–9)**

```tsx
// frontend/src/watchtower/WatchTowerPage.tsx
import { useEffect, useState } from 'react'
import { fetchWatchTower, type WatchTowerPayload } from './api'

export default function WatchTowerPage() {
  const [data, setData] = useState<WatchTowerPayload | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let live = true
    const load = () => fetchWatchTower().then(d => live && setData(d)).catch(e => live && setError(String(e)))
    load()
    const id = setInterval(load, 45_000) // 45s poll
    return () => { live = false; clearInterval(id) }
  }, [])

  if (error) return <div className="p-6 text-red-600">Watch tower unavailable: {error}</div>
  if (!data) return <div className="p-6 text-gray-500">Loading watch tower…</div>

  const healthy = data.threats.every(t => t.riskLevel === 'on_track') && data.stale.length === 0

  return (
    <div className="p-4 md:p-6 space-y-4">
      <h1 className="text-xl font-semibold text-gray-800">Watch Tower</h1>
      {healthy && <div className="rounded-lg bg-green-50 text-green-700 px-4 py-6 text-center">All clear — every PO on track, all tasks reporting.</div>}
      {/* Panes injected in Tasks 7–9 */}
    </div>
  )
}
```

- [ ] **Step 3: Add the route**

In `frontend/src/App.tsx`, import the page and add a route inside the authenticated routes block, mirroring sibling routes:

```tsx
import WatchTowerPage from './watchtower/WatchTowerPage'
// ...
<Route path="/watchtower" element={<WatchTowerPage />} />
```

- [ ] **Step 4: Add nav item + manager landing**

In `frontend/src/nav/navItems.ts`: add `Gauge` to the lucide import list, and add this as the FIRST item under the `// Work` group (so it tops the drawer for managers):

```ts
  { label: 'Watch Tower', path: '/watchtower', icon: Gauge, section: 'Work', roles: ['plant_manager', 'ops_manager'] },
```

In `frontend/src/nav/roleLanding.ts`, change the manager landings:

```ts
  plant_manager: '/watchtower',
  ops_manager: '/watchtower',
```

- [ ] **Step 5: Build + verify + commit**

Run: `cd frontend && npm run build`
Expected: build succeeds. Then `npm run dev`, log in as a manager → `/watchtower` shows "Loading…" then the all-clear/empty shell.

```bash
cd frontend && git add src/watchtower/api.ts src/watchtower/WatchTowerPage.tsx src/App.tsx src/nav/navItems.ts src/nav/roleLanding.ts
git commit -m "feat(watchtower): frontend api client, page shell, route + nav"
```

---

### Task 7: Primary triad — Horizon, Threat Board, Constraint callout

**Files:**
- Create: `frontend/src/watchtower/panes.tsx` (shared pane components)
- Modify: `frontend/src/watchtower/WatchTowerPage.tsx` (render the triad)

**Interfaces:**
- Consumes: types from Task 6.
- Produces: `HorizonStrip`, `ThreatBoard`, `ConstraintCallout` (named exports), plus `riskColor(level)` and `fmtBuffer(hours)` helpers.

- [ ] **Step 1: Build the triad components**

```tsx
// frontend/src/watchtower/panes.tsx
import type { JobAssessment, ConstraintInfo, RiskLevel } from './api'

export const riskColor = (l: RiskLevel) =>
  l === 'behind' ? 'bg-red-100 text-red-800 border-red-300'
  : l === 'at_risk' ? 'bg-amber-100 text-amber-800 border-amber-300'
  : 'bg-green-50 text-green-700 border-green-200'

export const fmtBuffer = (h: number) =>
  h < 0 ? `${Math.abs(h).toFixed(1)}h over` : `${h.toFixed(1)}h left`

export function ConstraintCallout({ c }: { c: ConstraintInfo | null }) {
  if (!c || c.waiting === 0) return null
  const age = c.oldestReadyMinutes >= 60 ? `${Math.floor(c.oldestReadyMinutes / 60)}h ${c.oldestReadyMinutes % 60}m` : `${c.oldestReadyMinutes}m`
  return (
    <div className="rounded-lg bg-orange-600 text-white px-4 py-3 font-semibold">
      Constraint: {c.stage.toUpperCase()} — {c.waiting} waiting, oldest ready {age}
    </div>
  )
}

export function HorizonStrip({ threats }: { threats: JobAssessment[] }) {
  const buckets: Record<string, JobAssessment[]> = { Overdue: [], Today: [], Tomorrow: [], 'This week': [] }
  const now = Date.now(), day = 86_400_000
  for (const t of threats) {
    const due = new Date(t.deliveryDeadline).getTime()
    if (due < now) buckets.Overdue.push(t)
    else if (due < now + day) buckets.Today.push(t)
    else if (due < now + 2 * day) buckets.Tomorrow.push(t)
    else buckets['This week'].push(t)
  }
  return (
    <div className="grid grid-cols-2 md:grid-cols-4 gap-2">
      {Object.entries(buckets).map(([label, items]) => (
        <div key={label} className="rounded-lg border border-gray-200 p-3">
          <div className="text-xs uppercase text-gray-500">{label}</div>
          <div className="text-2xl font-bold text-gray-800">{items.length}</div>
        </div>
      ))}
    </div>
  )
}

export function ThreatBoard({ threats, onPick }: { threats: JobAssessment[]; onPick: (jobId: string) => void }) {
  const atRisk = threats.filter(t => t.riskLevel !== 'on_track')
  if (atRisk.length === 0) return null
  return (
    <div className="rounded-lg border border-gray-200 divide-y">
      {atRisk.map(t => (
        <button key={t.jobId} onClick={() => onPick(t.jobId)}
          className={`w-full text-left px-4 py-3 flex items-center justify-between border-l-4 ${riskColor(t.riskLevel)}`}>
          <div>
            <div className="font-semibold">{t.poNumber ?? 'Ad-hoc'} · {t.clientName ?? '—'} · {t.variety ?? ''}</div>
            <div className="text-sm opacity-80">
              {t.currentStage ?? 'not started'}
              {t.bleeding && <> — {t.bleeding.taskType} ({t.bleeding.reason}{t.bleeding.owner ? `, ${t.bleeding.owner}` : ''})</>}
            </div>
          </div>
          <div className="text-sm font-bold whitespace-nowrap">{fmtBuffer(t.bufferHours)}</div>
        </button>
      ))}
    </div>
  )
}
```

- [ ] **Step 2: Render the triad in the page**

In `WatchTowerPage.tsx`, add imports and a `useState` for the drill selection, then place the triad above the `{/* Panes injected */}` comment:

```tsx
import { HorizonStrip, ThreatBoard, ConstraintCallout } from './panes'
// inside component, add: const [drillJobId, setDrillJobId] = useState<string | null>(null)
// render:
<HorizonStrip threats={data.threats} />
<ConstraintCallout c={data.constraint} />
<ThreatBoard threats={data.threats} onPick={setDrillJobId} />
```

- [ ] **Step 3: Build + verify + commit**

Run: `cd frontend && npm run build`
Expected: success. Manually seed/at-risk a job and confirm it appears red/amber, sorted least-buffer-first.

```bash
cd frontend && git add src/watchtower/panes.tsx src/watchtower/WatchTowerPage.tsx
git commit -m "feat(watchtower): horizon strip, threat board, constraint callout"
```

---

### Task 8: Pulse, Andon, and Data-Freshness panes

**Files:**
- Modify: `frontend/src/watchtower/panes.tsx` (add `PulsePane`, `FreshnessPane`)
- Modify: `frontend/src/watchtower/WatchTowerPage.tsx` (render them)

**Interfaces:**
- Consumes: `JobAssessment`, `StaleTask`, `ConstraintInfo`.
- Produces: `PulsePane`, `FreshnessPane`. (Andon for QC-hold/blocked reuses existing flags board; this task renders the freshness + pulse panes, with a TODO marker only where it links to the existing `/flags` board — link, do not rebuild.)

- [ ] **Step 1: Add the panes**

```tsx
// append to frontend/src/watchtower/panes.tsx
import type { StaleTask } from './api'

const STAGES = ['milling', 'sieving', 'packing', 'dispatch'] as const

export function PulsePane({ threats }: { threats: JobAssessment[] }) {
  const wip: Record<string, number> = { milling: 0, sieving: 0, packing: 0, dispatch: 0 }
  for (const t of threats) if (t.currentStage && t.currentStage in wip) wip[t.currentStage]++
  return (
    <div className="grid grid-cols-4 gap-2">
      {STAGES.map(s => (
        <div key={s} className="rounded-lg border border-gray-200 p-3 text-center">
          <div className="text-xs uppercase text-gray-500">{s}</div>
          <div className={`text-2xl font-bold ${wip[s] >= 3 ? 'text-orange-600' : 'text-gray-800'}`}>{wip[s]}</div>
        </div>
      ))}
    </div>
  )
}

export function FreshnessPane({ stale }: { stale: StaleTask[] }) {
  if (stale.length === 0) return <div className="text-sm text-green-700">All tasks reporting.</div>
  return (
    <div className="rounded-lg border border-amber-300 bg-amber-50 divide-y divide-amber-200">
      <div className="px-4 py-2 text-xs uppercase text-amber-700 font-semibold">Gone quiet — go check</div>
      {stale.map(s => (
        <div key={`${s.jobId}:${s.taskType}`} className="px-4 py-2 text-sm text-amber-900">
          {s.poNumber ?? 'Job'} · {s.taskType} — no update {s.quietMinutes}m ({s.owner ?? 'unassigned'})
        </div>
      ))}
    </div>
  )
}
```

- [ ] **Step 2: Render in the page (with section labels)**

In `WatchTowerPage.tsx`, after `<ThreatBoard .../>` add:

```tsx
<section><h2 className="text-sm font-semibold text-gray-600 mb-1">Pulse</h2><PulsePane threats={data.threats} /></section>
<section><h2 className="text-sm font-semibold text-gray-600 mb-1">Data freshness</h2><FreshnessPane stale={data.stale} /></section>
```

Add `PulsePane, FreshnessPane` to the `./panes` import. (Andon: add a plain link `<a href="/flags" className="text-sm text-blue-600">Live alarms board →</a>` — the QC-hold/blocked/spec alarms already live on the existing flags board; do not rebuild it here.)

- [ ] **Step 3: Build + verify + commit**

Run: `cd frontend && npm run build`
Expected: success.

```bash
cd frontend && git add src/watchtower/panes.tsx src/watchtower/WatchTowerPage.tsx
git commit -m "feat(watchtower): pulse, data-freshness panes + alarms link"
```

---

### Task 9: Gemba drill — per-job stage timeline

**Files:**
- Create: `backend/src/routes/watchtower.ts` add `GET /:jobId` (job task timeline)
- Modify: `frontend/src/watchtower/api.ts` (add `fetchJobTimeline`)
- Create: `frontend/src/watchtower/JobDrill.tsx`
- Modify: `frontend/src/watchtower/WatchTowerPage.tsx` (render drill modal when `drillJobId` set)

**Interfaces:**
- Produces backend `GET /api/watchtower/:jobId` → `{ jobId, poNumber, tasks: Array<{ taskType, stage, status, owner, expectedMinutes, dueDate, readyAt, startedAt, completedAt, durationMinutes }> }` (managers only). Frontend `fetchJobTimeline(jobId): Promise<JobTimeline>` + `JobDrill` component.

- [ ] **Step 1: Backend timeline endpoint**

In `backend/src/routes/watchtower.ts`, add (keep the manager gate):

```ts
import Task from '../models/Task'
import ProductionJob from '../models/ProductionJob'

router.get('/:jobId', requireAuth, async (req, res) => {
  if (!hasRole(res, 'plant_manager') && !hasRole(res, 'ops_manager')) { res.status(403).json({ error: 'forbidden' }); return }
  const job = await ProductionJob.findOne({ _id: req.params.jobId, orgId: res.locals.orgId }).select('poNumber')
  if (!job) { res.status(404).json({ error: 'not_found' }); return }
  const tasks = await Task.find({ jobId: req.params.jobId, orgId: res.locals.orgId })
    .select('taskType status assignedToName expectedMinutes dueDate readyAt startedAt completedAt durationMinutes sequence')
    .sort({ sequence: 1 })
  res.json({
    jobId: String(job._id), poNumber: job.get('poNumber') ?? null,
    tasks: tasks.map(t => ({
      taskType: t.get('taskType'), status: t.get('status'), owner: t.get('assignedToName') ?? null,
      expectedMinutes: t.get('expectedMinutes') ?? null, dueDate: t.get('dueDate') ?? null,
      readyAt: t.get('readyAt') ?? null, startedAt: t.get('startedAt') ?? null,
      completedAt: t.get('completedAt') ?? null, durationMinutes: t.get('durationMinutes') ?? null,
    })),
  })
})
```

> Place this `/:jobId` route AFTER `/sweep` so the literal path is not shadowed by the param route (mirrors the `millRuns.ts` route-ordering fix noted in CLAUDE.md).

- [ ] **Step 2: Frontend fetch + component**

```ts
// add to frontend/src/watchtower/api.ts
export interface TimelineTask {
  taskType: string; status: string; owner: string | null; expectedMinutes: number | null
  dueDate: string | null; readyAt: string | null; startedAt: string | null
  completedAt: string | null; durationMinutes: number | null
}
export interface JobTimeline { jobId: string; poNumber: string | null; tasks: TimelineTask[] }
export function fetchJobTimeline(jobId: string): Promise<JobTimeline> { return apiGet<JobTimeline>(`/watchtower/${jobId}`) }
```

```tsx
// frontend/src/watchtower/JobDrill.tsx
import { useEffect, useState } from 'react'
import { fetchJobTimeline, type JobTimeline } from './api'

export default function JobDrill({ jobId, onClose }: { jobId: string; onClose: () => void }) {
  const [tl, setTl] = useState<JobTimeline | null>(null)
  useEffect(() => { fetchJobTimeline(jobId).then(setTl).catch(() => setTl(null)) }, [jobId])
  return (
    <div className="fixed inset-0 bg-black/40 flex items-center justify-center p-4 z-50" onClick={onClose}>
      <div className="bg-white rounded-lg max-w-2xl w-full max-h-[80vh] overflow-auto p-4" onClick={e => e.stopPropagation()}>
        <div className="flex justify-between items-center mb-3">
          <h3 className="font-semibold">{tl?.poNumber ?? 'Job'} — timeline</h3>
          <button onClick={onClose} className="text-gray-400">✕</button>
        </div>
        {!tl ? <div className="text-gray-500">Loading…</div> : (
          <ol className="space-y-1">
            {tl.tasks.map(t => {
              const overrun = t.status === 'in_progress' && t.startedAt && t.expectedMinutes &&
                (Date.now() - new Date(t.startedAt).getTime()) / 60000 > t.expectedMinutes * 1.5
              return (
                <li key={t.taskType} className={`flex justify-between text-sm px-2 py-1 rounded ${
                  t.status === 'done' ? 'text-gray-400'
                  : overrun ? 'bg-red-50 text-red-700'
                  : t.status === 'in_progress' ? 'bg-blue-50 text-blue-700'
                  : t.status === 'ready' ? 'text-gray-800' : 'text-gray-400'}`}>
                  <span>{t.taskType} {t.owner ? `· ${t.owner}` : ''}</span>
                  <span>{t.status}{t.expectedMinutes ? ` · exp ${t.expectedMinutes}m` : ''}{t.durationMinutes != null ? ` · took ${t.durationMinutes}m` : ''}</span>
                </li>
              )
            })}
          </ol>
        )}
      </div>
    </div>
  )
}
```

- [ ] **Step 3: Wire the modal into the page**

In `WatchTowerPage.tsx`: `import JobDrill from './JobDrill'` and render at the end of the returned tree:

```tsx
{drillJobId && <JobDrill jobId={drillJobId} onClose={() => setDrillJobId(null)} />}
```

- [ ] **Step 4: Build + verify + commit**

Run: `cd backend && npx tsc --noEmit && cd ../frontend && npm run build`
Expected: both succeed. Click a threat row → modal shows the per-task timeline, in-progress/overrun highlighted.

```bash
git add backend/src/routes/watchtower.ts frontend/src/watchtower/api.ts frontend/src/watchtower/JobDrill.tsx frontend/src/watchtower/WatchTowerPage.tsx
git commit -m "feat(watchtower): gemba drill — per-job stage timeline"
```

---

### Task 10: Admin editor for expected durations

**Files:**
- Modify: `backend/src/routes/watchtower.ts` (add `GET /config/durations`, `PUT /config/durations`)
- Create: `frontend/src/watchtower/DurationConfigPage.tsx`
- Modify: `frontend/src/App.tsx` (route `/watchtower/durations`)
- Modify: `frontend/src/nav/navItems.ts` (Admin nav item)

**Interfaces:**
- Consumes: `DEFAULT_EXPECTED_MINUTES` (Task 1), `TaskDurationConfig` model.
- Produces: `GET /api/watchtower/config/durations` → `{ defaults: Record<string,number>; overrides: Record<string,number> }`; `PUT` body `{ taskType, expectedMinutes }` upserts one override (managers only). Page at `/watchtower/durations`.

- [ ] **Step 1: Backend config routes**

In `backend/src/routes/watchtower.ts` add (place these literal `/config/...` routes BEFORE the `/:jobId` param route):

```ts
import TaskDurationConfig from '../models/TaskDurationConfig'
import { DEFAULT_EXPECTED_MINUTES } from '../services/durations'

router.get('/config/durations', requireAuth, async (_req, res) => {
  if (!hasRole(res, 'plant_manager') && !hasRole(res, 'ops_manager')) { res.status(403).json({ error: 'forbidden' }); return }
  const docs = await TaskDurationConfig.find({ orgId: res.locals.orgId }).select('taskType expectedMinutes').lean()
  const overrides: Record<string, number> = {}
  for (const d of docs) overrides[d.taskType as string] = d.expectedMinutes as number
  res.json({ defaults: DEFAULT_EXPECTED_MINUTES, overrides })
})

router.put('/config/durations', requireAuth, async (req, res) => {
  if (!hasRole(res, 'plant_manager') && !hasRole(res, 'ops_manager')) { res.status(403).json({ error: 'forbidden' }); return }
  const taskType = String(req.body.taskType ?? '')
  const expectedMinutes = Number(req.body.expectedMinutes)
  if (!taskType || !Number.isFinite(expectedMinutes) || expectedMinutes < 1) { res.status(400).json({ error: 'bad_input' }); return }
  await TaskDurationConfig.findOneAndUpdate(
    { orgId: res.locals.orgId, taskType },
    { $set: { expectedMinutes } },
    { upsert: true },
  )
  res.json({ ok: true })
})
```

- [ ] **Step 2: Frontend editor page**

```tsx
// frontend/src/watchtower/DurationConfigPage.tsx
import { useEffect, useState } from 'react'
import { apiGet, apiPut } from '../api/client'

interface Cfg { defaults: Record<string, number>; overrides: Record<string, number> }

export default function DurationConfigPage() {
  const [cfg, setCfg] = useState<Cfg | null>(null)
  const [saving, setSaving] = useState<string | null>(null)
  useEffect(() => { apiGet<Cfg>('/watchtower/config/durations').then(setCfg) }, [])
  if (!cfg) return <div className="p-6 text-gray-500">Loading…</div>
  const types = Object.keys(cfg.defaults)
  const save = async (taskType: string, v: number) => {
    setSaving(taskType)
    await apiPut('/watchtower/config/durations', { taskType, expectedMinutes: v })
    setCfg(c => c && ({ ...c, overrides: { ...c.overrides, [taskType]: v } }))
    setSaving(null)
  }
  return (
    <div className="p-4 md:p-6">
      <h1 className="text-xl font-semibold mb-3">Expected Task Durations</h1>
      <p className="text-sm text-gray-500 mb-4">Drives watch-tower buffer, overrun and staleness detection. Blank = use default.</p>
      <table className="text-sm w-full max-w-xl">
        <thead><tr className="text-left text-gray-500"><th className="py-1">Task</th><th>Default (m)</th><th>Override (m)</th></tr></thead>
        <tbody>
          {types.map(tt => (
            <tr key={tt} className="border-t">
              <td className="py-1 pr-2">{tt}</td>
              <td className="text-gray-400">{cfg.defaults[tt]}</td>
              <td>
                <input type="number" min={1} defaultValue={cfg.overrides[tt] ?? ''}
                  onBlur={e => e.target.value && save(tt, Number(e.target.value))}
                  className="w-24 border rounded px-2 py-0.5" />
                {saving === tt && <span className="ml-2 text-gray-400">saving…</span>}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}
```

- [ ] **Step 3: Route + nav**

In `App.tsx`: `import DurationConfigPage from './watchtower/DurationConfigPage'` and `<Route path="/watchtower/durations" element={<DurationConfigPage />} />`.

In `navItems.ts`, add under the `// Admin` group:

```ts
  { label: 'Task Durations', path: '/watchtower/durations', icon: Gauge, section: 'Admin', roles: ['plant_manager', 'ops_manager'] },
```

- [ ] **Step 4: Build + verify + commit**

Run: `cd backend && npx tsc --noEmit && cd ../frontend && npm run build`
Expected: both succeed. Edit a duration, reload, confirm it persists and the watch tower's buffer math shifts.

```bash
git add backend/src/routes/watchtower.ts frontend/src/watchtower/DurationConfigPage.tsx frontend/src/App.tsx frontend/src/nav/navItems.ts
git commit -m "feat(watchtower): admin editor for expected task durations"
```

---

## Self-Review

**Spec coverage:**
- §3 detection model (buffer-burn, expected durations, staleness) → Tasks 1–3. ✓
- §5 data model (TaskDurationConfig, expectedMinutes snapshot, fidelity hook) → Tasks 1–2. ✓
- §6 architecture (read endpoint + sweep, pure engine isolation, emitFlag delivery) → Tasks 3–5. ✓
- §7 panes (Horizon, Threat, Constraint, Pulse, Andon, Freshness, Gemba drill) → Tasks 7–9. Andon reuses the existing flags board via link (spec allows; not rebuilt). ✓
- §8 scope: gamification NOT built (only the `fidelity` hook, Task 2); trailing analytics & learned-medians NOT built. ✓
- Admin editability of durations (§5.1) → Task 10. ✓

**Placeholder scan:** The only soft spot is Task 5 step-3 risk-escalation loop, explicitly flagged with concrete instructions to either delete or wire-with-dedup — not a silent TODO. Staleness escalation (the v1 proactive signal) is fully specified.

**Type consistency:** `JobAssessment`, `ConstraintInfo`, `StaleTask`, `WatchTowerPayload` are defined identically in backend (`watchtower.ts`/`watchtowerData.ts`) and mirrored in frontend `api.ts`. `bleeding` shape matches across `assessJob` and `ThreatBoard`. Stage set `['inbound','milling','packing','dispatch']` for critical path vs `['milling','sieving','packing','dispatch']` for Pulse display is intentional (sieving is parallel, excluded from buffer math but shown as WIP).

**Open deploy item (not code):** Cloud Scheduler job hitting `POST /api/watchtower/sweep` every 10 min — documented in Task 5's deploy note.
