# Universal `isTest` Tag + One-Button Purge — Design

**Date:** 2026-06-19
**Status:** Approved, ready for plan
**Owner:** Tahsin Ali

## Problem

Test data and real data share one org (`millstory-bangalore`) and one set of
collections. The admin **Purge test data** button only deletes `isTest:true`
`ProductionJob`s plus their `Task`s (and those tasks' RTDB timers). Everything
else a test seed creates — packing materials, BOMs, ledgers, vendors, stock
adjustments, system flags, sub-lots, pack tallies — survives the purge. Those
rows only get cleared by re-running the same seed (each seed `deleteMany`s its
own rows on re-run). Result: test clutter accumulates and there is no reliable
one-action cleanup.

Goal: one button reliably removes **all** test data for the org and **provably
never** touches real data.

## Approach (chosen: "Option A — Hybrid")

Collections that test seeds dirty have two natures. We reach each by the handle
that cannot drift:

- **Job-linked** (row carries a reference to a test job): reached by
  `jobId ∈ {test job ids}` (top-level) or `payload.jobId ∈ {test job ids}`
  (nested). No tag needed — a row is deleted **iff** its test job is, so rows
  written by **production code at runtime** (not the seed) are still cleaned.
  - `Task`, `SubLot`, `PackTally`, `MillRun` (top-level `jobId`, required)
  - `SystemFlag` (jobId nested in `payload`; e.g. runtime `packing_leftover`)
  - `MaterialLedger` *consumption* rows (top-level `jobId`, set at fill time)
- **Standalone** (no job link — org/SKU/vendor scoped, or seeded opening-stock):
  reached by an explicit `isTest:true` tag.
  - `PackingMaterial`, `MaterialBom`, `MaterialLedger` (opening-stock rows,
    no `jobId`), `Vendor`, `StockAdjustment`

`MaterialLedger` is **both**: seeded opening-stock rows (no `jobId`) are caught
by the `isTest` tag; runtime consumption rows (with `jobId`) are caught by the
job link. `SystemFlag` is purely job-linked (via `payload.jobId`) and gets no
tag — flags are emitted by `taskEngine` at runtime, which the seed can't tag.

Rejected: "Option B — literal universal tag" (add `isTest` to all ~9
collections, propagate onto tasks via `createTasksForJob`). More model fields, a
production-path change, and a new way to silently leak clutter (forget the tag
on one collection). Option A's mental model is simpler: *test jobs and their
whole subtree, plus tagged standalone rows.*

### Classification rationale (verified against models)

| Collection | `jobId`? | Treatment |
|---|---|---|
| `Task` | top-level, required | job-child |
| `SubLot` | top-level, required | job-child |
| `PackTally` | top-level, required | job-child |
| `MillRun` | top-level, required | job-child (+ RTDB node `timers/{orgId}/{millRunId}`) |
| `StockAdjustment` | none (org+grainVariety) | standalone tag |
| `MaterialLedger` | optional (set on consumption, none on opening stock) | tag **and** job-link |
| `SystemFlag` | only inside `payload` (Mixed); runtime-emitted | job-link (`payload.jobId`), no tag |
| `PackingMaterial` | none | standalone tag |
| `MaterialBom` | none | standalone tag |
| `Vendor` | none | standalone tag |

### Deliberately excluded

- `ProductConfig` — also auto-created by production code for real SKUs; tagging
  it as test is risky and rows are cheap/idempotent.
- `Organization`, `Equipment`, `User` — real provisioning, never test.

## Changes

### 1. Models

Add to the five standalone models:

```ts
isTest: { type: Boolean, default: false, index: true }
```

`PackingMaterial`, `MaterialBom`, `MaterialLedger`, `Vendor`,
`StockAdjustment`.

`ProductionJob.isTest` already exists. `SystemFlag` gets **no** field — it is
purged via `payload.jobId`.

### 2. Seeds

`seed-pm-test`, `seed-batchcode-test`, `seed-stock-test-data` set
`isTest: true` on every standalone row they write — added to each `create` /
`findOneAndUpdate` field allowlist (`$setOnInsert` where upserting). Job rows
already set `isTest`. Add a one-line convention note to `CLAUDE.md`: *any new
test seed must set `isTest:true` on every standalone row it writes.*

### 3. Purge route — `POST /admin/purge-test-data`

Order:

1. `testJobIds = ProductionJob.find({ orgId, isTest:true }).distinct('_id')`
   (and `testJobIdStrings = testJobIds.map(String)` for the `payload.jobId` match)
2. capture `Task` ids **and `MillRun` ids** for `{ orgId, jobId: { $in: testJobIds } }`
   (RTDB node cleanup), then delete `Task`, `SubLot`, `PackTally`, `MillRun` where
   `{ orgId, jobId: { $in: testJobIds } }`
3. delete `ProductionJob` where `{ _id: { $in: testJobIds }, isTest:true }`
4. delete `SystemFlag` where `{ orgId, 'payload.jobId': { $in: testJobIdStrings } }`
5. delete `MaterialLedger` where
   `{ orgId, $or: [ { isTest:true }, { jobId: { $in: testJobIds } } ] }`
6. delete `PackingMaterial`, `MaterialBom`, `Vendor`, `StockAdjustment` where
   `{ orgId, isTest:true }`
7. respond with per-collection deleted counts
8. best-effort, time-bounded RTDB node cleanup (`cleanupTaskTimers`, fired after
   responding) over the captured task ids **and mill-run ids** — task timers at
   `timers/{orgId}/{taskId}`, per-mill nodes at `timers/{orgId}/{millRunId}`; when
   any mill run was purged, also drop the single `floor-mill-check` node so the
   miller's "running mills" bar + countdown clear.

Safety: every delete is hard-filtered, scoped to `res.locals.orgId`, to rows
that are either `isTest:true` or linked to an `isTest:true` job. Real data
(`isTest:false`, no test-job link) can never be deleted.

`GET /admin/test-data-stats` returns counts for all categories above (currently
only jobs + tasks), so the UI can show the full footprint before purge.

### 4. Existing legacy clutter (one-time)

The new filter only catches `isTest:true`, so standalone rows from past seed
runs (untagged) won't be swept. This is dev-only and never deployed, so:

Add a **one-time** maintenance script `tag-or-clear-legacy-test-data.ts` that
deletes current standalone seed rows by their legacy markers
(`createdBy: 'seed-script' | 'seed-stock'`, plus the seeds' test SKUs / vendor
names). Run once to clear today's accumulated clutter, then delete the script.
From then on every seeded row is `isTest`-tagged and the purge button is
authoritative.

### 5. Frontend

The admin purge/stats UI displays the per-collection counts from the updated
`test-data-stats` endpoint and reports the per-collection deleted counts the
purge returns. No new screens — extend the existing admin view.

## Testing

Extend the purge test (`test-purge-cleanup`, or a new `test-purge-isolation`
wired into `npm test`) to assert, against a seeded scenario:

1. After purge, the test seed's standalone tagged rows (the five collections)
   and its job-children (`Task`/`SubLot`/`PackTally`/`MillRun`) are **gone**.
2. Runtime-written rows linked to the test job are **gone**: a `MaterialLedger`
   row with `jobId = test job` (no `isTest` tag) and a `SystemFlag` with
   `payload.jobId = test job` — proving the job-link path, not just the tag.
3. A real row inserted in each collection, same org, with `isTest:false` and no
   test-job link, **survives** the purge.
4. A real `ProductionJob` (`isTest:false`) and its tasks survive.

(3) and (4) are the safety proof that purge cannot touch real data.

## Follow-up: `MillRun` (added 2026-06-19, post-merge)

The first cut shipped without `MillRun`, which surfaced immediately: after a
purge, the miller login still showed a mill-check prompt with running mills
(e.g. Mill 1/3/10). Root cause — the milling "running mills" state isn't on the
tasks; it lives in (a) `MillRun` Mongo docs (required `jobId`, a job-child just
like `Task`) and (b) per-mill RTDB nodes at `timers/{orgId}/{millRunId}` that
`MillStatusBar` reads. The original purge deleted neither: `MillRun` wasn't in
the collection list, and the RTDB cleanup only matched `timers/{orgId}/{taskId}`.

Fix (folded into the sections above): `MillRun` is purged as a job-child
(`jobId ∈ testJobIds`), `purgeTestData` returns the deleted `millRunIds`, and the
route cleans `timers/{orgId}/{millRunId}` for each plus the `floor-mill-check`
node. Existing orphaned `MillRun` docs from already-purged jobs (whose job link
is gone) need a separate one-time orphan sweep — re-running purge can't reach
them since there's no `isTest` job left to link to.

## Out of scope

- Multi-org separation of test vs. real data (still one org).
- Repo-level reorg of `backend/src/` scripts into folders (separate cleanup).
- `ProductConfig` purge.
