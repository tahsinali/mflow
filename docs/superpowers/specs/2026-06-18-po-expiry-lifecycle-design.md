# PO Expiry + Lifecycle (minimal)

**Date:** 2026-06-18
**Status:** Approved (design)

## Problem

A purchase order carries a `poExpiryDate` — the planned dispatch / valid-until date that
backward-scheduling works from. When that date passes without the order being fulfilled,
the PO is dead: the floor should stop producing for it, the unfinished jobs/tasks should
leave worker queues, and managers should be able to see the expired POs and act. Today
nothing happens when the date passes — expired POs and their jobs/tasks sit indefinitely
in active state.

## Scope (decided)

Build **expiry + reopen + manager visibility only**. The fuller PO closure lifecycle
(`dispatched` when the casing/dispatch module ships; `fulfilled` via GRN PDF upload) is
explicitly **deferred** to those modules — this spec does not add those states or triggers.

**Explicitly dropped (YAGNI):** any "migrate produced goods to another PO" or "destroy
unfinished goods" flow. Rationale: milled/sieved flour is **pooled per grain variety, not
PO-bound** — `computeStock` (`backend/src/services/stock.ts:54-108`) sums every sub-lot's
drums into a per-variety pool and packing draws from that pool, regardless of job status.
So an expired job's produced flour automatically stays available to future POs of the same
variety; there is nothing to migrate. The only PO-bound residue is *packed* finished goods
(specific SKU + batch code), which are repurposed physically (re-labeling) and need no
system modeling. Discarding produced goods does not happen in practice; if it ever does, it
is a stock adjustment (negative `deltaKg`), which already exists.

## Status model

Add one new terminal-ish value to each of three existing enums (no renames):

- **`PoDraft.status`**: add `expired` (existing: `review | created | discarded`).
- **`ProductionJob.status`**: add `expired` (existing: `pending | in_progress | qc_hold | completed | dispatched | cancelled`).
- **`Task.status`**: add `expired` (existing: `locked | ready | in_progress | done | blocked`).

Snapshot fields for clean, exact reopen:
- `ProductionJob.statusBeforeExpiry: String` (set on expiry, cleared on reopen).
- `Task.statusBeforeExpiry: String` (set on expiry, cleared on reopen).
- `PoDraft.expiredAt: Date` (set on expiry, cleared on reopen).

## The sweep (trigger)

A `sweepExpiredPos(orgId?)` service that flips eligible POs and cascades. Run:
- **on server startup** (after DB connect), and
- **on a daily `setInterval`**, and
- exposed as **`POST /api/po/sweep-expired`** (manager-gated; idempotent) so a future
  Cloud Scheduler or a manual "refresh" can invoke it.

**Deployment caveat (note only):** the `setInterval` works while the backend is a
long-running process. If the backend later moves to a serverless host (Functions), replace
the interval with a scheduled function that calls `POST /api/po/sweep-expired`. The service
+ endpoint are written so that swap needs no logic change.

**Eligibility.** A PO is expired by the sweep when **all** hold:
1. `status ∈ {review, created}` (not already `expired`/`discarded`).
2. `poExpiryDate` is strictly before *today* in **IST** (the dispatch day has fully passed).
3. It still has unfinished work: either a `review` PO with no jobs, **or** a `created` PO
   with **≥1 job not in `{completed, dispatched, cancelled}`**.

Rule 3 deliberately leaves alone a `created` PO whose every job is already finished — that
order's work is done, and labeling it "expired" (failed) would be wrong; its formal closure
waits for the future dispatch/GRN module.

## Cascade (on expiry)

For each expiring PO (jobs found via `PoDraft.createdJobIds`):
1. PO → `expired`; set `expiredAt = now`.
2. Each job in `{pending, in_progress, qc_hold}` → `expired`; set `statusBeforeExpiry` to its
   prior status. Jobs in `{completed, dispatched, cancelled}` are untouched.
3. Each task under those jobs in `{locked, ready, in_progress, blocked}` → `expired`; set
   `statusBeforeExpiry`. `done` tasks are untouched. (Expired tasks drop out of worker queues,
   which select `ready`/`in_progress`.)

Produced flour is **not** touched — sub-lots stay counted in the variety pool, so it remains
reusable. Already-packed units stay as packed inventory.

## Reopen (reversible)

`POST /api/po/:id/reopen` (manager-gated). Body: `{ poExpiryDate }` — **required and must be
today or later** (the order was extended; this also prevents the next sweep from immediately
re-expiring it; reject past dates with `400 invalid_value`).

Steps:
1. Verify PO status is `expired`.
2. Set `poExpiryDate` to the new date; clear `expiredAt`.
3. Restore PO status: `created` if it has `createdJobIds`, else `review`.
4. For every job with a `statusBeforeExpiry`, restore that status and unset the snapshot.
5. For every task with a `statusBeforeExpiry`, restore that status and unset the snapshot.

This restores the exact pre-expiry state; reopen is the inverse of the cascade.

## Visibility (managers)

A dedicated **Expired POs** view, linked from `/admin`, route `/po/expired`.

- **Who can view:** `plant_manager`, `ops_manager`, `supervisor`.
- **Who can reopen:** `plant_manager`, `ops_manager` only (PO-write roles). `supervisor` is
  view-only (no Reopen button).
- **API:** `GET /api/po/expired` returns expired PODrafts (view roles) with, per PO: PO#,
  client, `poExpiryDate`, `expiredAt`, and a per-job summary (variety, prior status, halted
  open-task count).
- **"Left behind" summary** per expired PO (read-only, derived from existing primitives):
  produced kg now in the variety pool and stranded packed-unit count, so the manager sees
  what is reusable. Sourced from the same sub-lot / pack-tally data `computeStock` uses; no
  new persistence.
- **Reopen button** (plant/ops) opens a date picker → calls `POST /api/po/:id/reopen`, then
  the row leaves the list.

## Code shape

- **Models:** add the `expired` enum value + snapshot fields to `PoDraft`, `ProductionJob`,
  `Task`.
- **Service:** `backend/src/services/poExpiry.ts` — `sweepExpiredPos(orgId?)` (eligibility +
  cascade) and `reopenPo(orgId, poId, newExpiryDate, byUid)`. Pure-ish, DB-backed, idempotent.
- **Routes** (`backend/src/routes/po.ts`): `POST /sweep-expired`, `GET /expired`,
  `POST /:id/reopen`. Manager-gated per the roles above.
- **Startup/interval:** in `backend/src/index.ts`, after `connectDB()`, run `sweepExpiredPos()`
  once and schedule a daily `setInterval`.
- **Frontend:** `frontend/src/po/ExpiredPosPage.tsx` (route `/po/expired`); link from
  `SystemAdminPage`; Reopen control gated to plant/ops.

## Testing

Assertion test (`backend/src/test-po-expiry.ts`, wired into the `test` npm script):
- **Eligibility:** PO past-due with unfinished work → expired; PO past-due with all jobs
  completed → NOT expired; PO not yet due → NOT expired; already-`expired`/`discarded` → skipped.
- **Cascade:** correct job/task statuses set; `completed`/`done` untouched; snapshots written.
- **Reopen:** restores exact prior statuses, clears snapshots, sets the new expiry date;
  rejects a past `poExpiryDate`.
- **Idempotency:** running the sweep twice changes nothing the second time.
- IST boundary: a PO whose `poExpiryDate` is "today" (IST) is NOT yet expired; "yesterday" is.

## Out of scope

- `dispatched` / `fulfilled` states, the dispatch module trigger, and GRN PDF ingestion.
- Any goods migration/destruction flow.
- Auto-resolving or emitting notification flags for expiry (could be a later enhancement;
  not built here).
- Backfilling/expiring historical POs beyond what the first sweep naturally catches.
