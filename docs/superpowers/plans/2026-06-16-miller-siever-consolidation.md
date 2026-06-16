# Miller & Siever Queue Consolidation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Declutter the miller and siever queues by consolidating same-variety SKU jobs into one merged run per variety (Deep: shared steps once, fan-out completion to siblings), and merge the per-mill 45-min check into one floor-level incident-log check.

**Architecture:** No schema rework. A merged run is a *computed grouping* of same-variety jobs; `MillRun`/`SubLot` stay attached to a deterministic **lead job**; completing a merged-run step fans out to mark the matching task done on every sibling job (run total stays on the lead — no apportionment). The mill check moves from per-`MillRun` RTDB timers to one floor-level timer reading `Organization.settings.millCheckIntervalMinutes`, firing one overlay that logs an "all OK" cycle or per-machine incidents.

**Tech Stack:** Express 5 + TS + Mongoose; React 19 + Vite + Tailwind v4; Firebase RTDB (mill timers). **No test suite** — verification is `npx tsc --noEmit` (backend) / `npx tsc -b` (frontend) + seeded browser testing. Restart backend after edits (ts-node has no hot reload); frontend is Vite HMR.

**Spec:** `docs/superpowers/specs/2026-06-16-miller-siever-consolidation-design.md`. **Mocks:** `wireframes/{miller-queue,siever-queue,mill-check}.html`.

---

## File structure

- **Backend**
  - `src/services/taskEngine.ts` — add `completeMergedRun(leadTaskId, completionData, uid, userName)`; small refactor so per-task side-effects (milledTotalKg, gating, unlock) are reused.
  - `src/routes/tasks.ts` — add `POST /:leadTaskId/merged-complete`.
  - `src/routes/millRuns.ts` — floor-timer config endpoint already returns `millTempMaxC`; add `millCheckIntervalMinutes`; add incident-log resolve that writes to the named mill's `inRunChecks`.
  - `src/seed-job-batch.ts` — already creates multi-SKU same-variety jobs; confirm Sharbati 400g/1kg/5kg + a far-future job + a second variety.
- **Frontend**
  - `src/tasks/consolidation.ts` (new) — pure helper: group `/my` tasks by `jobId.grainVariety`, pick lead, compute near-horizon headline + day-split + muted, sort.
  - `src/tasks/MilledRunCard.tsx`, `src/tasks/SieveRunCard.tsx` (new) — the two variety cards (from mocks).
  - `src/tasks/TaskQueue.tsx` — route miller→MilledRunCard list, siever→SieveRunCard list; other roles unchanged.
  - `src/miller/useFloorMillTimer.ts` (new) — one floor-level timer reading the configured interval; replaces per-mill `useMillTimer` for the check cadence.
  - `src/miller/MillCheckAlert.tsx` — rework to incident-log (All OK / report issue).
  - `src/miller/MillCheckWatcher.tsx` — watch the single floor timer; list all running mills.
  - `src/admin/SystemAdminPage.tsx` (or config page) — control to edit `millCheckIntervalMinutes`.

---

## Phase 1 — Backend: merged-run fan-out

### Task 1: `completeMergedRun` in taskEngine

**Files:** Modify `src/services/taskEngine.ts`

- [ ] **Step 1: Extract a per-job side-effect helper.** Pull the existing post-completion blocks in `completeTask` (milling `milledTotalKg` rollup, box/carton rollup, dispatch, batch-code, gating `qc_hold`, and the dependency-unlock loop) into an internal `async function applyCompletionEffects(task, completionData, userId, now)` that `completeTask` calls. Behaviour identical — pure refactor. Verify `npx tsc --noEmit` clean.

- [ ] **Step 2: Add `completeMergedRun`.** Append:

```ts
// Complete one step of a consolidated per-variety run: finish the lead task normally,
// then fan out — force every sibling job's same-typed task (ready|in_progress) to done
// and unlock its successors. The run total stays on the lead job (no apportionment).
export async function completeMergedRun(
  leadTaskId: string, completionData: Record<string, unknown>, userId: string, userName: string,
) {
  const lead = await Task.findById(leadTaskId)
  if (!lead) throw new Error('Lead task not found')
  if (lead.assignedTo !== userId) throw new Error('Not assigned to you')
  if (lead.status !== 'in_progress') throw new Error('Lead task is not in progress')

  const leadJob = await ProductionJob.findById(lead.jobId)
  const variety = leadJob?.get('grainVariety') as string | undefined
  if (!variety) throw new Error('Lead job has no variety')

  // Complete the lead through the normal path (runs MillRun guard + side-effects + unlock).
  await completeTask(leadTaskId, completionData, userId, userName)

  // Siblings: same taskType + same variety, still actionable, excluding the lead's job.
  const siblingJobs = await ProductionJob.find({
    orgId: lead.orgId, grainVariety: variety, _id: { $ne: lead.jobId },
  }).select('_id')
  const now = new Date()
  for (const sj of siblingJobs) {
    const t = await Task.findOne({
      orgId: lead.orgId, jobId: sj._id, taskType: lead.taskType,
      status: { $in: ['ready', 'in_progress'] },
    })
    if (!t) continue
    const done = await Task.findOneAndUpdate(
      { _id: t._id, status: { $in: ['ready', 'in_progress'] } },
      { $set: { status: 'done', completedAt: now, durationMinutes: 0,
                completionData: { merged: true, leadJobId: String(lead.jobId) }, assignedTo: userId, assignedToName: userName } },
    )
    if (done) await applyCompletionEffects(t, { merged: true }, userId, now)
  }
}
```

  Note: a gating fail on the lead (`qc_hold`) `return`s inside `completeTask`; siblings are independent jobs, so fan-out still proceeds. Verify `npx tsc --noEmit` clean.

- [ ] **Step 3: Commit.** `git add -A && git commit -m "feat(engine): completeMergedRun fan-out for consolidated runs"`

### Task 2: merged-complete route

**Files:** Modify `src/routes/tasks.ts`

- [ ] **Step 1:** Import `completeMergedRun`. Add:

```ts
// Complete one step of a consolidated per-variety run (miller/siever queues only).
router.post('/:id/merged-complete', requireAuth, async (req, res) => {
  try {
    const task = await Task.findOne({ _id: req.params.id, orgId: res.locals.orgId })
    if (!task) return res.status(404).json({ error: 'Task not found' })
    if (!canDoTask(res.locals.role, task)) return res.status(403).json({ error: 'Role mismatch' })
    await completeMergedRun(req.params.id as string, req.body.completionData || {}, res.locals.uid, res.locals.displayName || '')
    res.json({ ok: true })
  } catch (err: any) {
    console.error('[task merged-complete]', err)
    res.status(400).json({ error: 'task_complete_failed' })
  }
})
```

- [ ] **Step 2:** Verify `npx tsc --noEmit` clean; commit `feat(api): merged-complete endpoint`.

---

## Phase 2 — Backend: floor-level mill check

### Task 3: interval config + incident resolve

**Files:** Modify `src/routes/millRuns.ts`

- [ ] **Step 1:** In the existing `/mill-runs/config` handler, also return the interval:

```ts
res.json({
  millTempMaxC: (org?.get('settings')?.millTempMaxC as number) ?? 50,
  millCheckIntervalMinutes: (org?.get('settings')?.millCheckIntervalMinutes as number) ?? 45,
})
```

- [ ] **Step 2:** Add an incident-log resolve endpoint that records a check cycle. An "all OK" cycle bumps `checkCount` on running runs; an incident appends to the named mill's `inRunChecks`:

```ts
// Floor-wide 45-min check result: { allOk: true } or { incidents: [{ millNumber, issue, action, note }] }
router.post('/check', requireAuth, async (req, res) => {
  if (res.locals.role !== 'miller') return res.status(403).json({ error: 'forbidden' })
  const orgId = res.locals.orgId
  const body = req.body as { allOk?: boolean; incidents?: Array<{ millNumber: number; issue: 'temperature' | 'coarseness'; action: string; note?: string }> }
  const running = await MillRun.find({ orgId, status: { $in: ['running', 'cooling'] } })
  const now = new Date()
  for (const inc of body.incidents ?? []) {
    const run = running.find(r => (r.get('millNumber') as number) === inc.millNumber)
    if (!run) continue
    run.get('inRunChecks').push({ at: now, temperature: 0, fineness: inc.issue === 'coarseness' ? 'coarse' : 'normal',
      remedied: inc.action !== 'continue', action: inc.action === 'corrected' ? 'corrected' : inc.action === 'cooled' ? 'cooled' : null,
      notes: `${inc.issue}${inc.note ? ': ' + inc.note : ''}` })
    await run.save()
  }
  res.json({ ok: true, checkedMills: running.map(r => r.get('millNumber')) })
})
```

  (`temperature` is required on the subdoc; incidents log the issue type + note rather than a reading, so 0 is a sentinel — acceptable for an incident log. If a numeric temp is wanted later, add it to the incident payload.)

- [ ] **Step 3:** Verify `npx tsc --noEmit`; commit `feat(api): floor mill-check config + incident resolve`.

---

## Phase 3 — Frontend: consolidated queues

### Task 4: consolidation helper

**Files:** Create `src/tasks/consolidation.ts`

- [ ] **Step 1:** Pure functions over the populated `/my` tasks (each task has `.jobId` populated with `grainVariety`, `qty`, `deliveryDeadline`, `targetUnits`, `packSizeGrams`, `clientName`, `product`):

```ts
import type { Task } from './types'
const NEAR_DAYS = 3
export interface VarietyRun {
  variety: string
  leadTask: Task
  tasks: Task[]              // one per contributing job, same taskType
  toNowKg: number           // sum qty within NEAR_DAYS
  laterKg: number           // sum qty beyond NEAR_DAYS
  daySplit: { label: string; kg: number }[]
  soonestDeadline: number
}
export function groupByVariety(tasks: Task[]): VarietyRun[] { /* group on jobId.grainVariety;
  lead = sort by deliveryDeadline asc then qty desc, take first; split by days-from-today vs NEAR_DAYS;
  return sorted by soonestDeadline asc then toNowKg desc */ }
```

  Implement fully (deterministic lead pick mirrors the backend). Verify `npx tsc -b`.

- [ ] **Step 2:** Commit `feat(ui): variety grouping helper`.

### Task 5: MilledRunCard + SieveRunCard

**Files:** Create `src/tasks/MilledRunCard.tsx`, `src/tasks/SieveRunCard.tsx`

- [ ] **Step 1:** Build both cards to match `wireframes/miller-queue.html` / `siever-queue.html`: variety header + ship badge, "to mill/sieve now" headline + day-split chips, expandable orders, muted "coming up". Miller card hosts the multi-mill panel (reuse existing `MillingHostForm` internals — mills target the **lead job's** id), per-mill hopper logger (mill picker → load), "Loaded so far" bar; Trial PSD read-only status. Siever card: 7-step stepper, supply gate ("milled & ready vs target"), sub-lot logger against the lead job. Each step's complete button calls `POST /tasks/:leadTaskId/merged-complete`.

- [ ] **Step 2:** Verify `npx tsc -b`; commit `feat(ui): merged milling & sieving run cards`.

### Task 6: wire TaskQueue

**Files:** Modify `src/tasks/TaskQueue.tsx`

- [ ] **Step 1:** When role is `miller`, render `groupByVariety(tasks)` → `MilledRunCard` list; when `siever`, → `SieveRunCard` list; all other roles keep the existing per-task rendering.
- [ ] **Step 2:** Verify `npx tsc -b`; commit `feat(ui): consolidated miller/siever queues`.

---

## Phase 4 — Frontend: floor mill-check overlay

### Task 7: single floor timer

**Files:** Create `src/miller/useFloorMillTimer.ts`; modify `src/miller/MillCheckWatcher.tsx`, `src/miller/useMillTimer.ts`

- [ ] **Step 1:** `useFloorMillTimer` reads `millCheckIntervalMinutes` from `/mill-runs/config`, maintains ONE RTDB timer at `/timers/{orgId}/floor-mill-check` (dueAt = now + interval*60_000), resets on check. `useMillTimer.ts`: drop the per-mill check `dueAt` hardcode of `45 * 60 * 1000` (or repoint to the config) so cadence is no longer per-mill. Verify `npx tsc -b`.
- [ ] **Step 2:** `MillCheckWatcher` watches the single floor timer; when due, fetches all running mills (`status running|cooling`) and opens the alert once. Commit `feat(ui): single floor mill-check timer (configurable)`.

### Task 8: incident-log alert + config control

**Files:** Modify `src/miller/MillCheckAlert.tsx`, `src/admin/SystemAdminPage.tsx`

- [ ] **Step 1:** Rework `MillCheckAlert` to the incident-log UI from `wireframes/mill-check.html`: list running mills, big "✓ All OK", "report issue" → machine dropdown + issue (Temperature/Coarseness) + action (Cooled/Corrected/Stopped) + note, multiple incidents; submit posts `POST /mill-runs/check` `{ allOk }` or `{ incidents }`, then reset the floor timer.
- [ ] **Step 2:** Add a number input on the admin/config screen to edit `millCheckIntervalMinutes` (POST to the existing org-settings update path; mirror how `millTempMaxC` is edited). Verify `npx tsc -b`; commit `feat(ui): incident-log mill check + interval config`.

---

## Phase 5 — Seed & verify

### Task 9: seed + end-to-end check

**Files:** Modify `src/seed-job-batch.ts` if needed

- [ ] **Step 1:** Ensure the batch seeds ≥3 same-variety SKU jobs (Sharbati 400g/1kg/5kg) with mixed deadlines incl. one far-future, plus Ragi. Run from `~/code/mflow/backend`: `npx ts-node src/seed-job-batch.ts`.
- [ ] **Step 2:** `cd backend && npx tsc --noEmit` and `cd frontend && npx tsc -b` — both clean.
- [ ] **Step 3:** Start backend + frontend; hand off to user for the milling/sieving flow tests in the spec's Verification section (one Sharbati card, hopper logging, fan-out completes all 3 jobs, floor mill-check All-OK/incident, siever supply gate + 7-step run, downstream unlocks per SKU).

---

## Verification summary

- Backend: `npx tsc --noEmit` clean after each phase.
- Frontend: `npx tsc -b` clean after each phase.
- Browser (user): miller sees ONE Sharbati card (not 3); completing the run marks all 3 jobs' milling done; mill check is one floor overlay with All-OK/incident; siever shows supply gate + runs the 7 steps once; each SKU's packing unlocks. Interval config actually changes the timer.
