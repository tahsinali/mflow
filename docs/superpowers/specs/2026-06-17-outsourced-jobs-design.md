# Outsourced Job Path (Bypass In-House Milling/Sieving) — Design

**Date:** 2026-06-17
**Status:** Approved (design); implementation plan to follow
**Builds on:** the backward-scheduling work (`2026-06-17-backward-scheduling-design.md`) — reuses the
per-stage `Stage` model, `leadTimeOffsetDays`, and `computeStageDueDates`. Adds a new `inbound`
stage.

## Goal

On days/jobs where milling (and sieving) is **outsourced to a vendor**, the vendor delivers
**ready-to-pack flour** (already milled + sieved). The floor must skip in-house milling, sieving,
and grain inspection entirely, and instead **receive + inspect** the incoming goods before packing.
This models that bypass without disturbing the normal in-house flow.

## Decisions (brainstorm)

1. **Boundary:** vendor delivers **ready-to-pack flour**. Floor bypasses milling **and** sieving
   (and grain inspection); first floor touch is receiving the vendor flour.
2. **Trigger:** a **per-job `outsourced` flag** (not a calendar). Default by category — **spice →
   outsourced**, flour → in-house — overridable per job.
3. **Inbound steps:** two — an inventory **receive-log** (vendor, qty, lot) then a QM
   **incoming-goods inspection** (accept/reject, gating).
4. **Scheduling:** a new **`inbound` stage** with its own configurable lead-time offset (default 2
   working days before dispatch), in the same admin scheduling config.
5. **Received-vs-target warning:** soft-warn if received kg < the job's flour target (reuse the
   sieving supply-gate / `targetWarn` pattern). Not a hard block.

## Data model

`backend/src/models/ProductionJob.ts`: add
```ts
outsourced: { type: Boolean, default: false },
```
At creation (`routes/jobs.ts`), if `outsourced` is not supplied in the body, default it to
`productCategory === 'spice'`. Add `outsourced` to the create allowlist (so an explicit value
overrides the default). Existing jobs (field absent) read as `false` → unaffected.

## Workflow — `outsourcedWorkflow`

A new **category-agnostic** template (used for outsourced flour *and* spice), built in
`backend/src/workflows/flour.ts` by **reusing the packing+dispatch slice** of `flourWorkflow`
(packing stays defined once — DRY) and prepending the two inbound tasks:

```
inventory_receive_goods   (inventory_manager, root)        stage: inbound
  └─ qm_incoming_goods_check (quality_manager, GATING)      stage: inbound
       └─ qm_release_batch_code → packer_print_sample_pouches → packer_upload_sample_photo
          → qm_review_batch_code_photo → packer_code_all_pouches → packer_fill_pouches
          → packer_seal_pouches → qm_metal_detection → qm_qc_gate_2 → packer_box_and_carton
          → dispatcher_dispatch
```

Construction (illustrative):
```ts
const PACKING_AND_DISPATCH = flourWorkflow.filter(t => t.stage === 'packing' || t.stage === 'dispatch')

export const outsourcedWorkflow: TaskTemplate[] = [
  { taskType: 'inventory_receive_goods', roleRequired: 'inventory_manager', sequence: 1, dependsOn: [], displayName: 'Receive Outsourced Goods', stage: 'inbound' },
  { taskType: 'qm_incoming_goods_check', roleRequired: 'quality_manager', sequence: 2, dependsOn: ['inventory_receive_goods'], displayName: 'Incoming Goods Inspection', stage: 'inbound' },
  // The only rewire: batch code now follows the incoming check, not the (absent) intermediate check.
  ...PACKING_AND_DISPATCH.map(t =>
    t.taskType === 'qm_release_batch_code' ? { ...t, dependsOn: ['qm_incoming_goods_check'] } : t),
]
```

Milling, sieving, `qm_trial_psd_check`, and `qm_grain_inspection` are simply never created, so
outsourced jobs **never appear in the miller/siever variety queues** (no consolidation change
needed). The miller/siever consolidation operates only on tasks that exist.

### Template selection — `createTasksForJob`
`createTasksForJob` already loads the job (for `deliveryDeadline`). Use that:
```ts
const template = job?.outsourced ? outsourcedWorkflow : workflowMap[productCategory]
```
**In-house milling is identical across categories** — spice (and mix) milling runs the same
process as flour. So `workflowMap` maps **all** categories (`flour`, `spice`, `mix`) to the same
in-house template (`flourWorkflow`); no category is unsupported. A non-outsourced spice job simply
gets the standard milling→sieving→packing→dispatch flow. (Product-specific differences live in
`ProductConfig` — PSD spec, kg/drum — not in the task graph.)

### Gating
Add `qm_incoming_goods_check` to `GATING_TASK_TYPES` so a failed incoming inspection moves the job
to `qc_hold`, consistent with the other quality gates.

## Scheduling — the `inbound` stage

- `backend/src/workflows/flour.ts`: extend `Stage` to
  `'milling' | 'sieving' | 'packing' | 'dispatch' | 'inbound'`.
- `backend/src/models/Organization.ts`: add `inbound: { type: Number, default: 2 }` to
  `settings.leadTimeOffsetDays`.
- `backend/src/services/scheduling.ts`: add `'inbound'` to the `stages` array in
  `computeStageDueDates` (it then computes an inbound due date for every job; only outsourced jobs
  have inbound tasks to consume it — harmless for in-house jobs).
- `backend/src/routes/admin.ts`: accept/validate `inbound` in the scheduling-config PATCH offsets.
- `frontend/src/admin/SystemAdminPage.tsx`: add an **Inbound** offset input to the scheduling
  editor (the offsets grid becomes five stages).

Rush-clamping and the RUSH badge work automatically: a tight outsourced dispatch clamps the inbound
due date to today and sets `rushClamped`.

## New task forms (`frontend/src/tasks/forms/`, registered in `taskForms.tsx`)

- **`ReceiveGoodsForm`** (`inventory_receive_goods`): vendor name, received quantity (kg), vendor
  lot/batch reference, optional notes. Writes these to the task `completionData` for inbound
  traceability. (Vendor is free-text — no vendor master yet.)
- **`IncomingGoodsCheckForm`** (`qm_incoming_goods_check`): accept/reject with PSD + moisture,
  mirroring the existing intermediate-goods check (`MoistureForm` / `QCGate1Form`). Reject →
  `qc_hold` via the gating path. Shows a **soft warning** if the logged received kg
  (from the receive task's `completionData`) is **< the job's flour target** (`job.qty`), reusing
  the `targetWarn` soft-tolerance pattern — informational, not blocking.

## Display

- An **"Outsourced" badge** on the job's task cards (`TaskCard` / job meta), so the floor sees it's
  vendor flour and understands why there are no milling/sieving steps. Driven by `job.outsourced`
  (add to the populated job type, like `rushClamped`).

## UI — job creation toggle

An **"Outsourced"** toggle on the job-creation surface, pre-set by category (on for spice). The
exact create-job UI is not yet located (POST `/jobs` currently appears only via admin/close and
seed scripts); the **default-by-category in the create route** means correct behavior even before a
toggle exists. The implementation plan will locate or add the create-job form and wire the toggle;
if none exists yet, the backend default + an explicit `outsourced` field on the API suffice for SP1.

## Relationship to the intermediate-goods stock ledger (next foundation piece)

The stock ledger is the next production-model-foundation piece after this. It tracks the shared
per-product flour stock: **produced** by in-house sieving **or** outsourced receipt, **consumed**
by SKU packing. This feature is forward-compatible with it:
- The `inventory_receive_goods` task's received-kg becomes a ledger **"received (outsourced)"**
  entry — i.e. outsourced receipts are a second *producer* into the same flour stock, **marked as
  outsourced source** (distinct from sieved-in-house entries) for traceability/reconciliation.
- The soft received-vs-target warning here is the precursor to the ledger's produced-vs-consumed
  reconciliation.

Building the ledger is its **own spec**; this feature only needs to capture the received quantity
on the task so the ledger can later ingest it. No ledger code is built here.

## Out of scope (own later specs / flagged)

- **Intermediate-goods stock ledger** — its own spec (see relationship above); for now received
  flour flows straight into packing and the received qty is captured on the receive task.
- **Vendor master / procurement ordering** — vendor is free-text on the receive form.

## Testing

No automated suite — `tsc` (both ends) + `vite build` + manual (servers via `dev.sh`):
1. **Types/build:** backend `npx tsc --noEmit`; frontend `npx tsc -b`.
2. **Create an outsourced flour job** → tasks created are receive → incoming check → packing →
   dispatch (no milling/sieving/grain-inspection); it does **not** appear in miller/siever queues.
3. **Create a spice job** with no explicit flag → defaults to outsourced → same inbound shape.
   Then create a spice job with `outsourced: false` → it runs the **full in-house milling flow**
   (workflowMap maps spice → flourWorkflow).
4. **Scheduling:** inbound tasks due ~2 working days before dispatch; a same-day dispatch clamps
   inbound to today + RUSH badge.
5. **Gating:** fail the incoming-goods check → job → `qc_hold`.
6. **Received-vs-target warning:** log received kg below `job.qty` → soft warning shows; packing
   still allowed.
7. **In-house job unchanged:** a normal flour job still gets the full 21-task flow.
