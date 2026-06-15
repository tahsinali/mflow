# Edit Last Submission — Design

**Date:** 2026-06-14
**Status:** Approved (design); implementation plan to follow
**Related:** task engine (`backend/src/services/taskEngine.ts`), task queue (`frontend/src/tasks/`).

## Goal

Let a worker reopen a task they just completed to correct a mistake — but only while it is
still safe to do so (no downstream task has acted on the data). This is "edit last submission,"
not a general rework/undo system.

## Scope

**In scope (v1):**
- Reopen an owner's `done` task → back to `in_progress` with prior data preserved and the form
  prefilled, so they edit and re-submit.
- Hard guard: reopen is only allowed when **no task depending on it has started**
  (`in_progress` or `done`).
- Works for **all roles** and any task type (multi-step forms prefill; plain mark-done tasks
  just re-complete with a tap).

**Out of scope (explicit non-goals):**
- Supervisor/manager **forced** reopen that cascades and re-does already-started downstream tasks
  (the heavier "rework" system). Deferred.
- Reopening across a `qc_hold` (a held job is handled by the existing close flow).
- Editing the saved data in place without re-running the task (the "correct in place" variant).

## Behavior

### Eligibility
A task is **reopenable** for the current user when **all** hold:
1. `status === 'done'`.
2. `assignedTo === res.locals.uid` (owner-only).
3. The job is not `qc_hold` / `cancelled` / `completed`.
4. **No task whose `dependsOn` includes this task is `in_progress` or `done`** (all dependents
   are still `ready` or `locked`).

Rule 4 is the safety boundary: it permits reopening even right after a role handoff (the next
role's task is `ready`, not started), but blocks it the moment someone downstream picks it up.
It also handles the parallel sieve-run / label-drums branch without special casing — each task
is judged by its own dependents.

### Reopen action
On reopen, atomically:
1. Set the task `status: 'in_progress'`, clear `completedAt` and `durationMinutes`, keep
   `assignedTo`/`assignedToName`, refresh `startedAt = now`, and **preserve `completionData`**
   (the form prefills from it).
2. For every task that depends on this task and is currently `ready`, set it back to `locked`
   and clear `readyAt` (re-lock the successors this completion had unlocked).
3. Write a `ConfigAuditLog`-style audit entry (scope `task`, param `reopened`, key = taskId).

If any dependent is `in_progress`/`done` at execution time, the operation throws and the route
returns an opaque error (`task_reopen_failed`) — the UI re-checks and hides the affordance.

### Prefill
Reopened tasks carry their `completionData`. Each multi-step form seeds its initial `useState`
from `task.completionData` when present, falling back to the current empty defaults otherwise.
This is one consistent pattern repeated across the data-capturing forms:

`MillSetupForm, LogHopperForm, MillPostCleanForm, GrainInspectionForm, TrialPSDForm,
MoistureForm, QCGate1Form, SieveSetupForm, ConfirmMeshForm, CleaningChecklistForm,
LabelDrumsForm, LogChokerForm`.

Forms with derived/fetched data (e.g. `LabelDrumsForm` kgPerDrum, PSD `psdSpec`) keep their
existing fetch; only the user-entered fields prefill.

## Architecture

### Backend
- **`reopenTask(taskId, uid, role)`** in `taskEngine.ts` — performs the eligibility checks and
  the atomic state changes above. Mirrors the existing `startTask`/`completeTask` style
  (condition-filtered updates, no blind writes).
- **`POST /tasks/:id/reopen`** in `routes/tasks.ts` — `requireAuth`, role + owner check, calls
  `reopenTask`, returns `{ ok: true }` or opaque error. Follows the existing security rules
  (`orgId`/`uid` from `res.locals`).
- **`GET /tasks/reopenable`** in `routes/tasks.ts` — returns the current user's eligible done
  tasks (status done, owner = uid, no started dependents), populated with `jobId`, sorted by
  `completedAt` desc. Used by the queue to render the affordance.

### Frontend
- **`TaskQueue`** fetches `/tasks/reopenable` alongside `/tasks/my` and `/tasks/waiting`; renders
  a compact **"Recently completed — tap to fix"** section above (or below) the active tasks. Each
  entry shows the task name + product and a **Reopen** button that POSTs to the route, then
  refetches. After reopen the task appears in the normal in-progress list, form prefilled.
- **Form prefill** — each listed form initialises entered-value state from `task.completionData`.

## Data flow
1. Worker completes task N → N+1 becomes `ready`. The completed N shows under "Recently completed."
2. Worker taps **Reopen** on N → route re-validates (N+1 not started) → N back to `in_progress`,
   N+1 re-locked → queue refetch.
3. Worker edits the prefilled form and re-submits → normal `completeTask` runs → N+1 unlocks again.
4. If N+1 had been started before the tap, the route rejects and the affordance disappears.

## Error handling
- Opaque client codes (`task_reopen_failed`), details logged server-side only (existing pattern).
- The reopenable list is advisory; the authoritative guard is re-checked in `reopenTask` at
  execution time (handles the race where a dependent starts between fetch and tap).

## Testing
No automated test framework in this repo. Verify via `tsc --noEmit` (both ends) + `vite build` +
manual browser steps:
- Complete a task, reopen it before the next role starts, confirm form prefills and re-submit works.
- Start the dependent, confirm the reopen affordance is gone / the route rejects.
- Reopen re-locks the `ready` successor (verify in DB / queue).
- Audit entry recorded.
