# Job Context Visibility + Remove Inventory + Branding — Design

**Date:** 2026-06-15
**Status:** Approved (design); implementation plan to follow

## Goal

Make the job's existing target/PO context (quantity, client, expiry) visible to everyone, give
the miller a computed grain-to-take figure, remove the no-longer-needed inventory step, and add
MillStory branding. **No rearchitecture** — the continuous PO-backed job model is unchanged; the
job already stores everything needed.

## Background

`ProductionJob` already has `qty` (target finished flour, e.g. 100 kg), `unit`, `clientName`,
`expiryDate`, `deliveryDeadline`, `poNumber`, `grainVariety`. Today none of these are surfaced in
the UI, and there is no flour→grain figure for the miller. Jobs are created by the seed script
(`seed-test-job.ts`) for now; a future PO-intake / job-creation module will set these fields.

## Changes

### 1. Remove the inventory step
- `workflows/flour.ts`: delete the `inv_receive_grain` task; **`qm_grain_inspection` becomes the
  root** (`dependsOn: []`), so a new job opens with Grain Inspection ready.
- Delete `tasks/forms/ReceiveGrainForm.tsx`; remove its `TASK_FORMS` registry entry and its
  `TASK_DISPLAY` label.
- Remove the inventory-receipt panel previously added to `GrainInspectionForm` (its data source —
  `inv_receive_grain.completionData` — no longer exists). Job context is shown on the card instead
  (change 2).
- Existing jobs created on the old workflow keep their `inv_receive_grain` task; only **new** jobs
  get the new chain. Re-seed for testing.

### 2. Job context on every task card (all roles)
- `TaskCard` header shows, under the product name, a compact context line:
  **`{qty} {unit} · exp {expiryDate} · {clientName}`** — e.g. `100 kg · exp 01 Dec 2026 · FirstClub`.
  Fields render only when present.
- The `/tasks/my` route already `.populate('jobId')` (full job), so the data is in the response.
  Extend the frontend `Task.jobId` type (`types.ts`) with `qty?`, `unit?`, `clientName?`,
  `expiryDate?`. No backend change.

### 3. Miller grain-to-take (Log Hopper Input)
- `LogHopperForm` shows a read-only line above the inputs:
  **"Produce {qty} {unit} {product} → take ≈ {Math.ceil(qty × 1.05)} kg grain"** (flat +5%).
- Pulled from `task.jobId.qty` / `product`. Guidance only; the miller still enters actual sacks×kg.

### 4. Clients as constants
- `frontend` + `backend` shared idea, but kept simple: a constant list
  `['FirstClub', 'Blinkit Gourmet', 'Swiggy NOICE']`. Used by the seed to set `job.clientName`.
  No management UI now (deferred to the job-creation module). A constant in `seed-test-job.ts`
  suffices for SP-now.

### 5. Seed script
- `seed-test-job.ts`: set `clientName` (from the constant list) and `expiryDate`
  (e.g. `now + 180 days`). It already sets `qty`, `deliveryDeadline`, `grainVariety`.

### 6. MillStory branding (logo)
- Use `frontend/src/assets/millstory.svg` (square vector). Replace the **"MFlow"** text in the
  `TaskQueue` header with the logo (e.g. `h-8`), and add it to the **login page** header.
- Wire it through a tiny `Logo` component reading the bundled asset; structured so a future
  `org.branding.logoUrl` can override the bundled default with one change.

## Data flow
1. Seed (or future PO module) creates a job with `qty`, `clientName`, `expiryDate`.
2. `/tasks/my` returns tasks with the full populated job → cards show context; miller's hopper form
   shows grain-to-take.
3. Nothing is written back differently — this is display + one derived number + branding.

## Out of scope
- Manage-clients / manage-vendors UI; PO intake; supervisor job-creation; shifts — all future.
- Per-product expected-yield config — the +5% is a flat constant for now.
- Replacing the seed as the job source.

## Testing
No automated framework — `tsc` (both ends) + `vite build` + manual:
- New seeded job opens with **Grain Inspection** as the first ready task (no inventory step);
  task count is one fewer.
- Every task card shows `qty · exp date · client`; expiry visible to all roles.
- Miller's Log Hopper Input shows "take ≈ N kg grain" = `ceil(qty × 1.05)`.
- Logo renders in the app header (all roles) and login page.
