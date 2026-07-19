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
- **Staff-written notes never cross. No exceptions.** This is an absolute rule, not a default:
  `SystemFlag.message`, `Task.completionData` notes, sensory notes, override justifications, and
  compliance log notes are internal only. They must not appear on client or public pages, in
  client-facing PDFs, or in any context assembled for Mili (project 3). External views render
  summaries built from **structured fields** — a quality hold reads as *"Quality hold — raised
  14 Jul 2026, released after re-inspection 15 Jul 2026"*, generated from dates and status.
- **The only prose a customer sees is written for customers.** A deliberate `publicNote`, authored
  knowing the audience, defined and built in **project 2**. Never a repurposed internal message.
  - **Consequence to handle:** the override justification is a staff note, so a batch released out of
    spec would otherwise show a customer *"ash 0.81%, spec max 0.70%"* with no explanation — which
    reads worse than the truth. **An override on a batch that reaches a customer requires a
    customer-facing `publicNote`**; the internal justification stays internal. This also creates
    useful friction: routinely releasing out of spec means routinely writing a customer explanation,
    which is exactly when to question whether the spec is set correctly.
- **Routes** (project 2) — client tokens reach a dedicated namespace and are rejected everywhere else.

The failure mode becomes "we forgot to show something", which is recoverable. Not "we leaked
something", which is not.

## Scope

**In:**
- `QualitySpec` model + editor page (the config table Vedika fills)
- A shared evaluator: reading + spec → in / out / no-spec
- Inline conformance in the two QC forms that take scalar readings
- Quality Dashboard — batch carousel, quality-team performance, conformance and drift
- Mill-environment (compliance) section in the traceability report, with photos
- `ChipCarousel` extracted from Daily Review and shared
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

**Milling temperature stays an observation.** It is already in traceability — the *Mill Conditions*
section in both the PDF (`tracePdf.ts:118`) and the web trace (`TracePage.tsx:393`), sourced from
`MillRun.inRunChecks[].temperature` (a required field). Bringing it into the spec system was
considered and **rejected**: it would need a third `milling` stage plus an evaluator path reading
`MillRun` instead of `Task.completionData` (many readings per run, not one per task), and a rule for
whether a run fails on one hot reading or a sustained pattern. Recorded so it isn't re-proposed;
revisit only if hot-milling becomes an actual observed problem.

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

### Seeding defaults — copy from a reviewed product

**No invented limits.** MFlow ships **no** default numbers: every default traces back to a value a
human typed. The first product Vedika fills is entered from her spec sheets; each subsequent product
is **pre-filled by copying an already-reviewed product**, then corrected.

The picker defaults to the **most recently reviewed subject of the same `subjectType`** (grain
materials and finished products have disjoint parameter sets, so copying across them is meaningless).
With only one prior product this is simply "copy the first one"; with ten it copies the nearest
neighbour instead of whatever happened to be entered first — which matters because starting with an
atypical product (e.g. 2X Protein Atta's gluten spec) would otherwise poison every later prefill.

Copied rows arrive as `needsReview: true` and carry their provenance: the editor shows
`default — copied from Sharbati Atta`, not a bare `default`. Unreviewed rows are **not applied** —
`evaluateReading` returns `no_spec` for them and the forms behave exactly as they do today.

There is deliberately **no "accept all defaults"** control. It would be the obvious convenience and it
would defeat per-parameter review in one tap.

### Parameter registry — `backend/src/constants/qualityParameters.ts`

A constant, not data: `key → { label, unit, stages[], publicLabel, plainMeaning }`. Keys mirror the
existing `completionData` field names exactly so the evaluator needs no mapping layer.

**Customer-facing wording** (`publicLabel`, `plainMeaning`) is drafted in the constant and **editable
by the QM**; edits are stored per-parameter in a small `QualityParameterWording` model
(`{orgId, parameter, publicLabel, plainMeaning, updatedBy}`), falling back to the constant when
absent. It is per-parameter, not per-product, so it does not belong on `QualitySpec`.

**Hard rule for this copy:** describe *what is measured*, never what it does for the eater. "Ash
measures how much of the outer grain layers remain" is a factual description; "higher ash is more
nutritious" is a health claim, and health claims are regulated. Applies to anything Mili says too.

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

1. **Batch carousel** — see below. The primary browsing surface.
2. **Quality team performance** — see below.
3. **Out-of-spec incidents** — readings passed despite being out of spec, with the override note and
   who wrote it. Where recorded quality and actual quality diverge.
4. **Conformance rate** — % of readings in spec, by product, over a selectable window (reuse the
   Daily Review / throughput window control rather than inventing a third date picker).
5. **Drift by vendor** — **every** grain parameter joined to `GrainLot.vendorId`, not moisture alone:
   moisture, foreign matter, broken, live insects, weevilled, admixture, discoloured, bulk density.
   Per vendor: average, trend, in-spec count, rejections. Answers "is this supplier getting worse",
   which no current view can.
6. **Open quality flags** — filtered through the taxonomy to `class: 'quality'`.

Money stays out of all of it — no ₹ anywhere on these pages, consistent with the analyst/₹-gating
convention.

### Batch carousel

A browsing interface, not an auto-rotating display. It follows the sales-order carousel on the Daily
Review page (`dailyreview/sections/ProductionProgress.tsx:424`): a horizontally scrollable chip strip
with prev/next arrows, the active chip auto-centred via `scrollIntoView`, and a detail panel below.

**Chips = sales orders**, plus an "All" chip — the same axis as the Daily Review carousel, so the two
pages read the same way. The purpose is to see the whole order book through a quality lens: what we
have orders for, and where each stands on quality.

**Panel** = that SO's quality state, with its **batches nested inside**. The SO header carries the
roll-up — batches complete, any out of spec, anything held.

**Each batch shows its five checkpoints in production order, not one flat reading set.** A batch does
not have a single quality result; it passes distinct gates, each with its own verdict, performer,
timestamp and readings:

| # | Checkpoint | Task type | Performed by |
|---|---|---|---|
| 1 | Grain inspection | `qm_grain_inspection` | quality_manager |
| 2 | Trial PSD (advisory) | `qm_trial_psd_check` | quality_manager |
| 3 | Sieve run (in-process) | `siever_sieve_run` | siever |
| 4 | Intermediate goods — the pre-packing gate | `qm_flour_moisture_test` | quality_manager |
| 5 | QC gate (incl. metal detection CCP) | `qm_qc_gate_2` | quality_manager |

Flattening these loses exactly what an auditor traces, and would describe the same batch differently
from the trace report's Quality Control Records page — the two must agree. A clean batch collapses to
a row of ticks; a batch with an override or a hold expands to per-checkpoint detail. Overrides are
attributed to the checkpoint they occurred at, and their justification is marked **internal only**
(see the staff-notes rule).

Repack and outsourced graphs have different checkpoint sets (`qm_incoming_goods_check` replaces 1 and
4) — the panel renders whatever checkpoints that job's graph actually contains rather than assuming
the flour sequence.

### Grain lots — inspection status

Lot-level inspection is a **separate check on a separate clock** (condition at receipt, not at
consumption — see the two-checks design), so it does not nest under a sales order. It gets its own
list: every active lot with lot ID, material, vendor, received date, quantity, the recorded moisture
and foreign-matter readings, inspector, and status (awaiting / released / rejected), with the tagged
evidence photos.

**Awaiting-inspection lots are surfaced with their age.** Uninspected grain is not on-hand and cannot
be milled, so a lot sitting uninspected is blocked production, not administrative debt — the view
leads with that rather than burying it in a status column.

**Overlap with Raw Materials Stock is deliberate but bounded.** That page is stock-shaped (on-hand,
remaining, adjustments) and owns the release action; this view is inspection-shaped (what was
measured, by whom, how long it has waited). The QM already holds rights on the quarantine route
(`INV_ROLES + quality_manager`), so the action can be offered here too — but the two views must read
from the same source and must not diverge in what they report.

An SO with several jobs (including makeup children) shows them all; batch is the unit of quality
evidence, SO is the unit of browsing.

**Targeted refactor:** the existing carousel is ~70 lines of inline-styled JSX bound to Daily Review's
own CSS variables (`--dr-card`, `--dr-line`, in `dailyreview/theme.css`). Rather than copy it, extract
a shared `ChipCarousel` component taking chips + an active index + a render prop for the panel, and
have Daily Review adopt it. Two consumers justify the extraction; a third copy later would not.

### Quality team performance

Answers one question: **is the quality team doing everything expected of them, on time?** Completeness
and timeliness, not throughput.

| Metric | Definition |
|---|---|
| Expected | QC tasks that became `ready` in the window |
| Completed | of those, now `done` |
| Pending | still open |
| Overdue | open past their expected duration |
| On-time rate | completed within expected duration ÷ completed |
| Time-to-start | median wait from `ready` to `in_progress` — flour waiting on a gate |
| Hold turnaround | median `qc_hold` raised → released |
| Override rate | out-of-spec readings passed with justification ÷ readings with a spec |

Per-person and team-total, over the shared window control. QC task types come from
`QC_TEST_TASK_TYPES` (`services/qcDigest.ts:8`) plus the gating types.

**Built on the existing productivity machinery** — `services/durations.ts`, `/watchtower/durations`
(Expected Task Rates), `/watchtower/rates`, and `services/workHistory.ts` — scoped to QC task types.
It must not become a second system computing "who did what"; two such systems will drift.

## Mill environment in the traceability report

A new section in the trace report (web + PDF) describing the state of the mill while the batch was
produced. Nothing in MFlow answers this today, and it is exactly what an auditor asks.

**Window:** first task started → last task completed on the job. Printed on the report, because
"during production" is otherwise arguable.

**What is pulled, per compliance type** (maintenance, hygiene, pest):

1. **Every** log completed within the window. **No cap.** A long list is acceptable and expected —
   completeness beats brevity in an audit document.
2. **Plus the most recent log before the window opened.** This is what makes the section always
   informative: pest control runs weekly, so a batch made on a Thursday shows "last pest control 6
   days before production started" rather than an empty section. It is labelled distinctly as prior
   context, not as activity during the batch.

**Photos included**, reusing the PDF image pipeline — `services/tracePhotos.ts` fetches the bytes up
front and `photoGrid` in `services/tracePdf.ts` renders the contact sheet. `ComplianceLog` already
stores photos as `{ url, uploadedAt, by }` (`models/ComplianceLog.ts:8`).

### Removing the photo ceiling (prerequisite)

`MAX_PHOTOS = 40` in `tracePhotos.ts` cannot simply be deleted. Photos are fetched in parallel and
**every buffer is held in memory simultaneously** before rendering, at up to `MAX_BYTES = 4MB` each.
The Cloud Run container is **512Mi** (verified 2026-07-19). Forty photos is ~160MB worst case —
already tight beside Node, Mongoose and the PDF buffer. Beyond that the container OOMs, and a Cloud
Run OOM kills every in-flight request on that instance, not just the report.

The waste is that full-resolution phone JPEGs are embedded and then drawn into a **92pt square**
(`THUMB`). Fix the cause:

1. **Downscale at fetch** — resize to **~600px** on the long edge before embedding (`sharp`). ~60KB per
   photo instead of ~4MB; 200 photos ≈ 12MB total. Also shrinks the PDF from potentially 100MB+ to
   low-tens-of-MB, which matters because an audit report has to be emailable and openable on a phone.
   **600px, not 300px:** thumbnails render at `THUMB = 184pt` ≈ 2.5 inches, so a 300px source visibly
   softens in print. Keep the downscale target ≥ 3× the render width in points.
2. **Then** raise `MAX_PHOTOS` to a high sanity bound (not zero — an unbounded loop should still not
   be able to hang a request), and drop `MAX_BYTES` to match the new pipeline.
3. **Bump Cloud Run to 1Gi** as cheap insurance.

Only after that is the compliance section's "no cap" requirement actually safe.

**Known, not fixed here:** photos are re-fetched from Storage on every render, so a large report means
that many HTTPS round-trips per download. Acceptable at current volumes; revisit with a cache if
report generation becomes slow.

**Failed compliance logs are shown, not hidden.** `compliance_fail` is classified quality + external
in the taxonomy, consistent with clients seeing quality events and their resolutions.

This section is internal-facing in project 1 (it lands in the existing trace report) and is reused by
project 2's client-facing artifacts.

## Phasing

Project 1 is too large for a single implementation pass. Three phases, each shippable on its own:

**Phase A — specs and conformance (the backbone).** `QualitySpec` model, editor page, evaluator, form
integration, override capture. Delivers value the day Vedika fills the first row, and every later
phase reads the data it produces. Nothing else can start meaningfully before this.

**Phase B — Quality section and dashboard.** `ChipCarousel` extraction, batch carousel, team
performance, conformance and drift panels, flag taxonomy, Held Jobs nav move. Consumes Phase A's data;
the conformance and override panels are empty without it.

**Phase C — mill environment in the trace report.** *Independent of A and B* — it needs only
`ComplianceLog` and the job's task timestamps, both of which exist today. It can ship first, or in
parallel, if the trace report matters more urgently than the dashboard. Its first step is the photo
downscaling work above, which is a prerequisite, not an optimisation.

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
- **Compliance window** — a log completed one minute before the window opens is prior context, not
  in-window; a job with no in-window activity still renders the prior-context rows; a job whose tasks
  never started degrades gracefully rather than throwing.
- **Team performance** — a task that was never `ready` in the window is excluded from Expected;
  on-time rate with zero completions does not divide by zero.

## Deferred

**Public batch-code lookup page.** Parked as a *page*, but the constraint is now live work — see
"Mili" below. Batch codes are deterministic and tiny: `millStoryBatchCode` is a 3-letter product code
+ day + month-letter + last digit of year (`services/batchCode.ts:39`), giving roughly 5,500 codes for
a year across ~15 products. Any batch-code lookup is **inherently enumerable**, and best-before cannot
serve as a second factor because it is derived from the packing date already encoded in the code. The
design constraint is therefore "assume the entire table is scraped and make that boring": no client
names, quantities, staff names, vendor names, or internal flags. Rate limiting is required and MFlow
has none today.

**Mili — customer-facing assistant (project 3).** Depends on this project's specs and project 2's
projection layer. Recorded here so the constraints aren't rediscovered:

- **Answering batch questions for customers *is* the public batch-code lookup**, conversationally.
  Everything in the paragraph above applies unchanged, including rate limiting.
- **Grounded, never generative, on records.** Mili must resolve an actual batch code before answering
  anything about a specific product a customer bought or consumed, must answer only from the sanitized
  projection, must cite the batch, and must say "no record" rather than infer. A confidently wrong
  answer about whether a batch was metal-detected is a false food-safety claim in writing.
- **The projection layer is the security boundary.** Mili's retrieval tools return only
  audience-scoped projections — never raw collections — so it structurally cannot leak what it never
  sees. Prompts are not a security boundary. This also neutralises prompt injection via staff-written
  notes, since those never enter its context (see the staff-notes rule above).
- **Four answer domains, two sources.** Records (batch-keyed, from projections); product knowledge
  (allergens, gluten, storage, shelf life, milling method); company facts (FSSAI licence,
  certifications, where to buy); and **complaint intake**. The middle two are *curated, human-approved
  content* — not inference — reviewed like the plain-language parameter descriptions.
- **Complaint intake is the feature that earns its keep.** A customer reporting a problem with a batch
  code should create a real MFlow record linked to that production run, raising a quality flag to the
  QM. Customer complaints are a food-safety input that must be handled anyway and today arrive by
  phone; this attaches them to the exact batch and makes them traceable.
- **Two modes, one engine.** Anonymous consumers get batch lookup + knowledge + complaints.
  Authenticated clients (project 2) additionally get their orders, dispatches, CoAs, and quality
  history, scoped by GSTIN.
- **Rollout:** closed beta with internal testing before any public exposure.

The SDK is already a dependency and is used by six services (`poParse`, `grnParse`,
`vendorInvoiceParse`, `skuDetermination`, `rawMaterialDetermination`, `poMonitor`), so this is a new
surface on existing plumbing rather than a new integration.

**Per-client spec overrides.** Explicitly rejected — one house standard for everyone.

**Hard blocking on out-of-spec.** Revisit once limits have been in use long enough to trust.
