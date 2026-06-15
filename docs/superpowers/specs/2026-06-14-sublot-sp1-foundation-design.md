# Sub-Lot QC — SP1: Foundation + Siever Logging — Design

**Date:** 2026-06-14
**Status:** Approved (design); implementation plan to follow
**Part of:** the sub-lot QC redesign (continuous, sampling-based quality control). This is
**sub-project 1 of 3**:
- **SP1 (this spec):** sub-lot data model, configurable lot size, siever logs sub-lots as drums
  are sieved. Produces `pending` sub-lots. **Purely additive — nothing existing is removed.**
- **SP2 (later):** per-sub-lot QC — QM acceptance (PSD + moisture) per sub-lot, release/hold,
  quarantine. Replaces the single `qm_qc_gate_1` and standalone moisture test.
- **SP3 (later):** integrate released sub-lots into the existing **batched** packing flow.

## Goal

Let the siever record the sieved-flour output as a stream of **sub-lots** (the QC sampling unit)
while the sieve run is in progress — each sub-lot carrying a drum count and a quick quality read —
so SP2 has discrete, pending units to inspect. This is the foundation for event-driven,
sampling-based QC; it changes nothing about the current workflow's completion path.

## Why a sub-lot

Production is continuous (~4 t/day, ~60–70 kg drums). Testing every drum is impossible; QC works
by **acceptance sampling** of small homogeneous lots. A **sub-lot** is a configurable number of
consecutive drums (default 2 ≈ one hour at 140 kg/h) treated as one unit for later QC
disposition. SP1 only *creates* these units; SP2 dispositions them.

## Data model — `SubLot`

New collection `sublots`:

```ts
{
  orgId: string,            // from res.locals.orgId
  jobId: ObjectId,          // ref ProductionJob
  index: number,            // 1,2,3… per job (server-assigned = existing count + 1)
  drumCount: number,        // drums in this sub-lot (defaults to lot size, editable)
  quality: 'normal' | 'coarse' | 'fine',
  notes: string,            // optional free-text (default '')
  status: 'pending',        // SP1 only sets 'pending'; SP2 adds 'released' | 'held'
  createdBy: string,        // res.locals.uid
  createdAt, updatedAt,     // timestamps
}
```
Index `{ orgId: 1, jobId: 1, index: 1 }`. The `status` enum already includes `released`/`held`
for forward-compatibility, but SP1 never sets them.

## Config — lot size

Extend `ProductConfig` with `lotSizeDrums: { type: Number, default: 2 }`. As with `psdSpec`, the
schema default supplies the value on read for existing configs (no backfill needed). The Product
Config screen gains an editable **lot size (drums)** field, manager-only and audit-logged
(`param: 'lotSizeDrums'`), mirroring the `kgPerDrum` pattern via a dedicated
`POST /product-config/:productKey/lot-size` route.

## Siever logging — the Sieve Run task hosts it

`siever_sieve_run` (#13) is currently a plain mark-done task. SP1 registers a **`SieveRunForm`**
for it. While the task is `in_progress`:

- On open it fetches the job's product config (for the default `drumCount` = lot size and
  `kgPerDrum`), the milling phase's hopper input (`miller_log_hopper_input.completionData.totalKg`
  = total flour to sieve), and the existing sub-lots (`GET`), shown as a running list
  (`#1 · 2 drums · Normal`, …).
- A **progress header** shows sieved vs total: `sieved = totalDrums × kgPerDrum`, against the
  hopper `totalKg`, with remaining and a bar. If the hopper input wasn't logged, it shows a
  "not available" note instead.
- An **"Add sub-lot"** sub-form: `drumCount` (number, prefilled to lot size, editable),
  **Normal / Coarse / Fine** toggle, and an **optional notes** field (shown for Coarse/Fine).
  Submitting it `POST`s a `SubLot` and refreshes the list. It does **not** complete the task.
- A separate **"Complete Sieve Run"** button completes the task as today (via the existing
  `onSubmit`/`completeTask` path), with a small summary `completionData`
  (`{ subLotCount, totalDrums, method: 'sieve_run_form' }`).

This keeps logging where it physically happens — during the run — and leaves the task-completion
mechanics unchanged. **(Post-SP1 update: the redundant Label Flour Drums stage was removed — sub-lots
now carry the drum counts — and Log Choker sources sieved-flour kg from the sub-lots.)**

## Backend

New `routes/sublots.ts` mounted at `/sublots`:
- **`POST /sublots`** — body `{ jobId, drumCount, quality, notes }`. `requireAuth`, role must be
  `siever`. Validates: job exists and belongs to `res.locals.orgId`; `drumCount` finite > 0;
  `quality ∈ {normal,coarse,fine}`; `notes` is optional. Assigns
  `index = (count of sub-lots for job) + 1`, `status: 'pending'`, `createdBy = res.locals.uid`,
  `orgId = res.locals.orgId`. Field allowlist only (no `...req.body`).
- **`GET /sublots?jobId=`** — `requireAuth`, returns the job's sub-lots (org-scoped) sorted by
  `index`. Used by the Sieve Run form now and the QM queue in SP2.
- **`PATCH /sublots/:id`** — basic correction. `requireAuth`, role `siever`. Updates only
  `drumCount` / `quality` / `notes` (same validation as create). Allowed **only while
  `status === 'pending'`** (a sub-lot already dispositioned in SP2 can't be edited) and org-scoped.
- **`DELETE /sublots/:id`** — remove a mis-logged sub-lot. `requireAuth`, role `siever`,
  `status === 'pending'` only, org-scoped. Indexes are labels, not required contiguous —
  deletion leaves a gap; remaining sub-lots keep their assigned `index` (no renumbering).

Follows existing security rules: `orgId`/`createdBy` from `res.locals`, field allowlists, opaque
error codes (`sublot_create_failed` / `sublot_update_failed` / `sublot_delete_failed`), errors
logged server-side. The `pending`-only guard means correction degrades safely once SP2 lands.

## Frontend

- **`SieveRunForm`** (`tasks/forms/SieveRunForm.tsx`), registered for `siever_sieve_run` — the
  add-sub-lot sub-form + running list + Complete Sieve Run, as described above. Each row in the
  running list has **Edit** (reopens the sub-form prefilled with that sub-lot's values → `PATCH`)
  and **Delete** (`DELETE`, with a confirm) affordances, available while the sub-lot is `pending`.
- **`ProductConfigPage`** gains the lot-size editor (small field + save), reusing the audit display.
- New API calls use the existing `apiGet`/`apiPost` client.

## Out of scope (SP1)
- Any QC disposition of sub-lots (release/hold/quarantine) — that's SP2.
- Removing/replacing Log Choker, moisture, or QC Gate 1 — SP2/SP3. (Label Flour Drums has since
  been removed — superseded by sub-lot drum counts.)
- Per-sub-lot packing — SP3 keeps packing batched.

## Testing
No automated framework — verify via `tsc --noEmit` (both ends) + `vite build` + manual:
- Set lot size in Product Config; confirm audit entry.
- Start Sieve Run as siever; add several sub-lots (default drum count = lot size; notes optional
  even for Coarse/Fine); confirm they list with incrementing `index` and persist (DB / refetch).
- Edit a sub-lot (change quality/drumCount/notes) → persists; delete one → removed, gap left in
  indexes, others unchanged.
- Complete Sieve Run; confirm the task completes and the rest of the chain is unchanged.
- Confirm sub-lots are `status: 'pending'` and scoped to the job/org.
