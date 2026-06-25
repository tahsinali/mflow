# Stock Shortage Alarms & Capacity-Driven Completion — Design

**Date:** 2026-06-25
**Status:** Approved (brainstorm), pending implementation
**Author:** Tahsin + Claude

## Problem

The software is meant to give inventory visibility, yet today nothing automatically warns when stock runs short, and nothing stops the floor from packing against material it doesn't have. Across all three inventory types (raw grain, intermediate flour, packing materials) we found:

- **Stock pages**: passive status colors only (raw materials don't even have a shortfall projection). No persisted alarm is ever emitted automatically — the only `low_stock` flag is raised by a human clicking a manual "flag low" button (packing only).
- **Jobs workflow**: consumption deducts blindly with no availability check. On-hand goes negative silently. A job can be marked done having packed 0 of N required units.

The real-world pain: **packers regularly don't have the materials to finish a job.** Procuring ahead reduces this but won't eliminate it, so we need both an upstream procurement alarm and a floor-level safety net.

## Goals

1. **Automatic procurement alarm (A)** — replace the manual "running short" button with a sweep that raises/clears `low_stock` alarms for raw, intermediate, and packing inventory, on both reactive (reorder threshold) and projected (committed demand) shortage.
2. **Capacity-driven completion (B)** — at packing steps, the completion control reflects how many units can actually be made: Fully Complete / Partially Complete / blocked-at-zero. A job can never be marked done with 0 of N units.
3. **Yield config** — a per-variety extraction/yield rate that both gates raw-grain availability and tells the miller how much grain to load.
4. **Keep the floor page clean** — blocked (0-capacity) tasks leave the active lane into a collapsed "Waiting on materials" section; long-term, PO expiry ages out unfinished jobs while preserving fulfillment data.

## Revision (2026-06-25, post-build) — tally-driven completion

After grounding in the real `FillForm` flow, the completion model was refined (supersedes the "stays open / incremental" model below):

- Packers log counts via `/pack-tally` (bulk, usually at the end). On completion the **job advances** with whatever was tallied — partial does **not** keep the task open.
- Completion is **tally-vs-target**: `tally = target` → Fully Complete (no alarm); `0 < tally < target` → Partially Complete (advances) + **under-variance alarm**; `tally > target` → advances + **over-variance alarm**; `tally = 0` with no capacity → blocked (409).
- The variance alarm (`completion_variance` SystemFlag, audience = full management chain) is **packing-scoped** here. The user wants this universally across **all** task types — that is a **separate spec** (each task type needs a defined required + actual first).
- Alarm audiences: `low_stock`, `task_blocked`, `completion_variance` all notify `inventory_manager + supervisor + ops_manager + plant_manager`.

## Non-goals (explicit)

- **Universal completion-variance alarm across all task types** — separate spec (this project does the packing fill/code steps only).
- **Partial dispatch / job-splitting.** Partial completion advances the job; the unfilled remainder is a recorded fulfilment gap (+ alarm), not separate downstream work. No backorders, no partial challans/invoices.
- **PO-fulfillment analytics report** (ordered vs shipped %). The data is preserved (see PO expiry below); the report itself is a separate future spec.
- **Milling completion gate.** Milling is continuous kg, not discrete units, so "0 of N" doesn't apply. Milling gets the yield-based load hint + the procurement alarm only — no completion gate.
- **Consumable gating.** Consumables remain manual-flag-only, as today.
- **Persisted block state on tasks.** The block is purely derived from live stock; only `SystemFlag`s persist.

## Architecture

Everything rests on one new primitive, **`services/availability.ts`** — the single source of truth for on-hand-vs-required. It composes the existing on-hand derivations (`computeOnHand` for packing, `computeStock` for flour-by-variety, lot-remaining for raw grain) and adds the *required* side. Two entry points:

- `evaluateTask(job, taskType)` → `{ maxUnits, remaining, shortages: [{ kind, refId, name, required, onHand, deficit }] }` — used by the **completion gate (B)**.
- `scanInventory(orgId)` → per material/variety `{ reactiveShort, projectedShort, onHand, ... }` — used by the **procurement sweep (A)**.

### Required-quantity formulas (live in `availability.ts`, unit-tested)

| Consumption | Required |
|---|---|
| packing material at a step | BOM `qtyPerUnit × targetUnits` (per material that step consumes) |
| intermediate flour at fill | `targetUnits × packSizeGrams / 1000` kg of the job's variety |
| raw grain at milling | `flourTarget × (1 + (1 − yieldPct))` kg of the variety (markup form; 0.92 → ×1.08) |

`maxUnits` (capacity) = the binding constraint across a step's required inputs:
`min over each required material of floor(onHand ÷ qtyPerUnit)`, and for the fill step also bounded by `floor(flourOnHandKg ÷ packSizeKg)`.

## B — Capacity-driven completion gate

### Gate points (only what each step consumes)

| Gated task | Checks |
|---|---|
| `packer_code_all_pouches` | front_label, back_label, printed_pouch (BOM × units) |
| `packer_fill_pouches` | blank_pouch (BOM × units) **+** intermediate flour (variety) |

(`miller_milling` is **not** gated — load hint + alarm only. Seal/carton/consumable steps consume nothing tracked.)

### Completion control (replaces today's single "Mark Done")

Computed live from `evaluateTask` on every task-list read, and re-validated server-side at the complete route:

| Capacity vs remaining target | Control | Effect |
|---|---|---|
| `maxUnits ≥ remaining` | **Fully Complete** | finalize → advances downstream |
| `0 < maxUnits < remaining` | **Partially Complete** | record units packed (≤ maxUnits); task stays open with remainder |
| `maxUnits = 0` | disabled | no completion possible; task moves to "Waiting on materials"; supervisor alarmed |

### Lifecycle (live-derived, self-healing)

- The fill/code steps become **incremental**: a partial records units (PackTally already accumulates) and the task stays open showing `packed / target`. When materials arrive, the same task is picked back up; when cumulative `packed = target`, **Fully Complete** finalizes and advances the job.
- The block (0-capacity) is **not** a persisted task status. It's recomputed each read, so adding stock auto-unblocks on the next poll. (Note: the `'blocked'` value already in the Task status enum is used by PO-expiry only; this feature does not set it.)
- **Server enforcement** lives at `POST /tasks/:id/complete` (mirrors the existing `skillGateError` precedent): reject a "full" completion that exceeds capacity, allow partial up to `maxUnits`, reject any completion at `maxUnits = 0`. Opaque error code (`task_blocked_insufficient_material`).

### Supervisor alarm — `task_blocked` SystemFlag

- Raised once per blocked task, deduped by `payload.taskId`. Payload: `jobId, shortId, taskType, role, shortages:[{kind,name,required,onHand,deficit}]`. Message e.g. *"Packer blocked — NOICE Sharbati needs 800 × 1kg pouch (have 200)."*
- Audience: `supervisor` (+ `plant_manager` visibility).
- **Auto-resolves**: when `evaluateTask` for that task returns `maxUnits > 0`, the open flag flips to `resolved`. Supervisor never clicks the task — they fix stock (GRN/vendor-invoice ingest or stock adjustment, both already exist) and it clears itself.
- Emission/resolution runs during the task-list evaluation (the packer queue polls regularly), so it fires without anyone staring at it.

## A — Procurement sweep

A new sweep step, reusing the existing daily `runSweep` plus a `CRON_SECRET`-guarded endpoint for Cloud Scheduler (same pattern as PO-expiry / watchtower). Calls `availability.scanInventory(orgId)` over every active packing material, raw material, and intermediate variety:

- **short by either reason** — on-hand ≤ amber/red reorder level **or** committed upcoming-job demand within the horizon > on-hand → upsert **one** open `low_stock` `SystemFlag`, deduped by `payload.materialId` / `payload.variety`, carrying reason(s) + numbers. Audience: `inventory_manager` + `plant_manager`.
- **no longer short** → auto-resolve the open flag.

This automates today's manual "running short" action. The manual `flag-low` button stays as a human override (lets staff escalate before the system notices), but the sweep owns the automatic case.

## Config — `ProductConfig.yieldPct`

- New field `yieldPct: { type: Number, default: 0.92 }`, editable on the Product Config page (plant/ops manager, same roles as `kgPerDrum`).
- Drives raw-grain `required` (above) and a **load hint** on the miller's task: *"Load ~1080 kg grain for 1000 kg flour (92% yield)."*

## Ghost cards & PO expiry (cleanup)

Two layers keep the page clean; the long-term layer already exists:

- **Short-term (new):** a 0-capacity blocked task drops out of the active lane into a collapsed **"⏳ Waiting on materials (N)"** section. Live-derived, so it rises back into the active lane the instant stock is sufficient. Consistent with the existing reserved-slot ribbon pattern (better than pinning to top).
- **Long-term (existing — `services/poExpiry.ts`):** `sweepExpiredPos()` already flips unfinished jobs + their open tasks to `status: 'expired'` when a PO passes `poExpiryDate`, removing them from active queues (which filter out `'expired'`). It **does not delete** — `packedUnits / targetUnits / packedTotalKg` are frozen on the job and `statusBeforeExpiry` is saved (`reopenPo` can restore). So a never-fulfilled partial ages out automatically while its fulfillment numbers are preserved for the future report. No change required here beyond ensuring partial completion writes honest numbers (it does).

## UI touchpoints

- **TaskQueue / TaskCard**: capacity-aware completion control; in-progress partials show `packed / target`; collapsed "Waiting on materials (N)" section.
- **Live Alarms (FlagsPage)**: already renders `SystemFlag`s by audience role — `task_blocked` (→ supervisor) and `low_stock` (→ inventory/plant) appear with no new UI work.
- **Product Config page**: `yieldPct` field.
- **Miller task**: load hint string.

## Data model changes

- `ProductConfig`: add `yieldPct` (Number, default 0.92).
- `SystemFlag`: new `type` value `task_blocked` (schema unchanged — type is a free string with enum; add to enum). `low_stock` already exists.
- No other schema changes. No new collection. Block state is derived.

## Testing

- **Unit (`availability`)**: the three required formulas; `maxUnits` binding-constraint math (multiple materials, flour bound); partial accumulation toward target; `scanInventory` reactive + projected detection; yield markup math.
- **Route-contract (L2, supertest harness)**:
  - `complete` rejects full completion beyond capacity; allows partial up to `maxUnits`; rejects completion at 0 capacity (`task_blocked_insufficient_material`).
  - partial completion accumulates `packedUnits` across calls; `Fully Complete` only succeeds at `packed = target`.
  - sweep raises a `low_stock` flag when short and resolves it when restocked (mutation-verified).
  - task-list read raises/resolves `task_blocked`; dedup holds across polls.
  - role/auth gates on the sweep endpoint (CRON_SECRET) and config write.
- Follow existing patterns: `mongodb-memory-server`, factories, `as()/anon()/expectDenied` seam.

## Rollout

- Backend-only behavior is additive; no migration needed (`yieldPct` defaults on read; existing configs get 0.92).
- Build on a feature branch; do not deploy to prod (`millstory-bangalore`) without explicit sign-off and browser testing — deploy ships the whole working tree.
