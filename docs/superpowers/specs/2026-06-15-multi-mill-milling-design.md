# Multi-Mill Milling Subsystem — MM1 + Per-Mill Timer/Remedy — Design

**Date:** 2026-06-15
**Status:** Approved (design); implementation plan to follow
**Branch:** `week4-siever-qm`

## Goal

A production job runs on **many mills concurrently**, drawn from a **shared machine pool**. Each
machine carries its own lifecycle within a job (clean → setup → trial → run → clean), can be
**pulled in and out mid-run** as it frees up from prior jobs, and logs its own hopper loads. The
job's milled total is the sum of loads across all machines. This replaces today's single-machine
linear milling chain (6 miller tasks; the job-level QM trial PSD is kept) with **one host task**
that manages parallel **mill-run** records —
structurally mirroring the existing sub-lot subsystem (parallel records + operator management UI).

This spec covers **MM1** (mill-run records, pool, host task, miller UI, aggregation) **plus** the
per-mill **45-min mill-check timer integration** and the **in-run temperature/fineness remedy**
(formerly MM3). The old **MM2** (per-mill QM PSD approval queue) is **eliminated**: trial PSD is a
job-level, advisory hand-feel check (see below).

## Background

- Mills are physical machines shared across jobs: a machine finishes a ragi job, returns to the
  pool, and may be pulled into a wheat job — but **not without a pre-clean** (grain-changeover /
  allergen safety). Cleaning is therefore **per machine**, not per job.
- The existing `Equipment` collection already holds the physical mills (`type: 'stone_mill'`,
  seeded as Mill 1…N). The new record is a **mill-run**: one machine's participation in one job.
- The Week-3 mill-check timer (Firebase RTDB) is built and keyed **per task**
  (`timers/{orgId}/{taskId}`): countdown chip, full-screen `MillCheckAlert` with audio, temperature
  log, multi-mill `MillStatusBar`, and enforceable RTDB rules (org + miller identity). Because there
  is one milling *task* per job today, there is one timer per job. Multi-mill requires re-keying the
  timer **per mill-run**.
- Trial PSD today (`qm_trial_psd_check`) is **already advisory** — not in the gating set
  (`taskEngine.ts`), a "fail" only records + warns "adjust setup before full run" and does **not**
  block the run or hold the job. We keep that behavior.

## Architecture decision

**Host-task pattern + per-job mill-run records against a shared Equipment pool** (chosen over
"additive alongside the linear tasks" and "dynamic per-mill task expansion"). The host-task pattern
mirrors the proven `SubLot`/`SieveRunForm` design, keeps the static workflow-template + dependency
engine untouched, and handles pull-in/pull-out naturally (it's just opening/closing mill-run
records). Dynamic per-mill task expansion was rejected because machines join mid-run from *other*
jobs and so cannot be pre-generated as tasks at job creation.

## Data model — `MillRun` (collection `millruns`)

One machine's participation in one job. Parallels `SubLot`.

```ts
{
  orgId: string,              // res.locals.orgId
  jobId: ObjectId,            // ref ProductionJob
  equipmentId: ObjectId,      // ref Equipment (the shared physical mill)
  millNumber: number,         // denormalized from Equipment — display / timer / status bar
  status: 'pre_clean' | 'setup' | 'trial' | 'running' | 'cooling' | 'stopped' | 'post_clean' | 'done',
  preClean:  { items: [string], grainVerified: boolean, at: Date },   // grain-changeover safety
  setup:     { stoneGapMm: number, rpm: number, at: Date },
  trial:     { handFeel: 'normal' | 'fine' | 'coarse', notes: string, at: Date },
  hopperLoads: [ { sacks: number, kgPerSack: number, kg: number, at: Date } ],   // continuous
  inRunChecks: [ { at: Date, temperature: number, fineness: 'normal' | 'fine' | 'coarse',
                   remedied: boolean, action: 'corrected' | 'cooled' | null, notes: string } ],
  postClean: { items: [string], at: Date },
  createdBy: string,          // res.locals.uid
  createdAt, updatedAt,       // timestamps
}
```

Indexes: `{ orgId: 1, jobId: 1, status: 1 }` and `{ orgId: 1, equipmentId: 1, status: 1 }`
(pool lookup).

### Lifecycle (state machine)

```
pre_clean → setup → trial → running ⇄ cooling
                              running → stopped → post_clean → done
```

- A machine pulled from the pool starts at `pre_clean`.
- `running ⇄ cooling`: temporary cool-down halt (see remedy). No hopper loads while `cooling`.
- After `done` (post-cleaned) the machine returns to the pool.

## Pool availability — derived, no status field on Equipment

A `stone_mill` Equipment is **free** iff it has **no** MillRun with status in
`{pre_clean, setup, trial, running, cooling, stopped, post_clean}` (i.e. not `done`) in **any** job.
This enforces **one machine → one active job at a time** without a separate status field to keep in
sync. The "pull machine in" picker calls `GET /equipment/available`, returning active stone mills
minus the busy ones.

## Workflow change (`workflows/flour.ts`)

Replace the **6** linear miller milling tasks — `miller_clean_mill_pre_run`, `miller_mill_setup`,
`miller_trial_run`, `miller_log_hopper_input`, `miller_full_milling_run`,
`miller_clean_mill_post_run` — with **one host task** (the QM `qm_trial_psd_check` is kept and
re-parented, below):

```
qm_grain_inspection → miller_milling (host) → siever_sieve_setup → …
```

- `miller_milling` (role `miller`), `dependsOn: ['qm_grain_inspection']`.
- `siever_sieve_setup` now `dependsOn: ['miller_milling']`.
- **`qm_trial_psd_check` stays** (job-level, advisory hand-feel Normal/Fine/Coarse + optional full
  PSD table) and re-parents to `dependsOn: ['qm_grain_inspection']` so it is ready **in parallel**
  with milling. It never gates.
- **New jobs only.** Existing jobs keep their old task wiring (same convention as prior dependency
  and sub-lot changes). No migration of in-flight jobs in this spec.

## Aggregation & completion

- `miller_milling` can be completed only when **every** mill-run for the job is `done` — a
  `running` or `cooling` machine blocks completion.
- On completion: **milled total = Σ `hopperLoads.kg` across all the job's mill-runs**, written to
  `job.milledTotalKg` and the task `completionData`
  (`{ millRunCount, milledTotalKg, method: 'milling_host' }`). This is the figure Log Choker's
  mass-balance reconciles against later.

## Backend — `routes/millRuns.ts` (mounted `/mill-runs`)

All routes `requireAuth`, role `miller`. Follows established security rules: `orgId`/`createdBy`
from `res.locals`, field allowlists (no `...req.body`), atomic `findOneAndUpdate` filtered on
expected current status, opaque error codes, errors logged server-side only, org-scoped.

- **`GET /equipment/available?jobId=`** — active `stone_mill` Equipment minus those with a non-`done`
  mill-run anywhere. The pool picker.
- **`POST /mill-runs`** — body `{ jobId, equipmentId }`. Re-checks the machine is free (guards the
  race), belongs to org, is a stone mill. Creates `status:'pre_clean'`, copies `millNumber` from
  Equipment.
- **`GET /mill-runs?jobId=`** — the job's mill-runs, sorted by `createdAt`.
- **`PATCH /mill-runs/:id`** — advance lifecycle; allowlisted per target status
  (`pre_clean→setup→trial→running→cooling→running→stopped→post_clean→done`). Each transition writes
  only its phase sub-doc (`preClean`/`setup`/`trial`/`postClean`). Atomic, status-guarded (no
  skipping states).
- **`POST /mill-runs/:id/loads`** — append one hopper load `{ sacks, kgPerSack }` (kg computed
  server-side). Allowed only while `status:'running'`.
- **`POST /mill-runs/:id/checks`** — append an `inRunChecks` entry `{ temperature, fineness,
  remedied, action, notes }` (called when the 45-min alert is submitted). Allowed while
  `running`/`cooling`.
- **`DELETE /mill-runs/:id`** — remove a mis-added machine; only while `pre_clean` with no loads, so
  a machine pulled in by mistake returns to the pool cleanly.

Error codes: `millrun_create_failed`, `millrun_update_failed`, `millrun_delete_failed`,
`millrun_load_failed`, `millrun_check_failed`.

## Frontend — `MillingHostForm` (registered for `miller_milling`)

Mirrors `SieveRunForm` (panel + running list + Complete button), wired through the existing
`apiGet`/`apiPost` client and the `TASK_FORMS` registry / `TASK_DISPLAY` label.

- **Header** — job context (qty / grain / client, already surfaced on cards) + live **milled total**
  (Σ loads) against the grain-to-take target.
- **"+ Pull machine in"** — dropdown from `GET /equipment/available`; adds a mill-run at
  `pre_clean`.
- **Mill-run list** — one card per machine, current state with the next action inline:
  - `pre_clean` → cleaning checklist + **grain-changeover verify** toggle (reuses `ChecklistField`;
    "photo capture added later" note, as elsewhere).
  - `setup` → stone gap / rpm (reuses `MillSetupForm` fields).
  - `trial` → Normal / Fine / Coarse hand-feel (+ optional notes). **Advisory** — Fine/Coarse shows
    "adjust gap & re-trial" but never blocks.
  - `running` → **+ Add hopper load** (sacks × kg) with live tally, live countdown chip (timer),
    **Stop** button.
  - `cooling` → "Cooling" chip + **Resume** button (no loads while cooling).
  - `stopped` → post-clean checklist → `done`.
- **"Complete Milling"** — disabled until every mill-run is `done`; completes the host task
  (aggregation above).

## Timer integration (re-key per mill-run)

- RTDB path moves **`timers/{orgId}/{taskId}` → `timers/{orgId}/{millRunId}`**. Timer payload gains
  `millRunId` and keeps `millNumber`, `jobId`, miller, `dueAt`, `checkCount`, temperature, status.
- `useMillTimer` is parameterized by `millRunId`; `useAllMillTimers` / `MillStatusBar` are unchanged
  (still per-entry, keyed by the RTDB child, showing `millNumber`) — multiple mills now show
  naturally.
- **Start** the 45-min timer when a mill-run enters `running`; **stop** it on `stopped` and on
  `running→cooling`; **start a fresh** timer on `cooling→running` (resume). Timer control moves out
  of `TaskCard` into the host form plus a miller-level overdue watcher.
- **Alert surfacing:** today `MillCheckAlert` is tied to the single milling task in `TaskCard`. Move
  the overdue watcher to the miller's shell (driven by `useAllMillTimers` filtered to my uid) so
  whichever mill-run goes overdue triggers the full-screen alert regardless of the current screen.
- **RTDB rules** (`database.rules.json`): rename the `$taskId` wildcard to `$millRunId`. Structure,
  required-children validation, and the `millerUid === auth.uid` identity guard are unchanged.

## In-run check + temperature/fineness remedy

The 45-min `MillCheckAlert`, extended:

- Beside temperature, a quick **Normal / Fine / Coarse** fineness read.
- Each submitted check appends to `mill-run.inRunChecks` (persisted in Mongo, not just RTDB) via
  `POST /mill-runs/:id/checks`, alongside the RTDB `resetTimer`.
- **Remedy (advisory — never halts the line or holds the job):** if temperature exceeds
  `org.settings.millTempMaxC` (default 50) **or** fineness ≠ `normal`, the alert shows a remedy
  prompt and three actions:
  1. **Mark corrected (keep running)** — logs `remedied:true, action:'corrected'`, stays `running`,
     resets the 45-min timer.
  2. **Halt to cool** — sets `status:'cooling'`, stops the RTDB timer (drops off the status bar),
     logs `remedied:false, action:'cooled'` + reason. No hopper loads while cooling; **Resume**
     returns to `running` and starts a fresh 45-min timer.
  3. **Stop milling** — the existing path to `stopped` (done with this machine).

## Config & seed

- **Mill count:** the pool = active `stone_mill` Equipment docs. Bump the seed **5 → 10** mills; up
  to 20 supported (just add Equipment). No hard code cap; the picker lists whatever is free.
- **Org settings:** add `millTempMaxC` (default 50) to `Organization.settings` (default-on-read, no
  backfill — same pattern as `psdSpec` / `lotSizeDrums`).
- `seed-test-job.ts` unchanged (one flour job; now opens Grain Inspection → Milling).

## Out of scope (own specs)

- Cleaning **photo uploads** (still "photo later" notes; deferred ~Week 8 with the other photo work).
- Migration of **existing** jobs on the 7-task chain (new jobs only).
- `spice` / `mix` workflows; packing changes; the eliminated per-mill QM approval queue.
- A standalone Equipment-management UI (mills added via seed for now).

## Testing

No automated framework — `tsc --noEmit` (both ends) + `vite build` + manual:

- New job opens **Grain Inspection → Milling**; old milling tasks absent; task count down by 5
  (6 miller tasks removed, 1 host added; QM trial PSD kept).
- Miller pulls 2+ machines from the pool; each runs its own lifecycle; a busy machine does not
  appear in another job's picker; mid-run add works.
- Per-machine pre/post cleans gate the grind; Fine/Coarse trial is advisory (non-blocking).
- 45-min timer fires per mill-run; **two mills overdue** each surface the alert; status bar shows
  multiple countdowns.
- High temp → **Halt to cool** stops the timer and removes the mill from the bar; **Resume**
  restarts a fresh 45-min; **Mark corrected** keeps it running.
- "Complete Milling" blocked while any machine is `running`/`cooling`; once all `done`,
  `milledTotalKg = Σ loads` and sieving unlocks.
- Org-scoping + miller role-guard enforced on all `/mill-runs` routes; RTDB write rejected for a
  non-owner miller.
