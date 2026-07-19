# Quality Specs & Conformance — Design

**Date:** 2026-07-19
**Status:** Draft — awaiting review
**Project:** 1 of 2. Project 2 (client accounts + Certificates of Analysis) depends on this one and
gets its own spec.

## Problem

MFlow records quality but has no machine-readable definition of *good*.

`ProductConfig.psdSpec` is the only acceptance spec in the system. Every other reading — moisture,
ash, gluten, foreign matter, broken, live insects, weevilled, admixture, discoloured, bulk density —
is stored as a bare number next to a human pass/fail. `RawMaterial` carries no limits at all. The
numbers in the QC forms (`12.0`, `0.6`, `9.0`) are JSX placeholders, not thresholds.

Three consequences:

1. **Pass/fail is unassisted judgement.** The QM decides from memory of specs held outside the app. A
   different QM decides differently. Nothing catches an out-of-spec reading that was passed anyway.
2. **Trends are meaningless.** "Moisture is drifting" only signifies against a limit.
3. **A Certificate of Analysis cannot be issued.** A CoA is not `moisture 11.5%` — it is
   `moisture 11.5%, spec ≤ 13.0%, pass`. The client-facing artifact structurally depends on specs
   existing first. This is why that work is project 2, not part of this one.

Written specs already exist outside the app (FSSAI schedules, customer spec sheets). This project
gives them a home, applies them, and reports against them.

**Specs are per product/material only.** There is no per-client variation — every customer receives
goods certified against the same house standard. This was decided explicitly; a per-client override
layer is *not* in scope and should not be speculatively accommodated.

## Governing rule: deny-by-default at the org boundary

Anything that may one day cross from staff to a client or the public is **allowlisted, never
blocklisted**, and **derived, never raw**. This rule is stated once here and applies everywhere:

- **Flag taxonomy** — external surfaces resolve flags through a registry. An unregistered flag type
  is internal. `SystemFlag.type` is a free string with no enum (`models/SystemFlag.ts:8`), so a
  blocklist would leak the first time anyone adds a type and forgets the external projection exists.
- **Free text never crosses.** External views render summaries built from structured fields, never
  `SystemFlag.message`, `Task.completionData` notes, or staff names. A quality hold reads as
  *"Quality hold — raised 14 Jul 2026, released after re-inspection 15 Jul 2026"*, generated from
  dates and status. If the QM ever needs to say something specific to a customer about a batch, that
  is a deliberate `publicNote` written knowing who reads it — defined and built in **project 2**, not
  here, and never a repurposed internal message.
- **Routes** (project 2) — client tokens reach a dedicated namespace and are rejected everywhere else.

The failure mode becomes "we forgot to show something", which is recoverable. Not "we leaked
something", which is not.

## Scope

**In:**
- `QualitySpec` model + editor page (the config table Vedika fills)
- A shared evaluator: reading + spec → in / out / no-spec
- Inline conformance in the two QC forms that take scalar readings
- Quality Dashboard — conformance and drift for QM and plant manager
- Flag taxonomy registry (built here, consumed externally in project 2)
- Move Held Jobs from Production to Quality in the nav

**Out:**
- Client accounts, portal routes, CoAs — project 2
- Public batch-code lookup page — **parked**, see Deferred below
- Vendor-facing anything — no established need
- Folding Compliance into Quality — it is facility condition, not product conformance; it stays its
  own section
- Migrating `psdSpec` into the new table — see Non-goals

## Non-goals worth stating

**`psdSpec` stays where it is.** It has a genuinely different shape: six mesh fractions plus a
4-of-6 pass rule (`constants/psd.ts`, `psdFields.ts:52`). Decomposing it into six independent
min/max rows would destroy the 4-of-6 semantics. The registry covers **scalar** parameters; PSD keeps
its own home and evaluator. This is a deliberate inconsistency — the alternative is worse.

**Enforcement is advisory, not blocking.** Out-of-spec shows red and requires a justification note to
pass; it does not auto-fail the gate. Limits are being typed in for the first time and some will be
wrong. A period where the system disagrees and records the override is the correct first state.
Tightening to a hard block later is a one-line change.

## Data model

### `QualitySpec` — new, `backend/src/models/QualitySpec.ts`

| Field | Type | Notes |
|---|---|---|
| `orgId` | String, indexed | |
| `stage` | enum `grain_inspection` \| `intermediate_goods` | which check the limit applies at |
| `subjectType` | enum `raw_material` \| `product` | |
| `subjectRef` | String | `RawMaterial._id` for grain, `productKey` (grainVariety) for flour |
| `parameter` | String | key from the parameter registry below |
| `min` | Number, optional | |
| `max` | Number, optional | |
| `active` | Boolean, default true | soft-disable without losing history |
| `updatedBy` / `updatedByName` / timestamps | | who set the limit — this is audit evidence |

Unique index `{ orgId, stage, subjectRef, parameter }`.

At least one of `min`/`max` must be present. Both present ⇒ inclusive range. Live insects is the
natural `max: 0` case.

### Parameter registry — `backend/src/constants/qualityParameters.ts`

A constant, not data: `key → { label, unit, stages[] }`. Keys mirror the existing
`completionData` field names exactly so the evaluator needs no mapping layer.

- **Grain inspection:** `moisture` %, `foreignMatter` %, `broken` %, `liveInsects` count,
  `weevilled` %, `admixture` %, `discoloured` %, `bulkDensity` kg/L
- **Intermediate goods:** `moisture` %, `ash` %, `gluten` %

Adding a parameter later is a constant edit plus a row — no schema change.

### Flag taxonomy — `backend/src/constants/flagTaxonomy.ts`

`type → { class: 'quality' | 'operations', external: boolean }`, with an explicit
`UNCLASSIFIED_DEFAULT = { class: 'operations', external: false }`.

Quality + external: `qc_hold`, `compliance_fail`, `traceability_gap`.
Operations + internal: `dispatch_overdue`, `stock_discrepancy`, `completion_variance`,
`fg_dispatch_no_stock`, `low_stock`, `rush_po`, `new_sku`, and everything else.

A test asserts every type emitted anywhere in the codebase appears in the registry, so adding an
unclassified type fails CI rather than silently defaulting in production.

## Evaluator — `backend/src/services/qualitySpec.ts`

```
evaluateReading(spec, value) → 'in' | 'out' | 'no_spec'
evaluateReadings(specs, completionData) → { results, outOfSpec[], hasSpecs }
```

Pure and synchronous, no DB access — takes specs already loaded. Shared verbatim by the forms (via a
lookup endpoint), the dashboard, and project 2's CoA renderer, so the three can never disagree about
whether a batch conformed.

`GET /api/quality/specs?stage=&subjectRef=` returns the applicable specs for a form to render against.

## Form integration

Both forms show, per reading: the limit, and the value in red when out of spec.

- `MoistureForm.tsx` (Intermediate Goods Quality Check) — moisture, ash, gluten
- `GrainInspectionForm.tsx` — the eight grain parameters

Passing overall with any reading out of spec requires a justification note. This **generalises the
pattern already in `MoistureForm`** (`overrodeFailingChecks`, `MoistureForm.tsx:37`) rather than
inventing one: the flag becomes `overrodeOutOfSpec` and the note is stored alongside. Out-of-spec
readings and the override note are written into `completionData` so the record is self-contained and
survives a later spec change — a batch is judged against the limits in force when it was made.

## Quality section

| Item | Path | Roles | Notes |
|---|---|---|---|
| Quality Dashboard | `/quality` | QM, plant, ops | Replaces the dead `<Navigate to="/tasks">` placeholder (`App.tsx:83`) |
| Quality Specs | `/quality/specs` | QM, plant | The config table |
| Held Jobs | `/jobs/held` | QM, plant, ops | **Moved** from Production — a `qc_hold` queue is a quality queue |
| Traceability | `/trace` | QM, plant, ops, supervisor | Unchanged |

**Dashboard contents**, in priority order:

1. **Out-of-spec incidents** — readings passed despite being out of spec, with the override note and
   who wrote it. The single highest-value view: where recorded quality and actual quality diverge.
2. **Conformance rate** — % of readings in spec, by product, over a selectable window (reuse the
   Daily Review / throughput window control rather than inventing a third date picker).
3. **Drift by vendor** — grain parameters joined to `GrainLot.vendorId`. Answers "is this supplier
   getting worse", which no current view can.
4. **Open quality flags** — filtered through the taxonomy to `class: 'quality'`.

Money stays out of all of it — no ₹ anywhere on these pages, consistent with the analyst/₹-gating
convention.

## Rollout

Specs start empty. `evaluateReading` returns `no_spec` for anything without a limit, and the forms
render exactly as they do today. Vedika fills the table incrementally; each row starts improving
things the moment it is saved. No migration, no backfill, no flag day.

Existing completed inspections are unaffected — they carry no conformance verdict, and the dashboard
reports only on records created after a spec existed for that parameter.

## Testing

- **Evaluator unit tests** — min-only, max-only, both, boundary values (inclusive), `max: 0` for live
  insects, missing value, no spec.
- **Route contract** — `/api/quality/specs` role gating; spec CRUD rejects a row with neither min nor
  max; duplicate `(stage, subjectRef, parameter)` rejected.
- **Override path** — passing with an out-of-spec reading without a note is rejected server-side, not
  only in the form (mirrors the `sensory_notes_required` guard at `routes/tasks.ts:246`).
- **Taxonomy completeness** — every `emitFlag` type in the codebase is registered.
- **Historical integrity** — changing a spec does not retroactively alter a stored verdict.

## Deferred

**Public batch-code lookup page.** Parked at the user's request. One finding must not be
rediscovered: batch codes are deterministic and tiny — `millStoryBatchCode` is a 3-letter product
code + day + month-letter + last digit of year (`services/batchCode.ts:39`), giving roughly 5,500
codes for a year across ~15 products. A type-in-the-code page is **inherently enumerable**, and
best-before cannot serve as a second factor because it is derived from the packing date already
encoded in the code. The design constraint is therefore "assume the entire table is scraped and make
that boring": no client names, quantities, staff names, vendor names, or internal flags. Rate
limiting is required and MFlow has none today.

**Per-client spec overrides.** Explicitly rejected — one house standard for everyone.

**Hard blocking on out-of-spec.** Revisit once limits have been in use long enough to trust.
