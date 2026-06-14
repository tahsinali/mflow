# Week 4 Design — Siever Flow + QM Quality Gates

**Date:** 2026-06-14
**Status:** Approved (design); implementation plan to follow
**Mockups:** `docs/week4-ui-mockups.html`
**Source requirements:** `~/mill-story/Mill-Story/operations/2026-06-12-wbs-design.md`

## Goal

Complete the production chain from the miller's output through **QC Gate 1** by giving real, data-capturing UIs to the **siever** tasks and the **QM quality** tasks, with quality checks that actually **gate** the workflow (a fail quarantines the lot). Also add the supporting machinery this surfaces: a manager-owned **product config** (with audit trail), a **"close held job"** valve, and a **test-data regime** (pilot/live mode + purge) so development data doesn't clutter the app.

## Scope

**In scope (10 task UIs + 3 sub-features):**
- QM: Grain Inspection, Flour Moisture Test, QC Gate 1
- Siever: Sieve Setup, Confirm Mesh Fitted, Pre-Run Clean, Sieve Run, Label Flour Drums, Log Choker, Post-Run Clean
- Quality gating → quarantine (`qc_hold`) on fail
- Product config (`kgPerDrum`) + audit log (manager-owned)
- "Close held job" valve (plant_manager)
- Test-data regime: pilot/live mode, `isTest` auto-stamp, in-app purge

**Fidelity = "Medium":** capture structured values + real gating, persisted to Mongo. **Deferred** (tracked, not built):
- Quarantine **disposition** (discard / treat → re-test → release, partial-lot quantities, disposal records)
- **Photo** capture on cleaning tasks (Firebase Storage)
- Per-variety grain inspection (we do one inspection per job)
- Formal CAR records, mycotoxin scheduling
- Immutable `FlourDrum` per-drum traceability (we store drum count + computed kg, not per-drum records)

## Architecture

### Frontend — form registry + primitives (Approach B)

Replace the current `isMillSetup` / `isMillingRun` conditionals in `TaskCard.tsx` with a registry:

- `frontend/src/tasks/taskForms.ts` — maps `taskType → FormComponent`. `TaskCard` looks up the component for an `in_progress` task and renders it; tasks with no entry fall back to the plain "Mark Done" button (e.g., `siever_sieve_run`).
- **Shared field primitives** in `frontend/src/tasks/fields/`: `NumberField`, `PassFailToggle`, `ChecklistField`, `ChoiceSelect`. Each is a small controlled component.
- **Bespoke form components** in `frontend/src/tasks/forms/`: `GrainInspectionForm`, `LabelDrumsForm`, `LogChokerForm` (these have logic/calcs the primitives don't cover).
- **Migrate** the existing `MillSetupForm` and the milling-run timer UI into the registry so there is one consistent pattern. (Directly-related cleanup; keeps `TaskCard` small.)

Each form receives a common interface: `{ task, onSubmit(completionData), loading }`. `onSubmit` posts to the existing `/tasks/:id/complete`.

### Backend — gating, config, lifecycle

- **Gating** lives in `completeTask` (`services/taskEngine.ts`): when a gating task completes with a failing result, set the job to `qc_hold` and **do not** unlock downstream tasks. Result is read from `completionData` (server-trusted field, see Security).
- New models: `ProductConfig`, `ConfigAuditLog`.
- New/changed routes under existing routers + a new admin router.

## Data model changes

**`ProductionJob`** (add fields):
- `isTest: boolean` (default set at creation from system mode — see Test-data regime)
- `holdReason?: string`, `heldByTask?: ObjectId`, `heldAt?: Date` (set when quarantined)
- `closedReason?: string`, `closedBy?: string`, `closedAt?: Date` (set by "close held job")
- (`status` enum already has `qc_hold` and `cancelled` — no enum change.)

**`Organization.settings`** (add fields):
- `mode: 'pilot' | 'live'` (default `'pilot'`)
- `wentLiveAt?: Date`, `wentLiveBy?: string`

**`ProductConfig`** (new): `{ orgId, productKey, kgPerDrum, updatedBy, updatedAt }`
- `productKey` = job `grainVariety` (e.g. `ragi`, `wheat`) — kg/drum is grain-density-driven. Unique per `(orgId, productKey)`.

**`ConfigAuditLog`** (new): `{ orgId, scope, key, param, oldValue, newValue, changedBy, changedAt, reason? }`
- Used for `kgPerDrum` changes and the go-live event.

## The 10 task UIs

| Task | Form | Captured into `completionData` | Gating |
|------|------|--------------------------------|--------|
| `qm_grain_inspection` | `GrainInspectionForm` (bespoke) | `{ moisture, foreignMatter, broken, liveInsects, weevilled, admixture, discoloured, bulkDensity, odour: 'normal'\|'musty', result: 'pass'\|'fail' }` | fail → quarantine |
| `qm_flour_moisture_test` | NumberField + PassFailToggle | `{ moisture, result }` | fail → quarantine |
| `qm_qc_gate_1` | ChecklistField + PassFailToggle + note | `{ checks:{...}, note, result }` | fail → quarantine |
| `siever_sieve_setup` | ChoiceSelect (mesh 23/28/40/120) | `{ meshGrade }` | — |
| `siever_confirm_mesh_fitted` | PassFailToggle (integrity) + confirm | `{ meshGrade, integrity: 'intact'\|'torn' }` | — |
| `siever_clean_sieve_pre_run` | ChecklistField | `{ checks:{...} }` | — |
| `siever_sieve_run` | none (plain Mark Done) | `{ method:'tap_done' }` | — |
| `siever_label_flour_drums` | `LabelDrumsForm` (bespoke) | `{ fullDrums, partialFraction, kgPerDrum, flourKg }` | — (blocked if config unset) |
| `siever_log_choker` | `LogChokerForm` (bespoke) | `{ chokerKg, flourKg, inputKg, yieldPct }` | — |
| `siever_clean_sieve_post_run` | ChecklistField | `{ checks:{...} }` | — |

**Grain inspection:** 8 numeric fields + odour pass/fail; **no hardcoded limits** — the QM records values and makes the overall pass/reject call manually. (WBS "live insects = 0" hard rule noted as a *deferred* auto-validation; for now it's the QM's judgment.) One inspection per job.

**Label Drums:** `flourKg = (fullDrums + partialFraction) × kgPerDrum`, where `kgPerDrum` comes from `ProductConfig` for the job's `grainVariety`. **If no config exists → the form is blocked** with: *"Weigh a full drum of <product> flour and ask your manager to configure it."*

**Log Choker:** `yieldPct = (flourKg + chokerKg) ÷ inputKg`. `flourKg` from the job's `siever_label_flour_drums` completionData; `inputKg` from the job's `miller_log_hopper_input` completionData (fetched via existing `GET /tasks/job/:jobId`). Yield below an expected range is shown as a warning (escalation to Plant Manager is deferred).

## Quality gating → quarantine

- `result` is a **uniform `'pass' | 'fail'`** across all three gating tasks (the button *labels* differ — Reject / Fail / Hold — but the stored value is the same), so the gating check is a single `result === 'fail'`.
- On completing a gating task, the server reads `completionData.result`. If `'fail'`:
  - Set `job.status = 'qc_hold'`, `holdReason`, `heldByTask`, `heldAt`.
  - **Do not** unlock dependent tasks (chain halts).
- A quarantined job is a **dead-end in V0** — disposition is deferred. To continue producing, create a new job.
- **Close held job** (plant_manager only): sets `status = 'cancelled'` + `closedReason/closedBy/closedAt`, writes a `ConfigAuditLog` entry. Gives the held job closure without the disposition workflow.

## Product config + audit (manager-owned)

- **Config screen** (plant_manager / quality_manager only): list products, edit `kgPerDrum`.
- Edit flow: change value → **"Are you sure?"** confirm → save writes `ProductConfig` and appends a `ConfigAuditLog` row (`param='kgPerDrum'`, old→new, by, at).
- Line workers cannot edit; siever is **blocked** on Label Drums when unset (Option A).
- Routes: `GET /product-config` (org), `PUT /product-config/:productKey` (manager-only).

## Test-data regime

- **System mode** on `Organization.settings.mode`, default `'pilot'`.
- At job creation, `isTest = (org.settings.mode === 'pilot')`. No per-job effort.
- **Go live** (plant_manager only): flips mode to `'live'`, stamps `wentLiveAt/By`, writes a `ConfigAuditLog` entry. From then, new jobs are `isTest:false` and protected. (This same flag is the natural gate for the deferred "don't record real HACCP data until hardened" rule.)
- **Purge test data** — in-app button, **plant_manager only**:
  - **Safety invariant:** the delete is hard-filtered to `{ isTest: true }`. Real data can never be deleted by it.
  - Cascade: delete matching `ProductionJob`s → their `Task`s (which hold all form data in `completionData`) → the RTDB timer nodes (`timers/{orgId}/{taskId}`) for those tasks. (`ProductConfig` / `ConfigAuditLog` are config, not test data — never purged.)
  - UI shows a count + "cannot be undone" confirm.
  - Routes: `GET /admin/test-data-stats`, `POST /admin/purge-test-data` (plant_manager-only).

## Security

- `orgId` from `res.locals.orgId`, `createdBy`/actor from `res.locals.uid` — never request body (existing rule).
- Role checks: config edit + go-live + purge + close-held-job all enforce `plant_manager` (config edit also allows `quality_manager`) server-side, not just UI.
- `completionData.result` is trusted for gating in V0 (the QM is the authority and the route already checks `roleRequired === role`). Note: this shares the "client-asserted value" shape from the mill-check findings; full server-authoritative validation is part of the Week 8 hardening, out of scope here.
- Opaque error codes to client (`config_update_failed`, `purge_failed`, etc.); details server-side only.
- Purge and go-live are destructive/one-way → require explicit confirm in UI and are audited.

## Error handling

- Forms disable submit while `loading`; failed submits surface a generic message and keep the form open.
- Label Drums blocked-state when config missing (not an error — a guided prompt).
- Gating failures are a normal outcome, not an error: the job moves to `qc_hold` and the worker sees confirmation.

## Testing

- `npx tsc --noEmit` on frontend + backend before every commit.
- Backend unit tests for: gating (fail → `qc_hold`, downstream stays locked; pass → unlocks), purge cascade (only `isTest` deleted; tasks/timers cascade), config audit append.
- Manual walkthrough: seed job → walk siever + QM forms → force a moisture fail → see quarantine → close held job → create new job → purge test data.

## Deferred (tracked follow-ups)

1. Quarantine disposition (discard / treat→re-test→release, partial-lot quantities, disposal records) — own feature.
2. Photo capture on cleaning tasks (Firebase Storage + the client-write security question).
3. Per-variety grain inspection + formal CAR records + mycotoxin scheduling (HACCP tier).
4. Immutable `FlourDrum` per-drum traceability.
5. Yield-out-of-range escalation to Plant Manager.
6. Server-authoritative validation of `completionData.result` (pairs with Week 8 hardening).
