# Miller & Siever Queue Consolidation (Deep merged runs) + Merged Mill Check

**Date:** 2026-06-16  **Status:** design approved, ready for plan/build
**Mocks:** `wireframes/miller-queue.html`, `wireframes/siever-queue.html`, `wireframes/mill-check.html`

## Context

Today one `ProductionJob` is created per PO line / SKU and carries the full flour workflow,
*including its own milling and sieving tasks*. When several SKUs of the **same variety** are in
play (Sharbati 400g, 1kg, 5kg, FirstClub Sharbati 1kg …), the miller and siever see a **separate
task per SKU for what is physically one job** — "mill Sharbati atta." Their queues are cluttered,
and the per-SKU steps imply absurd duplication (4 sieve setups / 4 mill setups for one batch).

The miller/siever don't care which client/SKU the atta is for. They mill/sieve a **variety**. This
spec declutters their queues by **consolidating per-variety**, with the model left alone (the larger
SKU→product split, shared intermediate-stock ledger, run-scoped batch codes, and PO ingestion stay
on the backlog — see `BACKLOG.md`). It also **merges the per-mill 45-min check into one floor-level
incident-log check**.

## Glossary

| Term | Means |
|---|---|
| **Variety** | the flour itself, client-agnostic — "Sharbati atta" |
| **SKU** | a finished pack, 1:1 with a client — "Sharbati 400g" = NOICE |
| **Merged run** | one consolidated milling (or sieving) run for a variety, spanning the SKU jobs that share it |
| **Lead job** | the anchor `ProductionJob` a merged run's `MillRun`s / `SubLot`s attach to (no schema change) |
| **Fan-out** | on merged-run completion, marking the matching task done on every sibling SKU job (to unlock its downstream) — the run total stays on the lead job, no apportionment |

## Scope

**In:** miller queue, siever queue, the merged mill-check. **Out (stays backlogged):** SKU→product
model split, intermediate-stock ledger, run-scoped batch traceability, PO upload/parse, Ops Manager UI.

## Design

### 1. Consolidated queues (miller & siever)

- Group the role's **ready / in-progress milling (or sieving) tasks by `grainVariety`** into **one
  card per variety**. The contributing SKU jobs are listed under an expandable "N orders" disclosure.
- **Quantity is near-horizon, relative to today, recomputed daily.** Headline "to mill/sieve now" =
  sum of contributing jobs' quantities whose `deliveryDeadline` falls within the near window; a small
  **by-day split** (today / tomorrow / +Nd) sits under it. Far-future jobs show **muted** as "coming
  up" and never inflate the headline. **Card sort (stake in the ground): `deliveryDeadline` ascending,
  then to-be-milled weight descending** (soonest first; heavier run first on a tie). Urgency colour
  red→amber→grey follows the deadline.
  - *Deferred to packing:* whether the packing cards should **persist this same ordering** is an open
    question we'll settle when we build the packing queue — not decided here.
  - *Note:* grouping/sorting is by **dispatch deadline** today; when the backlogged backward-scheduling
    engine lands it simply supplies a better per-task due date to sort on — no rework here.
- **Siever supply gate:** sieving runs parallel to milling, so the siever card shows **"milled & ready
  to sieve X / target Y kg"** — the actionable supply is bounded by what's been milled so far, distinct
  from the demand target. (Milling has no supply gate; it is demand-driven.)

### 2. Deep merged run (the real declutter)

The shared steps happen **once per variety run**, not per SKU.

- **Miller run:** Grain Inspection (QM gate, done) → **Milling** (hosts the mills) → Trial PSD
  (QM, advisory, parallel, read-only status on the card). The run hosts the multi-mill panel:
  per-mill status chips, **per-mill hopper logging** (pick the mill, then log its load — attribution
  preserved), and a **"Loaded so far X / target Y kg"** bar (honest: it tracks hopper *input*, not
  measured milled output).
- **Siever run:** Sieve Setup → Confirm Mesh → Pre-Run Clean → **Sieve Run** (logs sub-lots) → Log
  Choker → [QM Intermediate Quality Check] → Post-Run Clean — the 7-step sequence done **once**.

**Implementation (no schema change): lead-job + fan-out.**
- A merged run is identified by a computed **group key** = `(orgId, role, grainVariety)` over the
  contributing jobs' ready/in-progress tasks. (Near-horizon is **display only** — it decides
  headline-vs-muted within the one card; it does NOT split a variety into multiple cards.)
- The **lead job** is the contributing job that sorts first by **`deliveryDeadline` ascending, then
  to-be-milled weight descending** (same order as the card sort). `MillRun`s and `SubLot`s are created
  against the **lead job's** `jobId`, exactly as today.
- **No apportionment — the lead job carries the full run total.** On completing each step of the merged
  run, a backend **fan-out** marks the matching `taskType` **done on every contributing SKU job** to
  unlock its downstream (packing/dispatch). For milling, the run's `milledTotalKg` (sum of the lead
  job's `MillRun` hopper loads) is written **only to the lead job**; siblings get no kg. Sub-lots and
  choker likewise live on the lead job only.
  - *Why no split:* this build does not track per-SKU atta (stock ledger is backlogged), so dividing
    the total across SKUs is meaningless precision. The consolidated run produced one number; it lives
    on the run's lead job. Packing quantity per SKU comes from the PO (`targetUnits`/`packSizeGrams`),
    not from milled kg, so siblings need no weight to proceed.
- Fan-out **force-transitions** each sibling's matching task (`ready` or `in_progress`) → `done` and
  runs that job's normal dependency-unlock; it reuses the guarded `findOneAndUpdate` pattern in
  `taskEngine`. Role checks unchanged. Each sibling's downstream unlocks per job as it does today.

### 3. Merged mill check (floor-level incident log)

- **One timer, not per mill.** Replace the per-`MillRun` 45-min timers with **one floor/org-level
  timer** keyed to "any mills running." Fix the config: the timer **reads
  `Organization.settings.millCheckIntervalMinutes`** (default 45) instead of the hardcoded
  `45 * 60 * 1000` in `useMillTimer.ts`; expose it on the admin/config screen so it is truly editable.
- **One overlay** (`fixed inset-0` pop-up, as today) listing **all currently-running mills across all
  jobs/varieties** — a floor-wide physical safety sweep.
- **Incident-log interaction:** default is a single **"✓ All OK"** tap (logs the cycle clear, resets
  the timer). Exception path → **report issue**: pick **machine** (dropdown of running mills) + **issue**
  (Temperature / Coarseness) + **action** (Cooled / Corrected / Stopped) + optional note; multiple
  incidents allowed. "Log check & reset timer" records the cycle.
- **Data shape:** a check cycle records `allOk: true` **or** `incidents: [{ millNumber, issue, action,
  note }]`. Reuse `MillRun.inRunChecks` keyed by the reported mill for incidents (no new model required);
  an all-OK cycle is a lightweight check-event (timestamp + checkCount bump on running runs).

## Files (anticipated)

- **Backend:** `routes/tasks.ts` (consolidated `/my` grouping + merged-run complete/fan-out endpoint),
  `services/taskEngine.ts` (apportionment helper), `routes/millRuns.ts` (floor timer config read,
  incident-log resolve), `models/Organization.ts` (already has the field).
- **Frontend:** new `tasks/` consolidated queue views for miller & siever (group-by-variety card,
  merged-run panel, hopper logger w/ mill picker, supply gate); `miller/` mill-check rework
  (`useMillTimer` → single timer reading config, `MillCheckAlert` → incident log, `MillCheckWatcher`
  → floor-wide running-mill list); admin/config control for the interval.

## Verification (milling & sieving flows — user testing)

1. Seed **≥3 SKU jobs of one variety** (e.g. Sharbati 400g/1kg/5kg) with mixed deadlines + one
   far-future, plus a second variety (Ragi) — extend `seed-job-batch.ts`.
2. **Miller:** queue shows **one Sharbati card** (not 3), correct "to mill now" + day-split, far-future
   muted; start run, pick a mill, log hopper loads, see per-mill + run totals; complete → all 3
   Sharbati jobs' milling tasks done with apportioned `milledTotalKg`; downstream unlocks per SKU.
3. **Mill check:** one floor-level countdown; overlay lists all running mills; "All OK" one-tap resets;
   report-issue path logs an incident against the chosen mill; interval honours the config value.
4. **Siever:** one Sharbati sieve card with supply gate (ready vs target); run the 7 steps once; log
   sub-lots + choker against the run; complete → fan-out to the 3 jobs; QC gate behaves as today.
5. `npx tsc --noEmit` (backend) + `npx tsc -b` (frontend) clean.

## Deferred (unchanged backlog)

SKU→product model split + shared intermediate-stock ledger + run-scoped batch codes; PO upload/parse;
Ops Manager UI; backward-scheduling engine; rush-PO clamping. All in `BACKLOG.md`.
