# Backward-Scheduled Per-Task Due Dates — Design

**Date:** 2026-06-17
**Status:** Approved (design); implementation plan to follow
**Part of:** the "production-model foundation" (Ops Manager / Week 6). That foundation has three
independent pieces — this spec is **the first**:
- **This spec:** backward-scheduled per-task due dates derived from the dispatch date.
- **Later spec — SKU→product model:** first-class SKU / client-PO-line → internal product
  catalog + mapping.
- **Later spec — intermediate-goods stock ledger:** shared per-product stock produced by
  sieving, drawn down concurrently by SKU packing jobs.

> **Naming note:** the BACKLOG also has a built "Sub-lot QC **SP1**". That is unrelated. This
> document is the production-model-foundation slice and does **not** reuse the "SP1" label.

## Goal

Today a `ProductionJob` carries a single job-level `deliveryDeadline`, and every task inherits
that one date implicitly — Tasks have **no** `dueDate`. The miller/siever day-split
(`frontend/src/tasks/consolidation.ts`) and the My-Tasks urgency sort (`TaskQueue.byUrgency`)
all bucket/sort on that single job deadline, so every stage looks due on the dispatch day and
nothing is scheduled to finish ahead of the wire.

This feature reframes `deliveryDeadline` as the **dispatch date (day 0)** and derives a per-task
`dueDate` by working **backward** through per-stage lead-times (in working days). Each role then
sees its own horizon, upstream work is scheduled to finish early, and a rush PO with no lead time
is detected, clamped, and flagged. On the dispatch day, only the Dispatch task should remain.

## Confirmed decisions (brainstorm)

1. **Offsets live at org level** — one `Organization.settings` map, applies to all products.
   Per-product overrides are explicitly deferred (YAGNI until a product needs it).
2. **Working-day counting** — skip configured weekly off-days **and** holidays when subtracting.
3. **Rush is a separate derived flag** (`rushClamped` on the job) + a distinct **RUSH** badge.
   It does **not** overwrite the user-set `priority`, but rush jobs sort to the top.
4. **Defaults:** mill −2, sieve −2, pack −1, dispatch 0 (working days); weekly off-day = Sunday
   (`[0]`); holidays seeded with a verifiable 2026 list, editable in admin.

### Two defaults pending your confirmation (flagged from the mockups)

- **Mill and sieve are both −2 (they tie).** Sieving already runs *parallel* to milling
  (`flour.ts`: sieve depends on grain inspection, not milling completion), so both finishing ~2
  working days before dispatch is correct — they are parallel stages, not sequential. Kept equal.
  Configurable, so you can stagger (e.g. sieve −1) later if you prefer a stepped timeline.
- **The stage due date is primary on queue cards;** ship/dispatch date is shown as secondary
  context. The stage date is the actionable "when must *I* finish" signal and is what drives
  bucketing/sort — so it leads, with "ships <date>" beneath.

## Stage model

Extend `TaskTemplate` in `backend/src/workflows/flour.ts` with
`stage: 'milling' | 'sieving' | 'packing' | 'dispatch'`, and tag every task:

| Stage | Tasks |
|-------|-------|
| `milling`  | `qm_grain_inspection`, `miller_milling`, `qm_trial_psd_check` |
| `sieving`  | `siever_sieve_setup`, `siever_confirm_mesh_fitted`, `siever_clean_sieve_pre_run`, `siever_sieve_run`, `siever_log_choker`, `qm_flour_moisture_test`, `siever_clean_sieve_post_run` |
| `packing`  | `qm_release_batch_code`, `packer_print_sample_pouches`, `packer_upload_sample_photo`, `qm_review_batch_code_photo`, `packer_code_all_pouches`, `packer_fill_pouches`, `packer_seal_pouches`, `qm_metal_detection`, `qm_qc_gate_2`, `packer_box_and_carton` |
| `dispatch` | `dispatcher_dispatch` |

A task's `dueDate` = the computed due date for **its** stage.

## Config — `Organization.settings`

Add three fields, mirroring the existing interval-config pattern (`millCheckIntervalMinutes`):

```ts
leadTimeOffsetDays: {            // working days before dispatch
  milling:  { type: Number, default: 2 },
  sieving:  { type: Number, default: 2 },
  packing:  { type: Number, default: 1 },
  dispatch: { type: Number, default: 0 },
},
weeklyOffDays: { type: [Number], default: [0] },  // JS getDay(): 0=Sun … 6=Sat
holidays:      { type: [String], default: [] },   // ISO 'yyyy-mm-dd' in org tz
```

Day boundaries use the org timezone (`settings.timezone`, default `Asia/Kolkata`), consistent
with `consolidation.ts` `startOfDay`. Dates are treated as **date-only** (no time-of-day).

**Holidays seeding & verification.** Seed a 2026 public-holiday list (the admin panel mock
pre-loads 21 entries). The three constitutional national holidays (Republic Day, Independence
Day, Gandhi Jayanti) and other fixed-date holidays are reliable; **movable festival dates (Holi,
Eid, Diwali, Dussehra, …) shift by the lunar calendar and must be verified against the official
gazette before live use** — a wrong Diwali date would mis-schedule real jobs. Seed from a verified
source or have the plant manager confirm/enter them in the admin panel; never ship unverified
movable dates as live scheduling data.

## Scheduling helper — new `backend/src/services/scheduling.ts`

Pure, unit-testable, no DB access:

- `subtractWorkingDays(dispatchDate, n, { weeklyOffDays, holidays, tz }): Date`
  Step back one calendar day at a time, decrementing `n` only on working days (weekday ∉
  `weeklyOffDays` **and** ISO date ∉ `holidays`); return the result at start-of-day in tz.
  Offset 0 returns the dispatch date unchanged (the dispatch day itself need not be a working
  day — it's the client's chosen date).
- `computeStageDueDates(dispatchDate, settings, today): { dueByStage, rushClamped }`
  For each stage: `raw = subtractWorkingDays(dispatchDate, offset)`; `due = max(raw, today)`;
  if `raw < today` the stage **clamped** → contributes to `rushClamped = true`. Returns the
  per-stage due dates and whether any stage clamped.

## Data model

- `backend/src/models/Task.ts` — add `dueDate: Date` (optional; legacy tasks fall back).
- `backend/src/models/ProductionJob.ts` — add `rushClamped: { type: Boolean, default: false }`.

## Wire-in at job creation — `backend/src/services/taskEngine.ts` `createTasksForJob`

`routes/jobs.ts` already fetches the org (for `isTest`). Pass `org.settings` into
`createTasksForJob` (extend its signature), then after the job's `deliveryDeadline` is known:

1. `computeStageDueDates(deliveryDeadline, settings, startOfToday)`.
2. Set each inserted task's `dueDate` from its template `stage`.
3. If `rushClamped`, set `ProductionJob.rushClamped = true`.

Jobs missing `deliveryDeadline` (schema requires it, so defensive) skip computation; tasks keep
`dueDate` undefined and fall back downstream. The merged-run / multi-mill paths create tasks only
through `createTasksForJob`, so they inherit this automatically.

## Admin editor — `frontend/src/admin/SystemAdminPage.tsx` + backend PATCH

Plant-manager-only, audited via the existing `ConfigAuditLog` pattern (reuse the
`mill-runs/config` settings-PATCH approach). Three sections (per the
`wireframes/admin-leadtime-config.html` mock):

- **Stage lead-times** — four number inputs (mill / sieve / pack / dispatch), with a worked
  example line.
- **Weekly off-days** — Sun…Sat toggle chips.
- **Holidays** — seeded, scrollable, deletable list with an add-row and a live count; movable
  dates flagged.

## Frontend consumption

- `frontend/src/tasks/types.ts` — add `dueDate?: string` to Task, `rushClamped?: boolean` to the
  populated job.
- `frontend/src/tasks/consolidation.ts` — change `jobDeadline(task)` to read
  `task.dueDate ?? task.jobId?.deliveryDeadline`. Each role's queue then buckets the day-split on
  **its own stage** date. Lead-selection / sort logic is otherwise unchanged.
- `frontend/src/tasks/TaskQueue.tsx` `byUrgency` — deadline source becomes
  `task.dueDate ?? deliveryDeadline ?? expiryDate`; rush jobs sort first (after `priority`,
  before deadline) via the populated `rushClamped`.
- **RUSH badge** — small red badge on `TaskCard` / `VarietyRunCard` when the job is `rushClamped`,
  distinct from the existing ship/urgency badges. Queue cards lead with the **stage due date**
  ("Mill by …"), ship date secondary.

## Legacy / backfill

Existing open jobs have no per-task `dueDate`; queues fall back to job `deliveryDeadline`
(graceful — matches the existing "applies to new jobs only" convention). Provide an optional
one-off script `backend/src/backfill-due-dates.ts` to compute `dueDate` + `rushClamped` for open
jobs of the active org, run on demand (not auto-run).

## Out of scope (own later specs)

- SKU→product model / client-product mapping.
- Intermediate-goods stock ledger.
- Per-product lead-time overrides.
- Expiry-today ribbon (separate paused BACKLOG item).
- Recompute-on-edit: there is no job-edit endpoint today, so due dates are computed at creation.
  When an edit path is added later it calls the same `computeStageDueDates` helper.

## Testing

No automated suite — verify via `tsc` + build + manual (servers already up from `dev.sh`):

1. **Type/build:** backend `npx tsc --noEmit`; frontend `npx tsc -b`.
2. **Helper sanity** (throwaway ts-node script): dispatch on a Wed, offset 2 working days, Sunday
   off → correct prior dates; a dispatch just after a weekend skips the off-day; a same-day
   dispatch clamps all upstream stages to today and sets `rushClamped`; a holiday in the stepped
   range is skipped.
3. **End-to-end (browser, with Tahsin):** create a normal job (~5 days out) → miller queue shows
   milling due −2 working days, siever −2, packer −1; create a same-/next-day rush job → upstream
   tasks clamp to today, RUSH badge shows, job sorts to top.
4. **Legacy:** existing open jobs still render (fallback to job deadline, no crash).

## Mockups (design reference)

Built in `wireframes/`, served on :4173:
- `backward-schedule-preview.html` — interactive: dispatch date → live per-stage dates + clamp.
- `miller-queue-scheduled.html` — per-stage due labels + RUSH card pinned top.
- `admin-leadtime-config.html` — offsets + off-days + seeded holidays.
- `taskcard-rush.html` — RUSH badge in a worker's general queue.
- `sp1-index.html` — index to all four.
