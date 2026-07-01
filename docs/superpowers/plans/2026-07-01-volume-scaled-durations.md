# Volume-Scaled Task Durations + Rate Reporting Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make a task's expected duration a linear function of the work volume it processes (`setup + perUnit × volume`), so alarms fire correctly for big vs. small jobs, and add a report of *observed* rates per task type over date-range windows.

**Architecture:** The estimate stays snapshotted onto each task at creation (unchanged design), but the snapshot value is now computed from the job's volume via a per-task-type linear model. Because every alarm already reads `task.expectedMinutes`, volume-awareness flows through the watch-tower engine with zero changes there. We additionally snapshot `volume` + `unitBasis` onto each task so that, on completion, `durationMinutes / volume` yields an observed rate; a reporting service buckets completed tasks into IST date windows and compares configured vs. observed.

**Tech Stack:** Express 5 + Mongoose + TypeScript (backend), React 19 + Vite + Tailwind v4 (frontend), Vitest (tests).

## Global Constraints

- Backend: `npx tsc --noEmit` must pass before every commit (`strict: true`, `module: commonjs`, `target: ES2020`). Firebase Admin imports must be modular.
- Frontend: verify with `npm run build` (`tsc -b && vite build`), NOT `tsc --noEmit`.
- `orgId` always from `res.locals.orgId`, never `req.body`. Managers-only routes gate on `hasRole(res, 'plant_manager') || hasRole(res, 'ops_manager')`.
- Task tests run with `npx vitest run src/<file>.ts` from `backend/`.
- Run prod migration scripts with `MONGODB_DB=mflow npx ts-node src/<script>.ts` (plain sandbox, not `dangerouslyDisableSandbox`). Always scope by `orgId` when auditing; prod db `mflow` holds two orgs.
- The linear model is `expectedMinutes = round(setupMinutes + perUnitMinutes × volume)`, floored at 1. `unitBasis` is a code-level property of the task type (not per-org configurable); per-org config overrides only the two numbers.
- Unit bases: `'kg'` (source `job.qty`), `'units'` (source `job.targetUnits`), `'none'` (fixed, volume ignored → 0).

---

### Task 1: Linear duration model in `durations.ts` + config schema

**Files:**
- Modify: `backend/src/models/TaskDurationConfig.ts`
- Modify: `backend/src/services/durations.ts`
- Test: `backend/src/test-durations.ts` (exists — replace contents)

**Interfaces:**
- Produces:
  - `type UnitBasis = 'kg' | 'units' | 'none'`
  - `interface DurationModel { setupMinutes: number; perUnitMinutes: number }`
  - `TASK_UNIT_BASIS: Record<string, UnitBasis>`
  - `DEFAULT_DURATION_MODEL: Record<string, DurationModel>`
  - `unitBasisFor(taskType: string): UnitBasis`
  - `expectedMinutesFor(taskType: string, volume: number, overrides: Record<string, DurationModel>): number`
  - `loadDurationOverrides(orgId: string): Promise<Record<string, DurationModel>>`

- [ ] **Step 1: Replace the test file to drive the new model**

Overwrite `backend/src/test-durations.ts`:

```ts
import { test } from 'vitest'
import assert from 'assert'
import {
  DEFAULT_DURATION_MODEL, TASK_UNIT_BASIS, unitBasisFor, expectedMinutesFor,
} from './services/durations'

test('durations: unit basis map', () => {
  assert.equal(unitBasisFor('miller_milling'), 'kg')
  assert.equal(unitBasisFor('packer_fill_pouches'), 'units')
  assert.equal(unitBasisFor('qm_grain_inspection'), 'none')
  assert.equal(unitBasisFor('totally_unknown'), 'none') // default
})

test('durations: linear model — volume scales kg/units tasks', () => {
  // miller_milling default: setup 30 + 0.15/kg → 1000kg = 180, 100kg = 45
  assert.equal(expectedMinutesFor('miller_milling', 1000, {}), 180)
  assert.equal(expectedMinutesFor('miller_milling', 100, {}), 45)
})

test('durations: fixed (none) tasks ignore volume', () => {
  // qm_grain_inspection: setup 20 + 0/unit, basis none → always 20
  assert.equal(expectedMinutesFor('qm_grain_inspection', 0, {}), 20)
  assert.equal(expectedMinutesFor('qm_grain_inspection', 5000, {}), 20)
})

test('durations: per-org override replaces the model', () => {
  const ov = { miller_milling: { setupMinutes: 60, perUnitMinutes: 0.2 } }
  assert.equal(expectedMinutesFor('miller_milling', 1000, ov), 260) // 60 + 200
})

test('durations: unknown taskType falls back to setup 60, perUnit 0', () => {
  assert.equal(expectedMinutesFor('totally_unknown', 9999, {}), 60)
})

test('durations: result floored at 1', () => {
  const ov = { packer_seal_pouches: { setupMinutes: 0, perUnitMinutes: 0 } }
  assert.equal(expectedMinutesFor('packer_seal_pouches', 0, ov), 1)
})

test('durations: DEFAULT_DURATION_MODEL covers every basis key', () => {
  for (const tt of Object.keys(TASK_UNIT_BASIS)) {
    assert.ok(DEFAULT_DURATION_MODEL[tt], `missing default model for ${tt}`)
  }
})
```

- [ ] **Step 2: Run the test to confirm it fails**

Run: `cd backend && npx vitest run src/test-durations.ts`
Expected: FAIL — `expectedMinutesFor`/`unitBasisFor`/`TASK_UNIT_BASIS`/`DEFAULT_DURATION_MODEL` not exported (or signature mismatch).

- [ ] **Step 3: Rewrite `durations.ts`**

Overwrite `backend/src/services/durations.ts`:

```ts
import TaskDurationConfig from '../models/TaskDurationConfig'

// A task's duration is linear in the volume of work it processes:
//   expectedMinutes = setupMinutes + perUnitMinutes × volume
// Fixed tasks (inspection, approval, QC gates) use perUnitMinutes 0 → constant.
// Editable per-org via TaskDurationConfig (the two numbers only; basis is code-level).
export type UnitBasis = 'kg' | 'units' | 'none'
export interface DurationModel { setupMinutes: number; perUnitMinutes: number }

// Which job quantity a task's volume scales on. Volume tasks: kg (grain in) or
// units (pouches out). Everything else is fixed work → 'none'.
export const TASK_UNIT_BASIS: Record<string, UnitBasis> = {
  miller_milling: 'kg',
  siever_sieve_run: 'kg',
  packer_code_all_pouches: 'units',
  packer_apply_labels: 'units',
  packer_fill_pouches: 'units',
  packer_seal_pouches: 'units',
  packer_box_and_carton: 'units',
}

// Seeded baselines, calibrated so each volume task ≈ its old flat default at a
// reference of 1000 kg / 1000 units (~¼ setup, ¾ variable). Fixed tasks keep the
// old constant as setup with perUnit 0. Tune per-org in the Task Durations UI.
export const DEFAULT_DURATION_MODEL: Record<string, DurationModel> = {
  qm_grain_inspection:          { setupMinutes: 20, perUnitMinutes: 0 },
  miller_milling:               { setupMinutes: 30, perUnitMinutes: 0.15 },
  qm_trial_psd_check:           { setupMinutes: 15, perUnitMinutes: 0 },
  siever_sieve_setup:           { setupMinutes: 30, perUnitMinutes: 0 },
  siever_sieve_run:             { setupMinutes: 20, perUnitMinutes: 0.10 },
  siever_log_choker:            { setupMinutes: 10, perUnitMinutes: 0 },
  qm_flour_moisture_test:       { setupMinutes: 20, perUnitMinutes: 0 },
  siever_clean_sieve_post_run:  { setupMinutes: 15, perUnitMinutes: 0 },
  qm_release_batch_code:        { setupMinutes: 15, perUnitMinutes: 0 },
  packer_print_sample_pouches:  { setupMinutes: 20, perUnitMinutes: 0 },
  qm_review_batch_code_photo:   { setupMinutes: 10, perUnitMinutes: 0 },
  packer_code_all_pouches:      { setupMinutes: 10, perUnitMinutes: 0.05 },
  packer_apply_labels:          { setupMinutes: 10, perUnitMinutes: 0.02 },
  packer_fill_pouches:          { setupMinutes: 20, perUnitMinutes: 0.10 },
  packer_seal_pouches:          { setupMinutes: 10, perUnitMinutes: 0.05 },
  qm_metal_detection:           { setupMinutes: 20, perUnitMinutes: 0 },
  qm_qc_gate_2:                 { setupMinutes: 20, perUnitMinutes: 0 },
  packer_box_and_carton:        { setupMinutes: 15, perUnitMinutes: 0.03 },
  dispatcher_dispatch:          { setupMinutes: 30, perUnitMinutes: 0 },
  inventory_receive_goods:      { setupMinutes: 30, perUnitMinutes: 0 },
  qm_incoming_goods_check:      { setupMinutes: 20, perUnitMinutes: 0 },
}

const FALLBACK_MODEL: DurationModel = { setupMinutes: 60, perUnitMinutes: 0 }

export function unitBasisFor(taskType: string): UnitBasis {
  return TASK_UNIT_BASIS[taskType] ?? 'none'
}

// Override (per-org) wins over seeded default over fallback. Volume is ignored for
// 'none'-basis tasks. Result is floored at 1 minute.
export function expectedMinutesFor(
  taskType: string, volume: number, overrides: Record<string, DurationModel>,
): number {
  const model = overrides[taskType] ?? DEFAULT_DURATION_MODEL[taskType] ?? FALLBACK_MODEL
  const vol = unitBasisFor(taskType) === 'none' ? 0 : Math.max(0, Number(volume) || 0)
  return Math.max(1, Math.round(model.setupMinutes + model.perUnitMinutes * vol))
}

// Load an org's overrides as taskType → {setupMinutes, perUnitMinutes} (empty if none).
export async function loadDurationOverrides(orgId: string): Promise<Record<string, DurationModel>> {
  const docs = await TaskDurationConfig.find({ orgId })
    .select('taskType setupMinutes perUnitMinutes').lean()
  const map: Record<string, DurationModel> = {}
  for (const d of docs) {
    map[d.taskType as string] = {
      setupMinutes: Number(d.setupMinutes) || 0,
      perUnitMinutes: Number(d.perUnitMinutes) || 0,
    }
  }
  return map
}
```

- [ ] **Step 4: Update the config schema**

Overwrite `backend/src/models/TaskDurationConfig.ts`:

```ts
import mongoose from 'mongoose'

// Per-org override of the linear duration model for one task type.
// expectedMinutes = setupMinutes + perUnitMinutes × volume (see services/durations.ts).
const TaskDurationConfigSchema = new mongoose.Schema({
  orgId: { type: String, required: true, index: true },
  taskType: { type: String, required: true },
  setupMinutes: { type: Number, required: true, min: 0 },
  perUnitMinutes: { type: Number, required: true, min: 0, default: 0 },
}, { timestamps: true })

TaskDurationConfigSchema.index({ orgId: 1, taskType: 1 }, { unique: true })

export default mongoose.model('TaskDurationConfig', TaskDurationConfigSchema)
```

- [ ] **Step 5: Run the test to confirm it passes**

Run: `cd backend && npx vitest run src/test-durations.ts`
Expected: PASS (7 tests).

- [ ] **Step 6: Typecheck**

Run: `cd backend && npx tsc --noEmit`
Expected: errors ONLY in callers of the changed signatures — `services/taskEngine.ts` (calls `expectedMinutesFor(t.taskType, durationOverrides)` with 2 args) and `routes/watchtower.ts` (imports `DEFAULT_EXPECTED_MINUTES`). These are fixed in Tasks 2–3. If any OTHER file errors, note it — grep first: `grep -rn "expectedMinutesFor\|DEFAULT_EXPECTED_MINUTES\|loadDurationOverrides" src`.

- [ ] **Step 7: Commit**

```bash
git add backend/src/services/durations.ts backend/src/models/TaskDurationConfig.ts backend/src/test-durations.ts
git commit -m "feat(durations): linear setup+perUnit×volume model + unit-basis map"
```

---

### Task 2: Snapshot volume + scaled estimate onto the task at creation

**Files:**
- Modify: `backend/src/services/durations.ts` (add `taskVolume` helper)
- Modify: `backend/src/models/Task.ts` (add `volume`, `unitBasis`)
- Modify: `backend/src/services/taskEngine.ts:96` (creation map)
- Test: `backend/src/test-task-volume.ts` (create)

**Interfaces:**
- Consumes: `unitBasisFor`, `expectedMinutesFor` (Task 1).
- Produces:
  - `taskVolume(taskType: string, job: { qty?: number | null; targetUnits?: number | null }): number` — returns the volume for a task type: kg→`qty`, units→`targetUnits`, none→0.
  - Task documents now carry `volume: number` and `unitBasis: 'kg'|'units'|'none'`.

- [ ] **Step 1: Write the failing test**

Create `backend/src/test-task-volume.ts`:

```ts
import { test } from 'vitest'
import assert from 'assert'
import { taskVolume } from './services/durations'

test('taskVolume: kg basis pulls job.qty', () => {
  assert.equal(taskVolume('miller_milling', { qty: 1500, targetUnits: 900 }), 1500)
  assert.equal(taskVolume('siever_sieve_run', { qty: 1500, targetUnits: 900 }), 1500)
})

test('taskVolume: units basis pulls job.targetUnits', () => {
  assert.equal(taskVolume('packer_fill_pouches', { qty: 1500, targetUnits: 900 }), 900)
  assert.equal(taskVolume('packer_box_and_carton', { qty: 1500, targetUnits: 900 }), 900)
})

test('taskVolume: fixed tasks are 0', () => {
  assert.equal(taskVolume('qm_grain_inspection', { qty: 1500, targetUnits: 900 }), 0)
})

test('taskVolume: missing/null quantities coerce to 0', () => {
  assert.equal(taskVolume('miller_milling', { qty: null, targetUnits: null }), 0)
  assert.equal(taskVolume('packer_fill_pouches', {}), 0)
})
```

- [ ] **Step 2: Run the test to confirm it fails**

Run: `cd backend && npx vitest run src/test-task-volume.ts`
Expected: FAIL — `taskVolume` not exported.

- [ ] **Step 3: Add `taskVolume` to `durations.ts`**

Append to `backend/src/services/durations.ts`:

```ts
// The volume of work a task processes, by its unit basis. kg → job.qty (grain in),
// units → job.targetUnits (pouches out), none → 0. All are known at task creation.
export function taskVolume(
  taskType: string, job: { qty?: number | null; targetUnits?: number | null },
): number {
  const basis = unitBasisFor(taskType)
  if (basis === 'kg') return Number(job.qty) || 0
  if (basis === 'units') return Number(job.targetUnits) || 0
  return 0
}
```

- [ ] **Step 4: Run the test to confirm it passes**

Run: `cd backend && npx vitest run src/test-task-volume.ts`
Expected: PASS (4 tests).

- [ ] **Step 5: Add the fields to the Task schema**

In `backend/src/models/Task.ts`, immediately after the `expectedMinutes` field (line 31, the `expectedMinutes: { type: Number },` line), add:

```ts
  // Work volume snapshotted at creation, and its basis. Drives the volume-scaled
  // expectedMinutes above, and — paired with durationMinutes on completion — the
  // observed-rate report (services/rateReport.ts). 0 for fixed ('none') tasks.
  volume: { type: Number, default: 0 },
  unitBasis: { type: String, enum: ['kg', 'units', 'none'], default: 'none' },
```

- [ ] **Step 6: Wire volume into the creation map**

In `backend/src/services/taskEngine.ts`:

First update the import at line 9:

```ts
import { expectedMinutesFor, loadDurationOverrides, taskVolume, unitBasisFor } from './durations'
```

Then replace the single `expectedMinutes` line inside the `template.map(...)` (line 96) with three lines that compute volume once and reuse it:

```ts
      ...(() => {
        const vol = taskVolume(t.taskType, { qty: job?.get('qty'), targetUnits: job?.get('targetUnits') })
        return { volume: vol, unitBasis: unitBasisFor(t.taskType), expectedMinutes: expectedMinutesFor(t.taskType, vol, durationOverrides) }
      })(),
```

- [ ] **Step 7: Typecheck**

Run: `cd backend && npx tsc --noEmit`
Expected: PASS in `taskEngine.ts`. Remaining error only in `routes/watchtower.ts` (`DEFAULT_EXPECTED_MINUTES` import) — fixed in Task 3.

- [ ] **Step 8: Commit**

```bash
git add backend/src/services/durations.ts backend/src/models/Task.ts backend/src/services/taskEngine.ts backend/src/test-task-volume.ts
git commit -m "feat(durations): snapshot volume+unitBasis on tasks, scale estimate by volume"
```

---

### Task 3: Config route + UI for setup / per-unit

**Files:**
- Modify: `backend/src/routes/watchtower.ts:44-65` (GET + PUT `/config/durations`)
- Modify: `frontend/src/watchtower/DurationConfigPage.tsx`
- Test: `backend/src/test-durations-config-route.ts` (create)

**Interfaces:**
- Consumes: `DEFAULT_DURATION_MODEL`, `TASK_UNIT_BASIS` (Task 1); `TaskDurationConfig` schema fields `setupMinutes`, `perUnitMinutes` (Task 1).
- Produces:
  - `GET /api/watchtower/config/durations` → `{ defaults: Record<string, {setupMinutes, perUnitMinutes}>, basis: Record<string, 'kg'|'units'|'none'>, overrides: Record<string, {setupMinutes, perUnitMinutes}> }`
  - `PUT /api/watchtower/config/durations` body `{ taskType, setupMinutes, perUnitMinutes }` → `{ ok: true }`

- [ ] **Step 1: Write the failing route test**

Create `backend/src/test-durations-config-route.ts`:

```ts
import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import TaskDurationConfig from './models/TaskDurationConfig'
import { as, expectDenied } from './test/http'

test('GET /watchtower/config/durations returns defaults + basis + overrides', async () => {
  await connectDB()
  const orgId = 'dur-cfg-get'
  const res = await as({ roles: ['plant_manager'], orgId, uid: 'm' }).get('/api/watchtower/config/durations')
  assert.equal(res.status, 200)
  assert.deepEqual(res.body.defaults.miller_milling, { setupMinutes: 30, perUnitMinutes: 0.15 })
  assert.equal(res.body.basis.miller_milling, 'kg')
  assert.equal(res.body.basis.qm_grain_inspection, 'none')
})

test('PUT /watchtower/config/durations upserts setup+perUnit', async () => {
  await connectDB()
  const orgId = 'dur-cfg-put'
  const res = await as({ roles: ['ops_manager'], orgId, uid: 'm' })
    .put('/api/watchtower/config/durations')
    .send({ taskType: 'miller_milling', setupMinutes: 45, perUnitMinutes: 0.2 })
  assert.equal(res.status, 200)
  const doc = await TaskDurationConfig.findOne({ orgId, taskType: 'miller_milling' }).lean()
  assert.equal(doc!.setupMinutes, 45)
  assert.equal(doc!.perUnitMinutes, 0.2)
})

test('PUT rejects negative numbers', async () => {
  await connectDB()
  const res = await as({ roles: ['plant_manager'], orgId: 'dur-cfg-bad', uid: 'm' })
    .put('/api/watchtower/config/durations')
    .send({ taskType: 'miller_milling', setupMinutes: -1, perUnitMinutes: 0 })
  assert.equal(res.status, 400)
})

test('durations config routes deny non-managers', async () => {
  await connectDB()
  await expectDenied(as({ roles: ['packer'], orgId: 'dur-cfg-deny', uid: 'p' }).get('/api/watchtower/config/durations'))
})
```

> Note: `as`/`expectDenied` come from `./test/http` (same harness `test-task-availability.ts` uses). If `expectDenied` asserts a 403, the manager-gate already returns 403.

- [ ] **Step 2: Run the test to confirm it fails**

Run: `cd backend && npx vitest run src/test-durations-config-route.ts`
Expected: FAIL — GET returns old `{defaults, overrides}` flat-number shape, no `basis`; PUT reads `expectedMinutes`.

- [ ] **Step 3: Update the route imports + handlers**

In `backend/src/routes/watchtower.ts`, change the durations import (line 8) from:

```ts
import { DEFAULT_EXPECTED_MINUTES } from '../services/durations'
```

to:

```ts
import { DEFAULT_DURATION_MODEL, TASK_UNIT_BASIS } from '../services/durations'
```

Replace the GET handler (lines 45-51) body:

```ts
router.get('/config/durations', requireAuth, async (_req, res) => {
  if (!hasRole(res, 'plant_manager') && !hasRole(res, 'ops_manager')) { res.status(403).json({ error: 'forbidden' }); return }
  const docs = await TaskDurationConfig.find({ orgId: res.locals.orgId }).select('taskType setupMinutes perUnitMinutes').lean()
  const overrides: Record<string, { setupMinutes: number; perUnitMinutes: number }> = {}
  for (const d of docs) overrides[d.taskType as string] = { setupMinutes: d.setupMinutes as number, perUnitMinutes: d.perUnitMinutes as number }
  const basis: Record<string, string> = {}
  for (const tt of Object.keys(DEFAULT_DURATION_MODEL)) basis[tt] = TASK_UNIT_BASIS[tt] ?? 'none'
  res.json({ defaults: DEFAULT_DURATION_MODEL, basis, overrides })
})
```

Replace the PUT handler (lines 54-65) body:

```ts
router.put('/config/durations', requireAuth, async (req, res) => {
  if (!hasRole(res, 'plant_manager') && !hasRole(res, 'ops_manager')) { res.status(403).json({ error: 'forbidden' }); return }
  const taskType = String(req.body.taskType ?? '')
  const setupMinutes = Number(req.body.setupMinutes)
  const perUnitMinutes = Number(req.body.perUnitMinutes)
  if (!taskType || !Number.isFinite(setupMinutes) || setupMinutes < 0 || !Number.isFinite(perUnitMinutes) || perUnitMinutes < 0) {
    res.status(400).json({ error: 'bad_input' }); return
  }
  await TaskDurationConfig.findOneAndUpdate(
    { orgId: res.locals.orgId, taskType },
    { $set: { setupMinutes, perUnitMinutes } },
    { upsert: true },
  )
  res.json({ ok: true })
})
```

- [ ] **Step 4: Run the test to confirm it passes**

Run: `cd backend && npx vitest run src/test-durations-config-route.ts`
Expected: PASS (4 tests).

- [ ] **Step 5: Typecheck backend**

Run: `cd backend && npx tsc --noEmit`
Expected: PASS (no remaining errors).

- [ ] **Step 6: Rewrite the config page**

Overwrite `frontend/src/watchtower/DurationConfigPage.tsx`:

```tsx
import { useEffect, useState } from 'react'
import { apiGet, apiPut } from '../api/client'

interface Model { setupMinutes: number; perUnitMinutes: number }
interface Cfg {
  defaults: Record<string, Model>
  basis: Record<string, 'kg' | 'units' | 'none'>
  overrides: Record<string, Model>
}

const BASIS_LABEL: Record<string, string> = { kg: 'per kg', units: 'per unit', none: 'fixed' }

export default function DurationConfigPage() {
  const [cfg, setCfg] = useState<Cfg | null>(null)
  const [saving, setSaving] = useState<string | null>(null)
  useEffect(() => { apiGet<Cfg>('/watchtower/config/durations').then(setCfg) }, [])
  if (!cfg) return <div className="p-6 text-gray-500">Loading…</div>
  const types = Object.keys(cfg.defaults)

  // effective model = override if set, else default
  const eff = (tt: string): Model => cfg.overrides[tt] ?? cfg.defaults[tt]

  const save = async (tt: string, patch: Partial<Model>) => {
    const next = { ...eff(tt), ...patch }
    setSaving(tt)
    await apiPut('/watchtower/config/durations', { taskType: tt, setupMinutes: next.setupMinutes, perUnitMinutes: next.perUnitMinutes })
    setCfg(c => c && ({ ...c, overrides: { ...c.overrides, [tt]: next } }))
    setSaving(null)
  }

  return (
    <div className="p-4 md:p-6">
      <h1 className="text-xl font-semibold mb-1">Expected Task Durations</h1>
      <p className="text-sm text-gray-500 mb-4">
        Estimate = <span className="font-mono">setup + per-unit × volume</span>. Volume tasks scale with kg milled or pouches packed;
        fixed tasks (inspection, approval) ignore volume. Drives watch-tower buffer, overrun and staleness. Blank = seeded default.
      </p>
      <table className="text-sm w-full max-w-2xl">
        <thead><tr className="text-left text-gray-500">
          <th className="py-1">Task</th><th>Basis</th><th>Setup (m)</th><th>Per-unit (m)</th><th>Default</th>
        </tr></thead>
        <tbody>
          {types.map(tt => {
            const b = cfg.basis[tt] ?? 'none'
            const e = eff(tt)
            const d = cfg.defaults[tt]
            return (
              <tr key={tt} className="border-t align-top">
                <td className="py-1 pr-2 font-mono text-xs">{tt}</td>
                <td className="text-gray-500">{BASIS_LABEL[b]}</td>
                <td>
                  <input type="number" min={0} step={1} defaultValue={e.setupMinutes}
                    onBlur={ev => save(tt, { setupMinutes: Number(ev.target.value) })}
                    className="w-20 border rounded px-2 py-0.5" />
                </td>
                <td>
                  <input type="number" min={0} step={0.01} defaultValue={e.perUnitMinutes}
                    disabled={b === 'none'}
                    onBlur={ev => save(tt, { perUnitMinutes: Number(ev.target.value) })}
                    className="w-20 border rounded px-2 py-0.5 disabled:bg-gray-100 disabled:text-gray-400" />
                </td>
                <td className="text-gray-400 text-xs whitespace-nowrap">{d.setupMinutes} + {d.perUnitMinutes}/u</td>
                {saving === tt && <td className="text-gray-400 pl-2">saving…</td>}
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}
```

- [ ] **Step 7: Build the frontend**

Run: `cd frontend && npm run build`
Expected: PASS (`tsc -b && vite build` clean).

- [ ] **Step 8: Commit**

```bash
git add backend/src/routes/watchtower.ts frontend/src/watchtower/DurationConfigPage.tsx backend/src/test-durations-config-route.ts
git commit -m "feat(durations): setup+perUnit config route and UI"
```

---

### Task 4: Observed-rate aggregation service

**Files:**
- Create: `backend/src/services/rateReport.ts`
- Test: `backend/src/test-rate-report.ts` (create)

**Interfaces:**
- Consumes: `startOfIstDay` (exported from `services/fgValueReport.ts`); `DEFAULT_DURATION_MODEL`, `DurationModel`, `unitBasisFor` (Task 1); `loadDurationOverrides` (Task 1); `Task` model.
- Produces:
  - `interface RateTaskInput { taskType: string; unitBasis: 'kg'|'units'|'none'; volume: number; durationMinutes: number; completedAt: Date }`
  - `interface RateRow { taskType: string; basis: string; n: number; totalDurationMinutes: number; totalVolume: number; observedPerUnit: number | null; medianDurationMinutes: number; configuredSetupMinutes: number; configuredPerUnitMinutes: number }`
  - `interface RateWindow { key: string; label: string; from: Date; to: Date; rows: RateRow[] }`
  - `interface RateReport { asOf: Date; windows: RateWindow[] }`
  - `aggregateRates(tasks: RateTaskInput[], configured: Record<string, DurationModel>, now: Date, custom?: { from: Date; to: Date } | null): RateReport` — pure.
  - `computeRateReport(orgId: string, opts?: { now?: Date; custom?: { from: Date; to: Date } | null }): Promise<RateReport>` — loads tasks + overrides.

- [ ] **Step 1: Write the failing test**

Create `backend/src/test-rate-report.ts`:

```ts
import { test } from 'vitest'
import assert from 'assert'
import { aggregateRates, RateTaskInput } from './services/rateReport'
import { DEFAULT_DURATION_MODEL } from './services/durations'

// Fixed reference "now": 2026-07-01 12:00 IST (06:30 UTC).
const NOW = new Date('2026-07-01T06:30:00.000Z')
const at = (isoUtc: string) => new Date(isoUtc)

function millTask(volume: number, durationMinutes: number, completedAt: Date): RateTaskInput {
  return { taskType: 'miller_milling', unitBasis: 'kg', volume, durationMinutes, completedAt }
}

test('aggregateRates: weighted observed per-unit over total volume', () => {
  const tasks = [
    millTask(1000, 180, at('2026-07-01T04:00:00Z')), // today
    millTask(500, 60, at('2026-07-01T05:00:00Z')),   // today
  ]
  const rep = aggregateRates(tasks, DEFAULT_DURATION_MODEL, NOW)
  const today = rep.windows.find(w => w.key === 'today')!
  const row = today.rows.find(r => r.taskType === 'miller_milling')!
  assert.equal(row.n, 2)
  assert.equal(row.totalVolume, 1500)
  assert.equal(row.totalDurationMinutes, 240)
  assert.equal(row.observedPerUnit, 240 / 1500) // 0.16 weighted, NOT mean of (0.18, 0.12)
  assert.equal(row.configuredPerUnitMinutes, 0.15)
})

test('aggregateRates: a task appears in every window that contains it', () => {
  // completed 3 days ago → in last7/last30/last90 but not today/yesterday
  const tasks = [millTask(1000, 200, at('2026-06-28T04:00:00Z'))]
  const rep = aggregateRates(tasks, DEFAULT_DURATION_MODEL, NOW)
  const has = (k: string) => rep.windows.find(w => w.key === k)!.rows.some(r => r.taskType === 'miller_milling')
  assert.equal(has('today'), false)
  assert.equal(has('yesterday'), false)
  assert.equal(has('last7'), true)
  assert.equal(has('last30'), true)
  assert.equal(has('last90'), true)
})

test('aggregateRates: fixed (none) tasks get null observedPerUnit + median duration', () => {
  const tasks: RateTaskInput[] = [
    { taskType: 'qm_grain_inspection', unitBasis: 'none', volume: 0, durationMinutes: 10, completedAt: at('2026-07-01T04:00:00Z') },
    { taskType: 'qm_grain_inspection', unitBasis: 'none', volume: 0, durationMinutes: 30, completedAt: at('2026-07-01T05:00:00Z') },
    { taskType: 'qm_grain_inspection', unitBasis: 'none', volume: 0, durationMinutes: 20, completedAt: at('2026-07-01T05:30:00Z') },
  ]
  const rep = aggregateRates(tasks, DEFAULT_DURATION_MODEL, NOW)
  const row = rep.windows.find(w => w.key === 'today')!.rows.find(r => r.taskType === 'qm_grain_inspection')!
  assert.equal(row.observedPerUnit, null)
  assert.equal(row.medianDurationMinutes, 20) // median of 10,20,30
})

test('aggregateRates: custom window included and inclusive of both end days', () => {
  const tasks = [millTask(1000, 180, at('2026-06-20T04:00:00Z'))]
  const rep = aggregateRates(tasks, DEFAULT_DURATION_MODEL, NOW, { from: at('2026-06-20T00:00:00Z'), to: at('2026-06-20T00:00:00Z') })
  const custom = rep.windows.find(w => w.key === 'custom')!
  assert.ok(custom.rows.some(r => r.taskType === 'miller_milling'))
})

test('aggregateRates: rows sorted by n desc within a window', () => {
  const tasks: RateTaskInput[] = [
    millTask(1000, 180, at('2026-07-01T04:00:00Z')),
    { taskType: 'qm_grain_inspection', unitBasis: 'none', volume: 0, durationMinutes: 10, completedAt: at('2026-07-01T04:00:00Z') },
    { taskType: 'qm_grain_inspection', unitBasis: 'none', volume: 0, durationMinutes: 12, completedAt: at('2026-07-01T04:10:00Z') },
  ]
  const rep = aggregateRates(tasks, DEFAULT_DURATION_MODEL, NOW)
  const rows = rep.windows.find(w => w.key === 'today')!.rows
  assert.equal(rows[0].taskType, 'qm_grain_inspection') // n=2 first
})
```

- [ ] **Step 2: Run the test to confirm it fails**

Run: `cd backend && npx vitest run src/test-rate-report.ts`
Expected: FAIL — module `./services/rateReport` not found.

- [ ] **Step 3: Implement `rateReport.ts`**

Create `backend/src/services/rateReport.ts`:

```ts
// Observed task-rate report. For each completed task we know durationMinutes (actual)
// and the volume it processed (snapshotted at creation). Over IST date-range windows,
// aggregate per task type: weighted observed per-unit rate (Σ duration / Σ volume) plus
// median duration, alongside the configured model. Read-only.
import Task from '../models/Task'
import { startOfIstDay } from './fgValueReport'
import { DEFAULT_DURATION_MODEL, DurationModel, loadDurationOverrides, unitBasisFor } from './durations'

const DAY_MS = 24 * 60 * 60 * 1000

export interface RateTaskInput {
  taskType: string
  unitBasis: 'kg' | 'units' | 'none'
  volume: number
  durationMinutes: number
  completedAt: Date
}
export interface RateRow {
  taskType: string
  basis: string
  n: number
  totalDurationMinutes: number
  totalVolume: number
  observedPerUnit: number | null
  medianDurationMinutes: number
  configuredSetupMinutes: number
  configuredPerUnitMinutes: number
}
export interface RateWindow { key: string; label: string; from: Date; to: Date; rows: RateRow[] }
export interface RateReport { asOf: Date; windows: RateWindow[] }

function median(nums: number[]): number {
  if (nums.length === 0) return 0
  const s = [...nums].sort((a, b) => a - b)
  const mid = Math.floor(s.length / 2)
  return s.length % 2 ? s[mid] : Math.round((s[mid - 1] + s[mid]) / 2)
}

export function aggregateRates(
  tasks: RateTaskInput[],
  configured: Record<string, DurationModel>,
  now: Date,
  custom?: { from: Date; to: Date } | null,
): RateReport {
  const startToday = startOfIstDay(now)
  const startTomorrow = new Date(startToday.getTime() + DAY_MS)
  const trailing = (n: number) => new Date(startToday.getTime() - (n - 1) * DAY_MS)
  const defs: { key: string; label: string; from: Date; to: Date }[] = [
    { key: 'today', label: 'Today', from: startToday, to: startTomorrow },
    { key: 'yesterday', label: 'Yesterday', from: new Date(startToday.getTime() - DAY_MS), to: startToday },
    { key: 'last7', label: 'Last 7 days', from: trailing(7), to: startTomorrow },
    { key: 'last30', label: 'Last 30 days', from: trailing(30), to: startTomorrow },
    { key: 'last90', label: 'Last 90 days', from: trailing(90), to: startTomorrow },
  ]
  if (custom) {
    defs.push({
      key: 'custom', label: 'Custom range',
      from: startOfIstDay(custom.from),
      to: new Date(startOfIstDay(custom.to).getTime() + DAY_MS), // inclusive of the end day
    })
  }

  // Per window: taskType → accumulator
  interface Acc { basis: string; n: number; totalDur: number; totalVol: number; durs: number[] }
  const buckets = defs.map(() => new Map<string, Acc>())

  for (const t of tasks) {
    const ts = t.completedAt.getTime()
    for (let i = 0; i < defs.length; i++) {
      const w = defs[i]
      if (ts < w.from.getTime() || ts >= w.to.getTime()) continue
      let acc = buckets[i].get(t.taskType)
      if (!acc) { acc = { basis: t.unitBasis, n: 0, totalDur: 0, totalVol: 0, durs: [] }; buckets[i].set(t.taskType, acc) }
      acc.n += 1
      acc.totalDur += t.durationMinutes
      acc.totalVol += t.volume
      acc.durs.push(t.durationMinutes)
    }
  }

  const windows: RateWindow[] = defs.map((w, i) => {
    const rows: RateRow[] = [...buckets[i].entries()].map(([taskType, a]) => {
      const cfg = configured[taskType] ?? DEFAULT_DURATION_MODEL[taskType] ?? { setupMinutes: 0, perUnitMinutes: 0 }
      const scalable = a.basis !== 'none' && a.totalVol > 0
      return {
        taskType,
        basis: a.basis,
        n: a.n,
        totalDurationMinutes: a.totalDur,
        totalVolume: a.totalVol,
        observedPerUnit: scalable ? a.totalDur / a.totalVol : null,
        medianDurationMinutes: median(a.durs),
        configuredSetupMinutes: cfg.setupMinutes,
        configuredPerUnitMinutes: cfg.perUnitMinutes,
      }
    }).sort((x, y) => y.n - x.n || x.taskType.localeCompare(y.taskType))
    return { ...w, rows }
  })

  return { asOf: now, windows }
}

export async function computeRateReport(
  orgId: string, opts: { now?: Date; custom?: { from: Date; to: Date } | null } = {},
): Promise<RateReport> {
  const now = opts.now ?? new Date()
  const earliest = new Date(startOfIstDay(now).getTime() - 89 * DAY_MS)
  const floor = opts.custom ? new Date(Math.min(earliest.getTime(), startOfIstDay(opts.custom.from).getTime())) : earliest

  const docs = await Task.find({
    orgId, status: 'done',
    completedAt: { $gte: floor },
    durationMinutes: { $ne: null },
  }).select('taskType unitBasis volume durationMinutes completedAt').lean()

  const tasks: RateTaskInput[] = docs.map(d => ({
    taskType: d.taskType as string,
    // Legacy tasks created before this feature have no unitBasis — derive from taskType.
    unitBasis: (d.unitBasis as RateTaskInput['unitBasis']) ?? unitBasisFor(d.taskType as string),
    volume: Number(d.volume) || 0,
    durationMinutes: Number(d.durationMinutes) || 0,
    completedAt: d.completedAt as Date,
  }))

  const overrides = await loadDurationOverrides(orgId)
  const configured: Record<string, DurationModel> = { ...DEFAULT_DURATION_MODEL, ...overrides }
  return aggregateRates(tasks, configured, now, opts.custom ?? null)
}
```

- [ ] **Step 4: Run the test to confirm it passes**

Run: `cd backend && npx vitest run src/test-rate-report.ts`
Expected: PASS (5 tests).

- [ ] **Step 5: Typecheck**

Run: `cd backend && npx tsc --noEmit`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add backend/src/services/rateReport.ts backend/src/test-rate-report.ts
git commit -m "feat(rates): observed-rate aggregation over IST date windows"
```

---

### Task 5: Rate report route + page + nav

**Files:**
- Modify: `backend/src/routes/watchtower.ts` (add `GET /rates` before `/:jobId`)
- Modify: `frontend/src/watchtower/api.ts` (add types + fetcher)
- Create: `frontend/src/watchtower/RateReportPage.tsx`
- Modify: `frontend/src/App.tsx` (import + route)
- Modify: `frontend/src/nav/navItems.ts` (nav entry)
- Test: `backend/src/test-rate-report-route.ts` (create)

**Interfaces:**
- Consumes: `computeRateReport` (Task 4).
- Produces: `GET /api/watchtower/rates?from=&to=` → `RateReport` JSON (`{ asOf, windows: [{ key, label, from, to, rows }] }`). Managers only.

- [ ] **Step 1: Write the failing route test**

Create `backend/src/test-rate-report-route.ts`:

```ts
import { test } from 'vitest'
import assert from 'assert'
import { connectDB } from './db'
import Task from './models/Task'
import { as, expectDenied, makeJob } from './test/http'

test('GET /watchtower/rates returns windows with observed rows', async () => {
  await connectDB()
  const orgId = 'rate-route'
  const job = await makeJob(orgId, { qty: 1000, targetUnits: 1000 })
  await Task.create({
    orgId, jobId: job._id, taskType: 'miller_milling', roleRequired: 'miller', sequence: 1,
    status: 'done', unitBasis: 'kg', volume: 1000, durationMinutes: 180, completedAt: new Date(),
  })
  const res = await as({ roles: ['plant_manager'], orgId, uid: 'm' }).get('/api/watchtower/rates')
  assert.equal(res.status, 200)
  const today = res.body.windows.find((w: any) => w.key === 'today')
  assert.ok(today, 'today window present')
  const row = today.rows.find((r: any) => r.taskType === 'miller_milling')
  assert.ok(row, 'milling row present')
  assert.equal(row.totalVolume, 1000)
  assert.equal(row.observedPerUnit, 0.18)
})

test('GET /watchtower/rates denies non-managers', async () => {
  await connectDB()
  await expectDenied(as({ roles: ['packer'], orgId: 'rate-deny', uid: 'p' }).get('/api/watchtower/rates'))
})
```

> If `makeJob` doesn't accept `qty`, pass whatever fields it supports — the task row is created directly here, so the job only needs to exist. Adjust to the harness's `makeJob` signature (see `test-task-availability.ts`).

- [ ] **Step 2: Run the test to confirm it fails**

Run: `cd backend && npx vitest run src/test-rate-report-route.ts`
Expected: FAIL — 404 (route absent) or handler undefined.

- [ ] **Step 3: Add the route**

In `backend/src/routes/watchtower.ts`, add this import near the top (after the `DEFAULT_DURATION_MODEL` import):

```ts
import { computeRateReport } from '../services/rateReport'
```

Then insert this handler **after** the PUT `/config/durations` handler and **before** the `/:jobId` handler (so the literal path isn't shadowed):

```ts
// Observed task-rate report over date windows. Optional ?from=&to= (YYYY-MM-DD). Managers only.
router.get('/rates', requireAuth, async (req, res) => {
  if (!hasRole(res, 'plant_manager') && !hasRole(res, 'ops_manager')) { res.status(403).json({ error: 'forbidden' }); return }
  const parseDay = (v: unknown): Date | null => {
    if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return null
    const d = new Date(v + 'T00:00:00.000Z')
    return isNaN(d.getTime()) ? null : d
  }
  const from = parseDay(req.query.from)
  const to = parseDay(req.query.to)
  const custom = from && to && from.getTime() <= to.getTime() ? { from, to } : null
  try {
    res.json(await computeRateReport(res.locals.orgId, { custom }))
  } catch (err) {
    console.error('[watchtower rates]', err)
    res.status(400).json({ error: 'rate_report_failed' })
  }
})
```

- [ ] **Step 4: Run the test to confirm it passes**

Run: `cd backend && npx vitest run src/test-rate-report-route.ts`
Expected: PASS (2 tests).

- [ ] **Step 5: Add frontend API types + fetcher**

Append to `frontend/src/watchtower/api.ts`:

```ts
export interface RateRow {
  taskType: string; basis: string; n: number
  totalDurationMinutes: number; totalVolume: number
  observedPerUnit: number | null; medianDurationMinutes: number
  configuredSetupMinutes: number; configuredPerUnitMinutes: number
}
export interface RateWindow { key: string; label: string; from: string; to: string; rows: RateRow[] }
export interface RateReport { asOf: string; windows: RateWindow[] }

export function fetchRateReport(from?: string, to?: string): Promise<RateReport> {
  const qs = from && to ? `?from=${from}&to=${to}` : ''
  return apiGet<RateReport>(`/watchtower/rates${qs}`)
}
```

- [ ] **Step 6: Create the page**

Create `frontend/src/watchtower/RateReportPage.tsx`:

```tsx
import { useEffect, useState } from 'react'
import { fetchRateReport, RateReport, RateRow } from './api'

const fmtRate = (v: number | null) => (v == null ? '—' : v.toFixed(3))

export default function RateReportPage() {
  const [report, setReport] = useState<RateReport | null>(null)
  const [win, setWin] = useState('today')
  const [from, setFrom] = useState('')
  const [to, setTo] = useState('')

  const load = (f?: string, t?: string) => fetchRateReport(f, t).then(setReport)
  useEffect(() => { load() }, [])
  const applyCustom = () => { if (from && to) { load(from, to); setWin('custom') } }

  if (!report) return <div className="p-6 text-gray-500">Loading…</div>
  const sel = report.windows.find(w => w.key === win) ?? report.windows[0]

  return (
    <div className="p-4 md:p-6">
      <h1 className="text-xl font-semibold mb-1">Observed Task Rates</h1>
      <p className="text-sm text-gray-500 mb-4">
        Actual time per unit of work from completed tasks, vs. your configured estimate. Volume tasks show
        per-unit rate (min/kg or min/pouch); fixed tasks show median duration. Windows are IST calendar days.
      </p>

      <div className="flex flex-wrap gap-2 items-center mb-4">
        {report.windows.map(w => (
          <button key={w.key} onClick={() => setWin(w.key)}
            className={`px-3 py-1 rounded text-sm border ${win === w.key ? 'bg-gray-900 text-white border-gray-900' : 'bg-white text-gray-700'}`}>
            {w.label}
          </button>
        ))}
        <span className="mx-2 text-gray-300">|</span>
        <input type="date" value={from} onChange={e => setFrom(e.target.value)} className="border rounded px-2 py-1 text-sm" />
        <span className="text-gray-400">→</span>
        <input type="date" value={to} onChange={e => setTo(e.target.value)} className="border rounded px-2 py-1 text-sm" />
        <button onClick={applyCustom} className="px-3 py-1 rounded text-sm border bg-white">Apply</button>
      </div>

      {sel.rows.length === 0 ? (
        <p className="text-sm text-gray-400">No completed tasks in {sel.label.toLowerCase()}.</p>
      ) : (
        <table className="text-sm w-full max-w-3xl">
          <thead><tr className="text-left text-gray-500 border-b">
            <th className="py-1">Task</th><th>Basis</th><th className="text-right">n</th>
            <th className="text-right">Configured /u</th><th className="text-right">Observed /u</th>
            <th className="text-right">Median dur (m)</th><th className="text-right">Total vol</th>
          </tr></thead>
          <tbody>
            {sel.rows.map((r: RateRow) => {
              const drift = r.observedPerUnit != null && r.configuredPerUnitMinutes > 0
                ? r.observedPerUnit / r.configuredPerUnitMinutes : null
              const hot = drift != null && drift > 1.25
              return (
                <tr key={r.taskType} className="border-b">
                  <td className="py-1 pr-2 font-mono text-xs">{r.taskType}</td>
                  <td className="text-gray-500">{r.basis === 'none' ? 'fixed' : r.basis}</td>
                  <td className="text-right">{r.n}</td>
                  <td className="text-right text-gray-500">{r.basis === 'none' ? '—' : fmtRate(r.configuredPerUnitMinutes)}</td>
                  <td className={`text-right ${hot ? 'text-red-600 font-medium' : ''}`}>{fmtRate(r.observedPerUnit)}</td>
                  <td className="text-right">{r.medianDurationMinutes}</td>
                  <td className="text-right text-gray-500">{r.basis === 'none' ? '—' : r.totalVolume}</td>
                </tr>
              )
            })}
          </tbody>
        </table>
      )}
    </div>
  )
}
```

- [ ] **Step 7: Register the route in `App.tsx`**

Add the import alongside the other watchtower imports (near line 40):

```tsx
import RateReportPage from './watchtower/RateReportPage'
```

Add the route immediately after the `/watchtower/durations` route (line 106):

```tsx
            <Route path="/watchtower/rates" element={<RateReportPage />} />
```

- [ ] **Step 8: Add the nav entry**

In `frontend/src/nav/navItems.ts`, immediately after the `Task Durations` item (line 75), add:

```ts
  { label: 'Task Rates', path: '/watchtower/rates', icon: Gauge, section: 'Admin', roles: ['plant_manager', 'ops_manager'] },
```

- [ ] **Step 9: Build the frontend**

Run: `cd frontend && npm run build`
Expected: PASS.

- [ ] **Step 10: Commit**

```bash
git add backend/src/routes/watchtower.ts backend/src/test-rate-report-route.ts frontend/src/watchtower/api.ts frontend/src/watchtower/RateReportPage.tsx frontend/src/App.tsx frontend/src/nav/navItems.ts
git commit -m "feat(rates): task-rate report route, page and nav"
```

---

### Task 6: Migrate existing per-org duration overrides

Existing `TaskDurationConfig` docs carry the old flat `expectedMinutes`. Map each to `{ setupMinutes: <old value>, perUnitMinutes: 0 }` so behavior is unchanged until someone sets a rate, and drop the dead field. Idempotent.

**Files:**
- Create: `backend/src/migrate-duration-config-linear.ts`

- [ ] **Step 1: Write the migration script**

Create `backend/src/migrate-duration-config-linear.ts`:

```ts
// One-off: migrate TaskDurationConfig from flat { expectedMinutes } to the linear model
// { setupMinutes, perUnitMinutes }. Old flat override → setupMinutes, perUnitMinutes 0
// (identical behavior at any volume until a rate is set). Idempotent; --apply to write.
import { connectDB } from './db'
import mongoose from 'mongoose'

async function main() {
  const apply = process.argv.includes('--apply')
  await connectDB()
  const coll = mongoose.connection.collection('taskdurationconfigs')
  const docs = await coll.find({ expectedMinutes: { $exists: true } }).toArray()
  console.log(`Found ${docs.length} config docs with legacy expectedMinutes`)
  for (const d of docs) {
    const setupMinutes = Number(d.expectedMinutes) || 0
    console.log(`  ${d.orgId} / ${d.taskType}: expectedMinutes ${d.expectedMinutes} → setupMinutes ${setupMinutes}, perUnitMinutes 0`)
    if (apply) {
      await coll.updateOne(
        { _id: d._id },
        { $set: { setupMinutes, perUnitMinutes: Number(d.perUnitMinutes) || 0 }, $unset: { expectedMinutes: '' } },
      )
    }
  }
  console.log(apply ? 'Applied.' : 'Dry run — re-run with --apply to write.')
  await mongoose.disconnect()
}

main().catch(e => { console.error(e); process.exit(1) })
```

- [ ] **Step 2: Dry-run against prod (read-only)**

Run: `cd backend && MONGODB_DB=mflow npx ts-node src/migrate-duration-config-linear.ts`
Expected: lists each legacy doc across both orgs (`millstory-bangalore`, `millstory-demo`) with its mapping, ends "Dry run". If it lists 0 docs, no org has overrides yet — that's fine, the migration is a no-op.

- [ ] **Step 3: Apply to prod**

Run: `cd backend && MONGODB_DB=mflow npx ts-node src/migrate-duration-config-linear.ts --apply`
Expected: same list, ends "Applied."

- [ ] **Step 4: Verify**

Run: `cd backend && MONGODB_DB=mflow npx ts-node src/migrate-duration-config-linear.ts`
Expected: "Found 0 config docs with legacy expectedMinutes" (all migrated).

- [ ] **Step 5: Commit**

```bash
git add backend/src/migrate-duration-config-linear.ts
git commit -m "chore(durations): migrate config overrides to linear model"
```

---

## Final Verification

- [ ] **Full backend test suite** — `cd backend && npm test` → all pass (existing 280+ plus the 4 new suites).
- [ ] **Backend typecheck** — `cd backend && npx tsc --noEmit` → clean.
- [ ] **Frontend build** — `cd frontend && npm run build` → clean.
- [ ] **Manual smoke (hand to Tahsin — no headless browser here):**
  - `/watchtower/durations`: per-unit input is enabled for milling/packing, disabled for inspection/approval; edits save.
  - Create a 1500 kg job and a 150 kg job; open each in the watch-tower job drill — milling `expectedMinutes` should differ ~10× (≈ 255 vs ≈ 53).
  - `/watchtower/rates`: after completing tasks, observed per-unit populates; window buttons + custom range switch the table.

## Notes & Deferred (YAGNI)

- **No auto-tuning.** Observed rates are surfaced, never written back into the config automatically. A one-click "adopt observed as new rate" button is a possible future add, deliberately omitted.
- **Cartoning basis.** `packer_box_and_carton` scales on `units` (pouches), not carton count, because carton count isn't known at task creation. If per-carton fidelity is ever wanted, add a `'cartons'` basis sourced from a post-packing rollup — not now.
- **Legacy in-flight tasks** keep their already-snapshotted flat `expectedMinutes` (alarms unaffected) and are excluded from rate observations only where they lack `volume` (the report derives basis from taskType but volume defaults 0 → fixed-task rows still contribute median duration; volume tasks created pre-feature contribute n but null per-unit).

---

## Self-Review

**Spec coverage:**
- "duration is a function of units done" → Task 1 linear model + Task 2 volume snapshot. ✓
- "milling scales, inspection/approval static" → `TASK_UNIT_BASIS` (`kg`/`units` vs `none`), Task 1. ✓
- "alarms fire on volume of work" → volume-scaled `expectedMinutes` flows unchanged through `watchtower.ts` (overrun/stale/buffer all read `task.expectedMinutes`). ✓
- "UI to enter rate data" → Task 3 config page (setup + per-unit). ✓
- "store performance data" → Task 2 snapshots `volume`+`unitBasis`; `durationMinutes` already recorded on completion. ✓
- "query rate per task by date ranges (today/yesterday/7/30/90/custom)" → Tasks 4–5 report service, route, page. ✓

**Type consistency:** `DurationModel` `{setupMinutes, perUnitMinutes}` used identically in durations.ts, TaskDurationConfig, route, rateReport, and frontend `Model`/`RateRow`. `expectedMinutesFor(taskType, volume, overrides)` 3-arg signature used at taskEngine.ts:96 and both test files. `unitBasis` enum `'kg'|'units'|'none'` consistent across Task schema, durations, rateReport, api.ts. ✓

**Placeholder scan:** every code step contains full code; no TBD/TODO. ✓
