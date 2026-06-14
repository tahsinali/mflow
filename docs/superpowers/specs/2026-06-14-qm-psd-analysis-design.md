# QM Bookend PSD Analysis — Design

**Date:** 2026-06-14
**Status:** Approved (design); implementation plan to follow
**Scope:** Sub-project #1 of a two-part PSD/temperature monitoring effort. This spec
covers the **Quality Manager's full particle-size-distribution (PSD) analysis** at the
**beginning** and **end** of a run. The **miller's in-run periodic simple PSD
(normal/fine/coarse) and the temperature/PSD remedy→corrected flow** are a separate
spec (#2) and are explicitly out of scope here.
**Related:** `2026-06-14-week4-siever-qm-design.md` (the QC gating + ProductConfig this builds on).

## Goal

Let the Quality Manager record a structured PSD sieve analysis at two checkpoints in the
flour workflow, auto-evaluate it against a per-product spec, and feed the result into the
existing quality gating — so out-of-spec flour is caught objectively rather than by ad-hoc
judgement.

## Checkpoints (workflow placement)

| Checkpoint | Task | Role | Gating? |
|------------|------|------|---------|
| **Beginning** | `qm_trial_psd_check` (#6, "Trial PSD Check") — already exists, currently an empty mark-done task | quality_manager | **No** — record + warn, run proceeds |
| **End** | `qm_qc_gate_1` (#18) — fold the PSD table into the existing gate | quality_manager | **Yes** — a failing overall result sets the job to `qc_hold` (existing behavior) |

No new workflow tasks and no change to `flour.ts` ordering. The beginning check upgrades an
existing empty task; the end check enriches the existing gate form.

## The PSD measurement

Six fraction fields, each with a per-product spec range (seeded defaults shown):

| Field | Key | Default spec |
|-------|-----|--------------|
| 425 µm (% retained) | `m425` | < 0.1% (0–0.1) |
| 300 µm (% retained) | `m300` | 0.4–1% |
| 212 µm (% retained) | `m212` | 6–9% |
| 150 µm (% retained) | `m150` | 10–12% |
| 118 µm (% retained) | `m118` | 12–15% |
| Passed through 118 µm (%) | `passedThrough` | 65–70% |

Plus a derived **Total Recovery** = sum of all six fractions.

### Evaluation rules

- **Pass/Fail:** count how many of the **6 fraction fields** fall within their spec range.
  **≥ 4 in range → Pass**, otherwise **Fail**. (`inRangeCount`, `psdResult`.)
- **Total Recovery** is a **sanity check only — not scored.** Should be close to 100% and
  **never above 100%**; if `> 100%` the form flags a likely measurement error. (A configurable
  low-bound warning, e.g. `< 98%`, is also surfaced but non-blocking.)
- **Override:** the QM may override the computed result, but an override **requires a note**
  (free text, mandatory when the final result differs from `psdResult`).

## Components

### `PSDTable` — shared field primitive (`tasks/fields/PSDTable.tsx`)
- Props: the per-product `psdSpec`, current values, an `onChange`.
- Renders the 6 labelled numeric inputs with their ranges inline; out-of-range inputs
  highlight red.
- Computes and exposes (via `onChange`/callback): `fractions`, `totalRecovery`,
  `inRangeCount`, `psdResult` (`'pass' | 'fail'`), and recovery warnings.
- Pure/presentational — no network calls; the parent supplies `psdSpec`.

### `TrialPSDForm` — new form (`tasks/forms/TrialPSDForm.tsx`)
- Registered for `qm_trial_psd_check`.
- Fetches the job's product `psdSpec` (same lookup `LabelDrumsForm` uses for `kgPerDrum`).
- Renders `PSDTable` + the result/override-with-required-note control.
- **Non-gating.** On `psdResult === 'fail'` (or an override to fail) it shows a clear warning
  ("Trial out of spec — adjust setup before the full run"), but submitting still completes the
  task and the run proceeds.
- **"Not tested" option.** The QM can mark the trial as not tested (skipped) instead of entering
  values. This supersedes the value entry, **requires a reason note**, and records
  `result: 'not_tested', notTested: true, notes` (no fractions). Trial-only — QC Gate 1 has no
  such option.

### `QCGate1Form` — modified (`tasks/forms/QCGate1Form.tsx`)
- Embeds `PSDTable` in place of the current "PSD within spec" checklist item.
- Keeps the remaining checklist items (moisture test passed, no foreign matter, drums
  labelled correctly), the optional note, and the overall **Release / Hold** decision.
- The PSD auto-result is shown prominently as guidance; the **QM's overall Release/Hold is the
  authoritative `result`** submitted. A Hold drives the existing `qc_hold` gating unchanged.
- **PSD entry is not mandatory.** The QM can Release/Hold without fully entering the PSD table,
  but a **note is required** when PSD is incomplete (recorded as `psdComplete: false`) or when the
  decision conflicts with a fully-entered PSD result. With a complete, non-conflicting PSD, the
  result alone submits.

## Config + seeding

Extend `ProductConfig` (`models/ProductConfig.ts`) with:

```ts
psdSpec: {
  m425:         { min: Number, max: Number },
  m300:         { min: Number, max: Number },
  m212:         { min: Number, max: Number },
  m150:         { min: Number, max: Number },
  m118:         { min: Number, max: Number },
  passedThrough:{ min: Number, max: Number },
}
```

- Backfill/seed **every existing product config** with the shared defaults above; new configs
  get the defaults too.
- The Product Config screen gains **read + edit of these ranges (manager-only, audit-logged,
  same pattern as `kgPerDrum`)** — included in this spec, not deferred. Each of the six ranges
  is an editable `{min, max}`; saving writes an audit-log entry (who/old/new) like `kgPerDrum`.
- Forms read the spec via the existing product-config GET path, keyed by the job's product key.

## Data captured (`completionData`)

Both tasks store:

```jsonc
{
  "fractions": { "m425": 0.05, "m300": 0.7, "m212": 7.5, "m150": 11, "m118": 13.5, "passedThrough": 67 },
  "totalRecovery": 99.75,
  "inRangeCount": 6,
  "psdResult": "pass",        // auto-computed
  "result": "pass",           // final (== psdResult unless overridden); drives gating at #18
  "overridden": false,
  "notes": "",                // required when overridden
  "method": "trial_psd_form" | "qc_gate_1_form"
}
```

The gating engine already keys on `completionData.result === 'fail'` for `qm_qc_gate_1`, so no
`taskEngine.ts` change is needed. `qm_trial_psd_check` remains absent from `GATING_TASK_TYPES`.

## Out of scope (deferred to spec #2)
- Miller's in-run periodic **simple** PSD (normal / fine / coarse) every 45 min alongside the
  temperature check.
- Temperature and PSD **remedy → "mark corrected"** flow during the run.
- No "release from `qc_hold`" path is introduced (tracked separately as a known gap).
