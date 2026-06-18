# PO Lifecycle: Expiry, Completion, Monitoring & Recommendations

**Date:** 2026-06-18
**Status:** Approved (design)

## Problem

A purchase order carries a `poExpiryDate` — the planned dispatch / valid-until date that
backward-scheduling works from. Today the PO lifecycle is incomplete:

1. **No expiry** — when `poExpiryDate` passes unfulfilled, the dead PO and its unfinished
   jobs/tasks sit indefinitely in active state; the floor keeps producing for a dead order.
2. **No completion** — even a fully-shipped PO never leaves `created`; there is no happy-path
   terminal state.
3. **No progress visibility** — managers cannot see which POs are falling behind their
   backward-scheduled task due dates.
4. **No guidance** — when a PO is at risk, managers get no help on what to do to ship on time.

This spec addresses all four as one PO-lifecycle feature.

## Scope (decided)

Build, in one combined spec/plan: **expiry + reopen**, **completion**, a **manager monitoring
view** of per-PO task progress with deterministic behind-schedule detection, and **on-demand
LLM recommendations** for at-risk POs.

**Deferred to their own modules:** the future casing/dispatch module and GRN PDF upload (the
`fulfilled` state). Individual jobs already reach `dispatched` via the existing dispatch task;
this spec rolls that up to PO `completed` but does not build the richer dispatch module.

**Explicitly dropped (YAGNI):** any "migrate produced goods to another PO" or "destroy
unfinished goods" flow. Milled/sieved flour is **pooled per grain variety, not PO-bound**
(`backend/src/services/stock.ts:54-108` sums every sub-lot into a per-variety pool; packing
draws from it regardless of job status). So an expired job's produced flour automatically
stays available to future POs — nothing to migrate. The only PO-bound residue is *packed*
finished goods, repurposed physically (re-labeling), which the system need not model.
Discarding produced goods does not happen; if it ever did, it is a stock adjustment (negative
`deltaKg`), which already exists.

**Parked (nice-to-have, low priority):** long-term observational / analytics recommendations;
pushing recommendations as `SystemFlag` notifications (waits on the unbuilt notification
consumer).

## Status model

Add new values to existing enums (no renames):

- **`PoDraft.status`**: add `expired` and `completed` (existing: `review | created | discarded`).
- **`ProductionJob.status`**: add `expired` (existing: `pending | in_progress | qc_hold | completed | dispatched | cancelled`).
- **`Task.status`**: add `expired` (existing: `locked | ready | in_progress | done | blocked`).

Supporting fields:
- `ProductionJob.statusBeforeExpiry: String` — set on expiry, cleared on reopen.
- `Task.statusBeforeExpiry: String` — set on expiry, cleared on reopen.
- `PoDraft.expiredAt: Date` — set on expiry, cleared on reopen.
- `PoDraft.recommendation` (subdoc) — cached LLM advice (see §Recommendations):
  `{ generatedAt: Date, stateSignature: String, riskLevel: String, summary: String,
  actions: [{ text: String, urgency: String }] }`.

## Lifecycle transitions

```
review ──create jobs──▶ created ──all jobs dispatched──▶ completed
  │                        │
  └─▶ discarded            └──expiry sweep (past due, unfinished)──▶ expired
```

Every off-active transition (`expired`, `completed`) is **reversible** via reopen (accidental
clicks). `dispatched`/`fulfilled` PO states and GRN are deferred.

### Expiry (sweep)

A `sweepExpiredPos(orgId?, now?)` service flips eligible POs and cascades. Run **on backend
startup + a daily `setInterval`**, also exposed as **`POST /api/po/sweep-expired`** (idempotent;
a future Cloud Scheduler or manual refresh can call it). Caveat (note only): the interval works
while the backend is a long-running process; a serverless backend later replaces it with a
scheduled function calling that endpoint.

**Eligibility** (ALL hold): `status ∈ {review, created}`; `poExpiryDate` strictly before
start-of-today **IST**; AND still has unfinished work — a `review` PO with no jobs, OR a
`created` PO with ≥1 job not in `{completed, dispatched, cancelled}`. A `created` PO whose every
job is already finished is left alone (its closure is `completed`, below — not `expired`).

**Cascade** (jobs via `PoDraft.createdJobIds`): PO → `expired`, set `expiredAt`. Each job in
`{pending, in_progress, qc_hold}` → `expired` (snapshot prior). Each task under those jobs in
`{locked, ready, in_progress, blocked}` → `expired` (snapshot prior). `completed`/`dispatched`/
`cancelled` jobs and `done` tasks untouched. Produced sub-lots are **never** modified (pool
reuse stays automatic).

### Completion

`maybeCompletePo(orgId, jobId)` runs from a hook in the task engine's dispatch path (right
after a job is set `dispatched`, `taskEngine.ts:198`). If **every** non-cancelled job of that
job's PO is now `dispatched`, the PO → `completed`. A `completed`/`dispatched` PO is never
expiry-eligible (covered by the eligibility filter).

### Reopen (reversible)

`POST /api/po/:id/reopen` (manager-gated). Body `{ poExpiryDate }` — required, must be today
(IST) or later (the order was extended; also prevents immediate re-expiry). Accepts a PO whose
status is `expired` **or** `completed`:
- Restore PO status → `created` (or `review` if no `createdJobIds`); set the new `poExpiryDate`;
  clear `expiredAt`.
- For each job/task carrying a `statusBeforeExpiry`, restore it and clear the snapshot. (A
  `completed` PO has no snapshots, so only the PO status flips.)
- Reject `not_found` (404), `not_expired` — i.e. status not in {expired, completed} (409),
  `invalid_expiry_date` (400).

## Monitoring (deterministic risk layer)

A pure `classifyPoRisk(po, tasksByJob)` helper, computed on read (no LLM, no cost):
- **behind** — ≥1 task with `dueDate < startOfTodayIST` and status ≠ `done`.
- **at-risk** — not behind, but ≥1 task with `dueDate` within the next **2 days** still in
  `{locked, blocked, ready}` (deadline near, not started).
- **on-track** — otherwise.

### Monitor view

A manager **PO Monitor** page (route `/po/monitor`; roles `plant_manager`, `ops_manager`,
`supervisor`), backed by **`GET /api/po/monitor`** returning active POs (`status: created`)
each with: PO#, client, dispatch deadline (`poExpiryDate`), `riskLevel`, and per-job/task
breakdown (stage, `dueDate`, status, and a per-task flag `overdue`/`at-risk`/`on-track`).
Sorted worst-health first (behind → at-risk → on-track). Cached recommendation (if any) and its
staleness are included so the page can show it without an LLM call.

## Recommendations (LLM, on-demand)

**`POST /api/po/:id/recommend`** (view roles). Assembles a compact JSON snapshot — PO, dispatch
deadline, each job with its tasks (stage, `dueDate`, status, assignee) and the deterministic
risk signal — and asks Claude (`claude-opus-4-8`, reusing the `skuDetermination.ts` Anthropic
client + JSON-parse pattern) for structured advice:

```
{ "riskLevel": "on_track|at_risk|behind",
  "summary": "<one line>",
  "actions": [ { "text": "<actionable step>", "urgency": "high|medium|low" } ] }
```

- **Degrades gracefully:** with no `ANTHROPIC_API_KEY` (or on LLM/parse error), returns the
  deterministic `riskLevel` with an empty `actions` list and a summary noting advice is
  unavailable — never throws to the client.
- **Cache + staleness:** the result is stored on `PoDraft.recommendation` with a
  `stateSignature` = stable hash of the PO's job/task `(status, dueDate)` tuples. `GET
  /api/po/monitor` returns the cached recommendation and a `recommendationStale` boolean (true
  when the live signature differs from the stored one). `POST .../recommend` regenerates and
  re-stores. One LLM call per explicit human request — never per render.

## Code shape

- **Models:** add enum values + `statusBeforeExpiry` (job, task), `expiredAt` + `recommendation`
  subdoc (PoDraft).
- **`backend/src/services/poExpiry.ts`:** `startOfTodayIST`, `sweepExpiredPos`, `reopenPo`,
  `maybeCompletePo`, `summarizeLeftBehind`.
- **`backend/src/services/poMonitor.ts`:** `classifyPoRisk` (pure), `stateSignature` (pure),
  `buildMonitorRows(orgId)`, and `recommendForPo(orgId, poId)` (LLM + cache, degrades).
- **`backend/src/routes/po.ts`:** `POST /sweep-expired`, `GET /expired`, `POST /:id/reopen`,
  `GET /monitor`, `POST /:id/recommend` (literal paths registered before `GET /:id`).
- **`backend/src/index.ts`:** startup + daily interval sweep.
- **`backend/src/services/taskEngine.ts`:** call `maybeCompletePo` after a job dispatches.
- **Frontend:** `frontend/src/po/ExpiredPosPage.tsx` (`/po/expired`), `frontend/src/po/PoMonitorPage.tsx`
  (`/po/monitor`, with risk badges, task drill-in, and a per-PO "Get recommendations" button);
  links from `SystemAdminPage`.

## Testing

Standalone `ts-node` assertion scripts wired into the `test` npm script:
- **Expiry/reopen** (`test-po-expiry.ts`): eligibility (past-due+unfinished → expired;
  all-completed → not; due-today → not), cascade statuses + snapshots, reopen restores exactly
  and rejects a past date, idempotency, IST boundary.
- **Completion** (in the same or a sibling script): all jobs dispatched → PO `completed`; one
  job still in progress → not; reopen of a `completed` PO flips it back to `created`.
- **Risk classifier** (`test-po-monitor.ts`): `behind`/`at-risk`/`on-track` fixtures; pure, no
  LLM. `stateSignature` changes when a task status/dueDate changes, stable otherwise.
- **Recommendation assembly/degradation:** prompt-snapshot builder produces expected JSON shape;
  the parse+degrade path returns the deterministic risk with empty actions when given a missing
  key / unparseable response (stubbed). The live LLM call is not asserted (non-deterministic).

## Out of scope

- `fulfilled` state, GRN PDF ingestion, the richer casing/dispatch module.
- Goods migration/destruction.
- Long-term observational/analytics recommendations.
- Pushing recommendations via `SystemFlag`/notifications.
- Backfilling historical POs beyond what the first sweep catches.
