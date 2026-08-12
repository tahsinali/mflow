# PSD on the Flour QC Queue — Spec for Approval

**Date:** 2026-08-12 · **Branch:** `feat/simplify-task-cards` (or a fresh worktree)
**Status:** Awaiting Tahsin's approval — no code yet.

## Background / why

When milling went plan-driven (job-less production runs), the old moisture-test *task*
(`qm_flour_moisture_test`) — which carried the **6-fraction PSD table** — stopped firing
for in-house flour. The replacement, the **Flour QC Queue** page (`FlourQcQueue.tsx`),
kept **Moisture** but dropped PSD. So mainstream in-house flour currently logs **no PSD**.

This spec adds PSD back, on the Flour QC Queue, in a way that fits the QM's real
bandwidth: optional per group, enterable any time until the flour's best-before.

## Where things live today (for reference)
- **Milling Production** (`ProductionRun.tsx`) — siever/miller *records* flour runs
  (`POST /production/runs`) → job-less `SubLot`s, `status:'pending'`, `qcPassed:false`.
- **Flour QC Queue** (`FlourQcQueue.tsx`) — QM enters **Moisture %** and hits
  **Pass & release** / **Hold**, one row per `{variety, day}` group. Today the page is
  **today-only + pending-only**: released/held groups and past days drop off.
- Flour lots expire: `SubLot.expiresAt = createdAt + ProductConfig.shelfLifeDays`; expired
  lots are excluded from the draw pool.

---

## What we're building

### 1. PSD expander on each Flour QC Queue row
- Collapsed by default. Expands to the existing **`PSDTable`** (6 fractions:
  425/300/212/150/118 µm retained + passed-through) evaluated against
  `ProductConfig.psdSpec` — the *same* machinery the old moisture card used. No new
  quality model.
- Shows the live PSD result (pass/fail vs spec, 4-of-6 rule) as the QM types.

### 2. "Proceed without test" option
- An explicit toggle in the expander that records **`psdResult: 'not_tested'`** for the
  group, so "the QM chose not to test this batch" is an auditable fact rather than a silent
  blank. (Release already works without any reading; this makes the *decision* explicit.)

### 3. Enter any time — until best-before
- PSD entry is **decoupled from the release moment**. A QM can open a group's PSD
  expander and save it whether the group is still **pending** *or* already **released** —
  as long as its flour hasn't passed best-before.
- **Hard stop at expiry:** once the group is past best-before (`expiresAt`), PSD entry is
  **blocked** (expander read-only, server rejects). Matches the rule: no QC data after the
  flour has expired.

### 4. Surface groups beyond "today + pending" (needed for #3)
- The QC Queue must show, in addition to today's pending groups:
  - **Released groups still within best-before** — so PSD can be back-filled later.
  - **Prior days' groups** that are still within best-before.
- Expired groups are hidden (or shown greyed/read-only). Suggested layout: an
  **"Awaiting release"** section (today's pending, moisture + release/hold + PSD) and a
  **"Released — PSD open"** section (released, not-yet-expired, PSD-only).

---

## Design decisions (confirmed with Tahsin)
- **Granularity:** one PSD reading per `{variety, day}` group (same as moisture). Written
  to every lot in the group (`updateMany`, mirroring `moisturePct`).
- **A PSD fail is the QM's call, not auto-hold.** Record the result; the QM still chooses
  Pass & release vs Hold. Avoids one stray fraction auto-quarantining a day's flour.
- **"Any time" = until best-before, even after release.** A quick release can be
  back-filled with PSD later, up to `expiresAt`.

## Data model
- Add a `psd` field to `SubLot` alongside `moisturePct`:
  `psd: { fractions, totalRecovery, psdResult: 'pass'|'fail'|'not_tested', enteredBy, enteredAt }`.
- Set on all lots of a group via `updateMany` (same filter as release/hold).

## Endpoints
- **Extend** `POST /production/qc/release` — accept optional `psd` (entered at release time).
- **New** `POST /production/qc/psd` (or `PATCH`) — set/update PSD for a `{variety, day}`
  group **independent of release state**; the "any time" path. Rejects with an opaque code
  (e.g. `psd_after_expiry`) when the group is past best-before.
- **Extend** `GET /production/qc-queue` — also return released, not-yet-expired groups,
  each with current `psd` + representative `expiresAt`, so the UI can render #4.

## Expiry boundary (the one edge to pin)
- A group's best-before = the lots' `expiresAt`. Lots in a `{variety, day}` group are
  milled the same day, so their `expiresAt` is effectively uniform; use the group's
  representative (earliest) `expiresAt`. Server blocks PSD writes once `now > expiresAt`.

## Out of scope
- Moisture behavior is unchanged (stays optional, per-group, at release).
- No change to the packing-card simplification plan (separate doc).
- No backfill of PSD for flour already produced without it.

## Open question
- **"Proceed without test" reason:** require a short reason (like Hold does), or a bare
  toggle? Hold requires a reason; a skipped test is lower-stakes — I'd make the reason
  optional. Your call.
