# Fill-Method Tracking (Machine vs Manual) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Track machine filling and manual filling as separate steps — a distinct (faster) machine-fill duration benchmark, separate observed-rate reporting per method, and a per-run switch that lets a packer flip a job manual↔machine with a warning + manager alarm (never blocked).

**Architecture:** The fill step (`packer_fill_pouches`) gets a second benchmark keyed `packer_fill_pouches_machine`, selected by the task's `fillMethod`. A `benchmarkKeyFor(taskType, fillMethod)` helper maps a machine fill to that key everywhere estimates and rates are computed — so the config UI, the snapshotted `expectedMinutes`, every alarm, and the rate report all become method-aware with one seam. The per-run switch flips `fillMethod`, marks the task `fillMethodOverridden` (which exempts it from the fill skill-gate), re-points its `expectedMinutes` to the new method's benchmark, and emits a `fill_method_switched` manager flag.

**Tech Stack:** Express 5 + Mongoose + TypeScript (backend), React 19 + Vite + Tailwind v4 (frontend), Vitest.

## Global Constraints

- Backend: `npx tsc --noEmit` passes before every commit (`strict: true`, `module: commonjs`, `target: ES2020`). Firebase Admin imports modular only.
- Frontend: verify with `npm run build` (`tsc -b && vite build`), NOT `tsc --noEmit`.
- Vitest: `cd backend && npx vitest run src/<file>.ts`.
- `orgId` always from `res.locals.orgId`. Task routes check role on both start AND complete; state transitions use atomic `findOneAndUpdate`.
- The machine-fill benchmark key is exactly `packer_fill_pouches_machine`. Its basis is `'units'` (same as manual fill). Seeded default: `{ setupMinutes: 15, perUnitMinutes: 0.04 }` (machine is faster than manual's `{ 20, 0.10 }`). Tunable per-org in the Task Durations UI.
- `benchmarkKeyFor(taskType, fillMethod)` returns `'packer_fill_pouches_machine'` only when `taskType === 'packer_fill_pouches' && fillMethod === 'machine'`; otherwise returns `taskType` unchanged.
- The switch is **warn, never block**: it does not require the target fill skill. A switched task carries `fillMethodOverridden: true`, which exempts it from the fill skill-gate on start/complete.
- `fill_method_switched` flag: severity `warning`, audience `['plant_manager','ops_manager']`, source `tasks`.
- Volume is unaffected by fill method (`taskVolume` of a fill task is `targetUnits` either way) — only the setup/perUnit benchmark differs.

---

## File Structure

- `backend/src/services/durations.ts` — add the machine benchmark to `DEFAULT_DURATION_MODEL` + `TASK_UNIT_BASIS`, add `benchmarkKeyFor`, thread `fillMethod` through `expectedMinutesFor`.
- `backend/src/services/taskEngine.ts` — pass the fill task's `fillMethod` into `expectedMinutesFor` at creation.
- `backend/src/services/rateReport.ts` — fetch `fillMethod`, bucket fill tasks by `benchmarkKeyFor` so machine vs manual are separate rows.
- `backend/src/models/Task.ts` — add `fillMethodOverridden` field.
- `backend/src/routes/tasks.ts` — add `POST /:id/fill-method` switch endpoint; exempt overridden tasks from the skill gate.
- `backend/src/services/skills.ts` — no change (helpers already handle fillMethod); the gate exemption lives in `tasks.ts`.
- `frontend/src/tasks/types.ts` — add `fillMethodOverridden` to `Task`.
- `frontend/src/tasks/FillMethodBadge.tsx` (new) — the pill + switch control.
- `frontend/src/tasks/TaskCard.tsx` — render the badge for in-progress fill tasks.

The config UI (`/watchtower/config/durations` + `DurationConfigPage`) needs **no change** — it iterates `Object.keys(DEFAULT_DURATION_MODEL)`, so the machine-fill row appears automatically once the model entry exists (verified in Task 1).

5 tasks: (1) benchmark model, (2) creation wiring, (3) rate-report split, (4) switch backend, (5) switch frontend.

---

### Task 1: Machine-fill benchmark + `benchmarkKeyFor` in `durations.ts`

**Files:**
- Modify: `backend/src/services/durations.ts`
- Test: `backend/src/test-fill-benchmark.ts` (create)

**Interfaces:**
- Consumes: existing `DEFAULT_DURATION_MODEL`, `TASK_UNIT_BASIS`, `unitBasisFor`, `DurationModel`, `FALLBACK_MODEL`.
- Produces:
  - `TASK_UNIT_BASIS['packer_fill_pouches_machine'] = 'units'` and `DEFAULT_DURATION_MODEL['packer_fill_pouches_machine'] = { setupMinutes: 15, perUnitMinutes: 0.04 }`.
  - `benchmarkKeyFor(taskType: string, fillMethod?: 'machine' | 'manual' | null): string` — the duration key for a task, folding machine fill onto its own key.
  - `expectedMinutesFor(taskType: string, volume: number, overrides: Record<string, DurationModel>, fillMethod?: 'machine' | 'manual' | null): number` — now resolves the benchmark via `benchmarkKeyFor`. Existing 3-arg calls still compile (fillMethod optional).

- [ ] **Step 1: Write the failing test**

Create `backend/src/test-fill-benchmark.ts`:

```ts
import { test } from 'vitest'
import assert from 'assert'
import { benchmarkKeyFor, expectedMinutesFor, unitBasisFor, DEFAULT_DURATION_MODEL } from './services/durations'

test('benchmarkKeyFor: machine fill maps to its own key', () => {
  assert.equal(benchmarkKeyFor('packer_fill_pouches', 'machine'), 'packer_fill_pouches_machine')
  assert.equal(benchmarkKeyFor('packer_fill_pouches', 'manual'), 'packer_fill_pouches')
  assert.equal(benchmarkKeyFor('packer_fill_pouches', undefined), 'packer_fill_pouches')
  assert.equal(benchmarkKeyFor('miller_milling', 'machine'), 'miller_milling') // only fill is split
})

test('machine-fill benchmark exists and has units basis', () => {
  assert.deepEqual(DEFAULT_DURATION_MODEL['packer_fill_pouches_machine'], { setupMinutes: 15, perUnitMinutes: 0.04 })
  assert.equal(unitBasisFor('packer_fill_pouches_machine'), 'units')
})

test('expectedMinutesFor: machine fill is faster than manual for the same volume', () => {
  // manual: 20 + 0.10*1000 = 120 ; machine: 15 + 0.04*1000 = 55
  assert.equal(expectedMinutesFor('packer_fill_pouches', 1000, {}, 'manual'), 120)
  assert.equal(expectedMinutesFor('packer_fill_pouches', 1000, {}, 'machine'), 55)
})

test('expectedMinutesFor: omitting fillMethod uses the manual (default) benchmark', () => {
  assert.equal(expectedMinutesFor('packer_fill_pouches', 1000, {}), 120)
})

test('expectedMinutesFor: per-org override on the machine key wins', () => {
  const ov = { packer_fill_pouches_machine: { setupMinutes: 10, perUnitMinutes: 0.02 } }
  assert.equal(expectedMinutesFor('packer_fill_pouches', 1000, ov, 'machine'), 30) // 10 + 0.02*1000
})
```

- [ ] **Step 2: Run the test to confirm it fails**

Run: `cd backend && npx vitest run src/test-fill-benchmark.ts`
Expected: FAIL — `benchmarkKeyFor` not exported; machine key absent.

- [ ] **Step 3: Implement in `durations.ts`**

(a) Add the machine key to `TASK_UNIT_BASIS` (right after the `packer_fill_pouches: 'units',` line):

```ts
  packer_fill_pouches_machine: 'units',
```

(b) Add the machine benchmark to `DEFAULT_DURATION_MODEL` (right after the `packer_fill_pouches: { setupMinutes: 20, perUnitMinutes: 0.10 },` line):

```ts
  packer_fill_pouches_machine: { setupMinutes: 15, perUnitMinutes: 0.04 }, // machine is faster than manual fill
```

(c) Add `benchmarkKeyFor` just above `expectedMinutesFor`:

```ts
// The duration key for a task. Fill is one task type split by method: a machine fill scales on its
// own (faster) benchmark, everything else keys on its taskType.
export function benchmarkKeyFor(taskType: string, fillMethod?: 'machine' | 'manual' | null): string {
  return taskType === 'packer_fill_pouches' && fillMethod === 'machine' ? 'packer_fill_pouches_machine' : taskType
}
```

(d) Replace `expectedMinutesFor` with the method-aware version:

```ts
// Override (per-org) wins over seeded default over fallback. Volume is ignored for 'none'-basis
// tasks. A machine fill resolves to the packer_fill_pouches_machine benchmark. Floored at 1 minute.
export function expectedMinutesFor(
  taskType: string, volume: number, overrides: Record<string, DurationModel>,
  fillMethod?: 'machine' | 'manual' | null,
): number {
  const key = benchmarkKeyFor(taskType, fillMethod)
  const model = overrides[key] ?? DEFAULT_DURATION_MODEL[key] ?? FALLBACK_MODEL
  const vol = unitBasisFor(key) === 'none' ? 0 : Math.max(0, Number(volume) || 0)
  return Math.max(1, Math.round(model.setupMinutes + model.perUnitMinutes * vol))
}
```

- [ ] **Step 4: Run the test to confirm it passes**

Run: `cd backend && npx vitest run src/test-fill-benchmark.ts`
Expected: PASS (5 tests).

- [ ] **Step 5: Confirm the config UI picks up the new row (no code change needed)**

The config route iterates `Object.keys(DEFAULT_DURATION_MODEL)`, so `packer_fill_pouches_machine` now appears in `GET /watchtower/config/durations` `defaults`/`basis`, and the `DurationConfigPage` renders it as an editable row automatically. No change required — just verify the reasoning holds by reading `backend/src/routes/watchtower.ts` GET `/config/durations` (it maps `DEFAULT_DURATION_MODEL` keys). Note it in the report.

- [ ] **Step 6: Typecheck + run the existing durations tests (nothing regressed)**

Run: `cd backend && npx tsc --noEmit && npx vitest run src/test-durations.ts src/test-task-volume.ts`
Expected: tsc clean; existing durations/volume tests still pass (the 3-arg `expectedMinutesFor` calls in them are unaffected — `fillMethod` is optional).

- [ ] **Step 7: Commit**

```bash
git add backend/src/services/durations.ts backend/src/test-fill-benchmark.ts
git commit -m "feat(durations): separate machine-fill benchmark + benchmarkKeyFor"
```

---

### Task 2: Use the machine benchmark when the fill task is created

**Files:**
- Modify: `backend/src/services/taskEngine.ts` (the `createTasksForJob` insert map)
- Test: `backend/src/test-fill-benchmark-creation.ts` (create)

**Interfaces:**
- Consumes: `expectedMinutesFor(taskType, volume, overrides, fillMethod?)` (Task 1); `createTasksForJob(jobId, orgId, productCategory)`.
- Produces: a `packer_fill_pouches` task created for a machine-filled product gets the machine benchmark stamped into `expectedMinutes`.

- [ ] **Step 1: Write the failing test**

Create `backend/src/test-fill-benchmark-creation.ts`:

```ts
import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import ProductionJob from './models/ProductionJob'
import ProductConfig from './models/ProductConfig'
import Task from './models/Task'
import { createTasksForJob } from './services/taskEngine'

async function fillTaskFor(orgId: string, variety: string, machineFilled: boolean) {
  await ProductConfig.create({ orgId, productKey: variety, machineFilled } as any)
  const job = await ProductionJob.create({
    orgId, product: 'P', productCategory: 'flour', qty: 1000, unit: 'kg', status: 'pending',
    shortId: `FB-${machineFilled ? 'M' : 'H'}`, productionMode: 'in_house', grainVariety: variety,
    targetUnits: 1000, packSizeGrams: 1000, packForm: 'pouch', isTest: false, createdBy: 'qa',
  } as any)
  await createTasksForJob(String(job._id), orgId, 'flour')
  return Task.findOne({ jobId: job._id, taskType: 'packer_fill_pouches' }).lean()
}

test('machine-filled product → fill task uses the machine benchmark (55 for 1000u)', async () => {
  await connectDB()
  const t = await fillTaskFor('fb-machine', 'machvar', true)
  assert.equal(t!.fillMethod, 'machine')
  assert.equal(t!.expectedMinutes, 55) // 15 + 0.04*1000
})

test('manual-filled product → fill task uses the manual benchmark (120 for 1000u)', async () => {
  await connectDB()
  const t = await fillTaskFor('fb-manual', 'manvar', false)
  assert.equal(t!.fillMethod, 'manual')
  assert.equal(t!.expectedMinutes, 120) // 20 + 0.10*1000
})
```

- [ ] **Step 2: Run the test to confirm it fails**

Run: `cd backend && npx vitest run src/test-fill-benchmark-creation.ts`
Expected: FAIL — the machine job's fill task shows `expectedMinutes` 120 (manual benchmark), not 55, because creation doesn't pass `fillMethod` yet.

- [ ] **Step 3: Pass `fillMethod` into the estimate at creation**

In `backend/src/services/taskEngine.ts`, inside `createTasksForJob`'s `template.map(...)` insert object, change the `expectedMinutes` line from:

```ts
        expectedMinutes: expectedMinutesFor(t.taskType, vol, durationOverrides),
```

to:

```ts
        expectedMinutes: expectedMinutesFor(t.taskType, vol, durationOverrides, t.taskType === 'packer_fill_pouches' ? fillMethod : undefined),
```

(`fillMethod` is already computed earlier in the function — `const fillMethod = pcfg?.get('machineFilled') ? 'machine' : 'manual'` — and stamped onto the fill task on the next line. This just feeds it to the estimate too.)

- [ ] **Step 4: Run the test to confirm it passes**

Run: `cd backend && npx vitest run src/test-fill-benchmark-creation.ts`
Expected: PASS (2 tests).

- [ ] **Step 5: Typecheck**

Run: `cd backend && npx tsc --noEmit`
Expected: clean.

- [ ] **Step 6: Commit**

```bash
git add backend/src/services/taskEngine.ts backend/src/test-fill-benchmark-creation.ts
git commit -m "feat(durations): stamp machine-fill estimate on machine-filled jobs at creation"
```

---

### Task 3: Split the observed-rate report by fill method

**Files:**
- Modify: `backend/src/services/rateReport.ts`
- Test: `backend/src/test-fill-rate-split.ts` (create)

**Interfaces:**
- Consumes: `benchmarkKeyFor` (Task 1).
- Produces: `RateTaskInput` gains `fillMethod?: 'machine' | 'manual' | null`; `aggregateRates` buckets fill tasks by `benchmarkKeyFor(taskType, fillMethod)`, so machine and manual fill appear as separate rows (`packer_fill_pouches_machine` vs `packer_fill_pouches`), each with its own observed rate and configured comparison.

- [ ] **Step 1: Write the failing test**

Create `backend/src/test-fill-rate-split.ts`:

```ts
import { test } from 'vitest'
import assert from 'assert'
import { aggregateRates, RateTaskInput } from './services/rateReport'
import { DEFAULT_DURATION_MODEL } from './services/durations'

const NOW = new Date('2026-07-01T06:30:00.000Z')
const today = new Date('2026-07-01T04:00:00Z')

test('fill tasks split into machine vs manual rows with distinct observed rates', () => {
  const tasks: RateTaskInput[] = [
    { taskType: 'packer_fill_pouches', unitBasis: 'units', volume: 1000, durationMinutes: 55, completedAt: today, fillMethod: 'machine' },
    { taskType: 'packer_fill_pouches', unitBasis: 'units', volume: 1000, durationMinutes: 55, completedAt: today, fillMethod: 'machine' },
    { taskType: 'packer_fill_pouches', unitBasis: 'units', volume: 1000, durationMinutes: 120, completedAt: today, fillMethod: 'manual' },
    { taskType: 'packer_fill_pouches', unitBasis: 'units', volume: 1000, durationMinutes: 120, completedAt: today, fillMethod: 'manual' },
  ]
  const rep = aggregateRates(tasks, DEFAULT_DURATION_MODEL, NOW)
  const rows = rep.windows.find(w => w.key === 'today')!.rows
  const machine = rows.find(r => r.taskType === 'packer_fill_pouches_machine')!
  const manual = rows.find(r => r.taskType === 'packer_fill_pouches')!
  assert.ok(machine, 'machine fill row present')
  assert.ok(manual, 'manual fill row present')
  assert.equal(machine.n, 2)
  assert.equal(manual.n, 2)
  assert.equal(machine.observedPerUnit, 0.055) // 110/2000
  assert.equal(manual.observedPerUnit, 0.12)   // 240/2000
  // each row compares against ITS OWN configured benchmark
  assert.equal(machine.configuredPerUnitMinutes, 0.04)
  assert.equal(manual.configuredPerUnitMinutes, 0.10)
})
```

- [ ] **Step 2: Run the test to confirm it fails**

Run: `cd backend && npx vitest run src/test-fill-rate-split.ts`
Expected: FAIL — `RateTaskInput` has no `fillMethod`; both bucket under `packer_fill_pouches` (one row), no `_machine` row.

- [ ] **Step 3: Implement the split in `rateReport.ts`**

(a) Add `benchmarkKeyFor` to the durations import at the top:

```ts
import { DEFAULT_DURATION_MODEL, DurationModel, loadDurationOverrides, unitBasisFor, benchmarkKeyFor } from './durations'
```

(b) Add `fillMethod` to `RateTaskInput`:

```ts
export interface RateTaskInput {
  taskType: string
  unitBasis: 'kg' | 'units' | 'none'
  volume: number
  durationMinutes: number
  completedAt: Date
  fillMethod?: 'machine' | 'manual' | null
}
```

(c) In `aggregateRates`, bucket by the benchmark key instead of the raw taskType. Change the bucketing line inside the `for (const t of tasks)` loop from:

```ts
      let acc = buckets[i].get(t.taskType)
```

to:

```ts
      const key = benchmarkKeyFor(t.taskType, t.fillMethod)
      let acc = buckets[i].get(key)
```

and update the `buckets[i].set(...)` on the same branch to use `key`:

```ts
      if (!acc) { acc = { basis: t.unitBasis, n: 0, totalDur: 0, totalVol: 0, ratedDur: 0, ratedVol: 0, durs: [] }; buckets[i].set(key, acc) }
```

(The row-building `map` already keys off the bucket's own key via `[...buckets[i].entries()].map(([taskType, a]) => ...)`, so each row's `taskType` and its `configured[taskType]` lookup now correctly use the benchmark key — machine rows compare to the machine benchmark.)

(d) In `computeRateReport`, fetch and pass `fillMethod`. Change the `.select(...)`:

```ts
  }).select('taskType unitBasis volume durationMinutes completedAt fillMethod').lean()
```

and add it to the mapped `tasks`:

```ts
  const tasks: RateTaskInput[] = docs.map(d => ({
    taskType: d.taskType as string,
    unitBasis: (d.unitBasis as RateTaskInput['unitBasis']) ?? unitBasisFor(d.taskType as string),
    volume: Number(d.volume) || 0,
    durationMinutes: Number(d.durationMinutes) || 0,
    completedAt: d.completedAt as Date,
    fillMethod: (d.fillMethod as 'machine' | 'manual' | undefined) ?? null,
  }))
```

- [ ] **Step 4: Run the test to confirm it passes**

Run: `cd backend && npx vitest run src/test-fill-rate-split.ts`
Expected: PASS. Then `cd backend && npx vitest run src/test-rate-report.ts` — the existing rate-report tests still pass (non-fill tasks bucket by taskType exactly as before, since `benchmarkKeyFor` returns the taskType unchanged for them).

- [ ] **Step 5: Typecheck**

Run: `cd backend && npx tsc --noEmit`
Expected: clean.

- [ ] **Step 6: Commit**

```bash
git add backend/src/services/rateReport.ts backend/src/test-fill-rate-split.ts
git commit -m "feat(rates): split fill observed rates by method (machine vs manual)"
```

---

### Task 4: Per-run switch — backend (endpoint + gate exemption)

**Files:**
- Modify: `backend/src/models/Task.ts` (add `fillMethodOverridden`)
- Modify: `backend/src/routes/tasks.ts` (switch endpoint; export + exempt `skillGateError`)
- Test: `backend/src/test-fill-switch.ts` (create)

**Interfaces:**
- Consumes: `expectedMinutesFor` + `loadDurationOverrides` (durations), `emitFlag` (flags), `as`/`makeJob` (test harness).
- Produces:
  - `Task.fillMethodOverridden: boolean` (default false).
  - `POST /api/tasks/:id/fill-method` body `{ fillMethod: 'machine'|'manual' }` — owner of an in-progress fill task flips its method; recomputes `expectedMinutes`; sets `fillMethodOverridden: true`; emits `fill_method_switched`. Returns `{ ok, fillMethod, expectedMinutes }`.
  - `export async function skillGateError(uid, taskType, fillMethod?, overridden?)` — returns `null` (exempt) for a `packer_fill_pouches` task with `overridden` true.

- [ ] **Step 1: Write the failing test**

Create `backend/src/test-fill-switch.ts`:

```ts
import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import Task from './models/Task'
import User from './models/User'
import SystemFlag from './models/SystemFlag'
import { as, makeJob } from './test/http'
import { skillGateError } from './routes/tasks'

async function inProgressFill(orgId: string, uid: string) {
  const job = await makeJob(orgId, { targetUnits: 1000, packSizeGrams: 1000 })
  return Task.create({
    orgId, jobId: job._id, taskType: 'packer_fill_pouches', roleRequired: 'packer', sequence: 1,
    status: 'in_progress', assignedTo: uid, assignedToName: 'Ravi', fillMethod: 'manual',
    volume: 1000, unitBasis: 'units', expectedMinutes: 120,
  })
}

test('owner switches manual → machine: updates method, override, estimate; emits flag', async () => {
  await connectDB()
  const orgId = 'fs-ok', uid = 'ravi'
  const t = await inProgressFill(orgId, uid)
  const res = await as({ roles: ['packer'], orgId, uid }).post(`/api/tasks/${t._id}/fill-method`).send({ fillMethod: 'machine' })
  assert.equal(res.status, 200)
  const after = await Task.findById(t._id).lean()
  assert.equal(after!.fillMethod, 'machine')
  assert.equal(after!.fillMethodOverridden, true)
  assert.equal(after!.expectedMinutes, 55) // machine benchmark for 1000 units
  const flag = await SystemFlag.findOne({ orgId, type: 'fill_method_switched', 'payload.taskId': String(t._id) })
  assert.ok(flag, 'fill_method_switched flag emitted')
  assert.equal(flag!.get('severity'), 'warning')
})

test('a non-owner cannot switch (403)', async () => {
  await connectDB()
  const orgId = 'fs-noown'
  const t = await inProgressFill(orgId, 'ravi')
  const res = await as({ roles: ['packer'], orgId, uid: 'someone-else' }).post(`/api/tasks/${t._id}/fill-method`).send({ fillMethod: 'machine' })
  assert.equal(res.status, 403)
})

test('bad method → 400; not in-progress → 409', async () => {
  await connectDB()
  const orgId = 'fs-bad', uid = 'ravi'
  const t = await inProgressFill(orgId, uid)
  const bad = await as({ roles: ['packer'], orgId, uid }).post(`/api/tasks/${t._id}/fill-method`).send({ fillMethod: 'rocket' })
  assert.equal(bad.status, 400)
  await Task.updateOne({ _id: t._id }, { $set: { status: 'ready' } })
  const notInProg = await as({ roles: ['packer'], orgId, uid }).post(`/api/tasks/${t._id}/fill-method`).send({ fillMethod: 'machine' })
  assert.equal(notInProg.status, 409)
})

test('skill gate exempts an overridden fill task (warn, not block)', async () => {
  await connectDB()
  const orgId = 'fs-gate', uid = 'manualonly'
  await User.create({ firebaseUid: uid, orgId, email: 'm@x.io', skills: ['manual_fill'] } as any)
  // lacks machine_fill: a machine fill blocks normally, but is exempt when overridden
  assert.equal(await skillGateError(uid, 'packer_fill_pouches', 'machine', false), 'skill_required')
  assert.equal(await skillGateError(uid, 'packer_fill_pouches', 'machine', true), null)
})
```

> If `makeJob`'s options differ, pass whatever it supports — the test sets the fill task's `volume` directly, so the job only needs to exist. `User` model field names: check `backend/src/models/User.ts` (the skill-gate reads `User.findOne({ firebaseUid }).select('skills')`, so use `firebaseUid` + `skills`).

- [ ] **Step 2: Run the test to confirm it fails**

Run: `cd backend && npx vitest run src/test-fill-switch.ts`
Expected: FAIL — `skillGateError` not exported; `/fill-method` route 404; `fillMethodOverridden` not persisted.

- [ ] **Step 3: Add `fillMethodOverridden` to the Task schema**

In `backend/src/models/Task.ts`, immediately after the `fillMethod` field line, add:

```ts
  fillMethodOverridden: { type: Boolean, default: false }, // set true when a packer switched the method mid-run (skill-gate exempt, manager-alarmed)
```

- [ ] **Step 4: Export + exempt `skillGateError`, add the switch endpoint**

In `backend/src/routes/tasks.ts`:

(a) Ensure these imports exist at the top (add any missing):

```ts
import { expectedMinutesFor, loadDurationOverrides } from '../services/durations'
import { emitFlag } from '../services/flags'
```

(`ProductionJob` is already imported — it's used in the complete handler.)

(b) Change `skillGateError` to be exported and to exempt overridden fill tasks:

```ts
export async function skillGateError(uid: string, taskType: string, fillMethod?: 'machine' | 'manual' | null, overridden?: boolean): Promise<string | null> {
  if (!TASK_TYPE_SKILLS[taskType]) return null
  // A mid-run method switch is warn-not-block: the manager was alarmed, so don't hard-gate completion
  // on the target fill skill the switcher may not hold.
  if (taskType === 'packer_fill_pouches' && overridden) return null
  const u = await User.findOne({ firebaseUid: uid }).select('skills').lean()
  const skills = (u?.skills as string[] | undefined) ?? []
  return skillMatchesTask(skills, { taskType, fillMethod }) ? null : 'skill_required'
}
```

(c) Update the two `skillGateError(...)` call sites (in `/:id/start` and `/:id/complete`) to pass the override flag:

```ts
    const gateErr = await skillGateError(res.locals.uid, task.get('taskType'), task.get('fillMethod'), task.get('fillMethodOverridden'))
```

(d) Add the switch endpoint. Place it near the other `/:id/*` task routes (e.g. right after the `/:id/complete` handler):

```ts
// Per-run fill-method switch: the packer working an in-progress fill task flips machine↔manual.
// Warn-not-block — no skill gate; re-points the estimate to the new method's benchmark, marks the
// task overridden (which exempts it from the fill skill-gate), and alarms managers.
router.post('/:id/fill-method', requireAuth, async (req, res) => {
  const method = req.body?.fillMethod
  if (method !== 'machine' && method !== 'manual') return res.status(400).json({ error: 'bad_fill_method' })
  try {
    const task = await Task.findOne({ _id: req.params.id, orgId: res.locals.orgId })
    if (!task) return res.status(404).json({ error: 'Task not found' })
    if (task.get('taskType') !== 'packer_fill_pouches') return res.status(400).json({ error: 'not_a_fill_task' })
    if (task.get('status') !== 'in_progress') return res.status(409).json({ error: 'not_in_progress' })
    if (task.get('assignedTo') !== res.locals.uid) return res.status(403).json({ error: 'not_your_task' })
    const from = (task.get('fillMethod') as 'machine' | 'manual' | undefined) ?? 'manual'
    if (from === method) return res.json({ ok: true, unchanged: true })

    const overrides = await loadDurationOverrides(res.locals.orgId)
    const expectedMinutes = expectedMinutesFor('packer_fill_pouches', Number(task.get('volume')) || 0, overrides, method)
    const updated = await Task.findOneAndUpdate(
      { _id: task._id, orgId: res.locals.orgId, status: 'in_progress', assignedTo: res.locals.uid },
      { $set: { fillMethod: method, fillMethodOverridden: true, expectedMinutes } },
    )
    if (!updated) return res.status(409).json({ error: 'switch_failed' })

    const job = await ProductionJob.findById(task.get('jobId')).select('shortId')
    await emitFlag({
      orgId: res.locals.orgId, type: 'fill_method_switched', severity: 'warning', source: 'tasks',
      audience: ['plant_manager', 'ops_manager'],
      message: `${res.locals.displayName || 'A packer'} switched fill ${from} → ${method} on ${job?.get('shortId') ?? 'a job'}`,
      payload: { jobId: String(task.get('jobId')), taskId: String(task._id), from, to: method, by: res.locals.uid },
      createdBy: res.locals.uid,
    })
    res.json({ ok: true, fillMethod: method, expectedMinutes })
  } catch (err) {
    console.error('[fill-method switch]', err)
    res.status(400).json({ error: 'fill_method_switch_failed' })
  }
})
```

- [ ] **Step 5: Run the test to confirm it passes**

Run: `cd backend && npx vitest run src/test-fill-switch.ts`
Expected: PASS (4 tests).

- [ ] **Step 6: Typecheck**

Run: `cd backend && npx tsc --noEmit`
Expected: clean.

- [ ] **Step 7: Commit**

```bash
git add backend/src/models/Task.ts backend/src/routes/tasks.ts backend/src/test-fill-switch.ts
git commit -m "feat(tasks): per-run fill-method switch (warn-not-block, gate-exempt, alarmed)"
```

---

### Task 5: Per-run switch — frontend pill + switch control

Show the fill method on the packer's card and let them flip it (with a warning). No frontend test infra — verify with the build.

**Files:**
- Modify: `frontend/src/tasks/types.ts` (add `fillMethodOverridden`)
- Create: `frontend/src/tasks/FillMethodBadge.tsx`
- Modify: `frontend/src/tasks/TaskCard.tsx` (render the badge for fill tasks)

**Interfaces:**
- Consumes: `POST /tasks/:id/fill-method` (Task 4); `apiPost`; `Task` type; `TaskCard`'s `onComplete` (used as the refetch after a switch).

- [ ] **Step 1: Add `fillMethodOverridden` to the `Task` type**

In `frontend/src/tasks/types.ts`, right after the `fillMethod?: ...` line, add:

```ts
  fillMethodOverridden?: boolean // true once a packer switched the method mid-run
```

- [ ] **Step 2: Create `FillMethodBadge.tsx`**

Create `frontend/src/tasks/FillMethodBadge.tsx`:

```tsx
import { useState } from 'react'
import { apiPost } from '../api/client'
import type { Task } from './types'

// Shows the fill method as a pill, and (while in progress) lets the packer flip machine↔manual.
// The switch warns but never blocks; the backend re-times the step and alarms managers.
export default function FillMethodBadge({ task, onSwitched }: { task: Task; onSwitched: () => void }) {
  const [busy, setBusy] = useState(false)
  const method = task.fillMethod ?? 'manual'
  const other = method === 'machine' ? 'manual' : 'machine'
  const label = method === 'machine' ? 'Machine filled' : 'Manually filled'
  const pillCls = method === 'machine' ? 'bg-blue-100 text-blue-700' : 'bg-gray-100 text-gray-600'

  const switchMethod = async () => {
    if (!confirm(`Switch this job from ${method} to ${other} filling?\n\nThis will be flagged to managers and re-times the step against the ${other} benchmark. Continue?`)) return
    setBusy(true)
    try { await apiPost(`/tasks/${task._id}/fill-method`, { fillMethod: other }); onSwitched() }
    catch { alert("Couldn't switch fill method — check the connection.") }
    finally { setBusy(false) }
  }

  return (
    <div className="flex items-center gap-2 text-xs mb-2">
      <span className={`px-2 py-0.5 rounded-full font-medium ${pillCls}`}>{label}</span>
      {task.fillMethodOverridden && <span className="text-gray-400">· switched</span>}
      {task.status === 'in_progress' && (
        <button onClick={switchMethod} disabled={busy} className="text-blue-600 underline disabled:opacity-40">
          {busy ? 'switching…' : `Switch to ${other}`}
        </button>
      )}
    </div>
  )
}
```

- [ ] **Step 3: Render the badge in `TaskCard.tsx`**

In `frontend/src/tasks/TaskCard.tsx`:

(a) Add the import near the other imports:

```tsx
import FillMethodBadge from './FillMethodBadge'
```

(b) In the card's expanded body, render the badge for fill tasks — place it just **before** the in-progress form block (the `{task.status === 'in_progress' && (() => { ... <FormComp .../> ... })()}` render):

```tsx
          {task.taskType === 'packer_fill_pouches' && (
            <FillMethodBadge task={task} onSwitched={() => onComplete(task.jobId?._id)} />
          )}
```

(The pill shows for any fill task; the Switch button only renders while in progress. `onComplete` is the queue's refetch — after a switch, the card re-renders with the new method and re-timed estimate.)

- [ ] **Step 4: Build the frontend**

Run: `cd frontend && npm run build`
Expected: PASS (`tsc -b && vite build` clean). If `tsc -b` flags an unused import, remove it.

- [ ] **Step 5: Commit**

```bash
git add frontend/src/tasks/types.ts frontend/src/tasks/FillMethodBadge.tsx frontend/src/tasks/TaskCard.tsx
git commit -m "feat(tasks): fill-method pill + per-run switch control on the packer card"
```

---

## Final Verification

- [ ] **Backend suite** — `cd backend && npm test` → all pass (existing + 4 new suites).
- [ ] **Backend typecheck** — `cd backend && npx tsc --noEmit` → clean.
- [ ] **Frontend build** — `cd frontend && npm run build` → clean.
- [ ] **Manual smoke (hand to Tahsin — no headless browser here):**
  - **Task Durations** (`/watchtower/durations`): a new **`packer_fill_pouches_machine`** row appears, editable, separate from `packer_fill_pouches`.
  - Create a **machine-filled** product (Product Config → Machine-filled checkbox) and a job → its fill task's expected time uses the faster machine benchmark (visible in the Watch Tower job drill).
  - **Task Rates** (`/watchtower/rates`): once machine and manual fills complete, they show as **two rows** with separate observed rates.
  - As a packer on an in-progress fill card: the **Machine/Manually filled pill** shows; **Switch** prompts a warning, flips it, and (as a manager) a **`fill_method_switched`** flag appears on `/flags`.

## Notes & Deferred (YAGNI)

- **Config row label** is the raw key `packer_fill_pouches_machine` — consistent with the page's existing raw-key rows; a friendly-label pass is deferred.
- **Switch is owner-only, in-progress-only** — a packer switches the task they're actively working. Switching before pickup / by a manager is deliberately out of scope.
- **`fill_method_switched` has no auto-resolve** — it's an informational manager alarm (like `completion_variance`); managers acknowledge it. Consistent with the existing one-shot flags.
- **Rush/merged fill cards**: the badge renders on the standard single-job fill card; the consolidated-run path is unchanged (out of scope).

---

## Self-Review

**Spec coverage:**
- "separate machine-fill rate benchmark" → Task 1 (`packer_fill_pouches_machine` + `benchmarkKeyFor`) + Task 2 (used at creation). ✓
- "track machine vs manual job data separately" → Task 3 (rate report split by method). ✓
- "switch a manual job to machine, warn but don't block" → Task 4 (endpoint, `fillMethodOverridden`, gate exemption, alarm) + Task 5 (pill + switch UI). ✓
- Config row for the machine benchmark → automatic via Task 1 (verified in Task 1 Step 5). ✓

**Type consistency:** `benchmarkKeyFor(taskType, fillMethod?)` and the 4-arg `expectedMinutesFor(taskType, volume, overrides, fillMethod?)` are used identically in durations, taskEngine (Task 2), rateReport (Task 3), and the switch endpoint (Task 4). `fillMethodOverridden` is `boolean` on the Task schema (Task 4), the `skillGateError` 4th param (Task 4), and the frontend `Task` type (Task 5). The machine key string `'packer_fill_pouches_machine'` is identical across model, benchmarkKeyFor, and tests. ✓

**Placeholder scan:** every code step contains full code; no TBD/omissions. ✓
