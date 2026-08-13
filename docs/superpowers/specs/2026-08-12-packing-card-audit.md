# Task-Card Simplification — Plan for Approval

**Date:** 2026-08-12 · **Branch:** `feat/simplify-task-cards`
**Status:** APPROVED + BUILT. Phases 1+2A LIVE 2026-08-13 (waste-logger #6, "log all" #4, badges/tint
#5, sample→coding fold #1). **Phase 2B built 2026-08-13** (this branch, pre-deploy): QC→Pack fold #2
(release checks + Metal-Detection CCP folded onto the terminal Pack card; a fail now quarantines the job
via `qc_hold` without booking FG — `packer_box_and_carton` added to `GATING_TASK_TYPES`, FG rollup
guarded on `result!=='fail'`; outsourced graph rewired to end at the Pack card; `qm_qc_gate_2` +
`QCGate2Form` kept for in-flight jobs) and units-only #3 (carton input dropped from the new Pack
wizard). **Decision on the legacy card (#3):** `BoxCartonForm` (the carton-based card in-flight jobs
still render) was left as-is on purpose — converting it would change cards for already-created jobs,
which this whole change deliberately avoids. New-job Pack card is units-only; in-flight jobs keep their
carton card until they drain. New backend test: `test-pack-folded-qc-gate.ts` (fail→hold/no-FG,
pass→FG, legacy-no-`result`→FG).

## Why

Workers make data-entry mistakes on the packing cards, and quality/manager approvals
add cards nobody has bandwidth to action. This plan cuts every element that doesn't
earn its place and folds approval steps into the worker's own card. Scope: the packing
line (the mistake hotspot). Milling/sieving are out of scope — already decoupled.

---

## The packer's flow — before → after

**Today** (new in-house flour job): the packer/QM touch **6 cards**

`Release Batch Code (QM)` → `Ask QM to review Batch Code (packer)` →
`Apply Batch Code (packer)` → `Apply Labels (packer)` →
`Pack – Fill/Seal/Carton (packer)` → `QC Gate (QM)`

**After this plan: 4 cards, no QM floor visits**

`Release Batch Code (QM)` → `Apply Batch Code (packer)` →
`Apply Labels (packer)` → `Pack – Fill, Seal, Carton + QC (packer)`

Two whole cards disappear (sample-review, QC gate); the QM stops being pulled to the
floor for approvals; several fields come off the remaining cards.

---

## The changes

### 1. Fold the sample-review card into Apply Batch Code
- **What:** delete `packer_print_sample_pouches` ("Ask QM to review Batch Code") as a
  standalone task. Move its single "QM approved the batch-code sample" checkbox onto the
  **Apply Batch Code** card (`packer_code_all_pouches`).
- **Why:** it's one checkbox on its own card. The packer already sees the code on the
  coding card; the QM sign-off can live there.
- **Worker sees:** one fewer card; ticks "QM approved" then logs coding on the same screen.
- **Touches:** `flour.ts` (remove task, rewire `packer_code_all_pouches` to depend on
  `qm_release_batch_code`), `BatchcodeForm.tsx` (add checkbox), `skills.ts`, `durations.ts`,
  `TaskCard.tsx` display maps, workflow tests. In-flight jobs keep the old task (form stays
  registered).

### 2. Fold QC Gate into the Pack card
- **What:** delete `qm_qc_gate_2` as a separate **QM** task. Move its release checks
  (label/batch, seal, fill weight, no foreign matter) **and** Metal Detection onto the
  packer's **Pack** card as the final step.
- **Why:** the QM has no bandwidth to come release every job. The gate is already
  parallel/non-blocking, so it's pure overhead as a separate card.
- **CCP — the one thing we keep:** Metal Detection is a HACCP Critical Control Point.
  It stays a **discrete pass/fail, recorded as `metalDetection`**, and a **fail still
  auto-quarantines the job (`qc_hold`)** — just performed by the packer inline instead of
  the QM. The label/seal/fill checks become simple packer checkboxes.
  *(Alternative if you want it thinner: collapse everything to one "QC done" tick and drop
  the metal-detection record. Not recommended — it thins the FSSAI audit trail.)*
- **Worker sees:** finishes packing, ticks the release checks + metal-detection pass/fail
  on the same card, done. No waiting on the QM.
- **Touches:** `flour.ts` (remove task + per-mode rewire — see mode audit below),
  `PackForm.tsx` (add checks + MD toggle), `packer_box_and_carton` completion handler,
  `skills.ts`, tests.
- **Not just UI:** `qm_qc_gate_2` is a *gating* task today — a fail sets `qc_hold` and
  returns early. `packer_box_and_carton` is *terminal* (books finished goods + marks the job
  done). So folding QC in means **a Metal-Detection/QC fail on the pack card must block
  completion and quarantine (`qc_hold`) instead of booking FG** — a real completion-handler
  branch, needed for every mode.

### 3. Pack card → units only (drop cartons)
- **What:** remove the **Number of cartons** entry from the Pack card and the
  **Units/carton + Cartons** entries from the legacy card. Record **units** (and weight),
  not carton counts.
- **Why:** cartons were hand-typed (or derivable) and a top fat-finger source; units
  dispatched is the number that matters.
- **Worker sees:** logs units filled, done — no carton math.
- **Touches:** `PackForm.tsx`, `BoxCartonForm.tsx` (legacy).
- **Backend already safe:** `packer_box_and_carton` completion treats `cartonCount` as
  optional (`taskEngine.ts:328-330` sums tally rows, falls back to 0). Dropping the input
  books FG on units and self-skips the carton-fit warning. No backend change needed.

### 4. One way to complete a count — remove "Log all remaining"
- **What:** delete the "Log all N remaining" one-tap button in `IncrementalCountLogger`;
  keep the single count box (type the full number there if you want).
- **Why:** one path, not two — less to misread.
- **Touches:** `IncrementalCountLogger.tsx` (used by Batch Coding, Apply Labels, Pack fill).

### 5. Drop urgency signalling — badges + lateness colour
- **What:** remove RUSH / late / OVERDUE badges and the amber/red **lateness background
  tint** from the task card face.
- **Why:** workers do what the supervisor assigns; urgency isn't their signal to read.
  Lateness was the only thing the background colour encoded, so that channel goes too.
- **Touches:** `TaskCard.tsx`.

### 6. Waste logger — ✅ DONE
- Removed the "Any packing material wasted?" block + its state/helpers from
  `IncrementalCountLogger`. Build green. BOM "packaging used per unit" block kept.

---

## Non-in-house workflows — coverage audit

MFlow builds **four** packing graphs (`workflowFor` in `flour.ts`): in-house
(`packingOnlyWorkflow`), `repack`, `outsourced`, `blend`. This is where a change like
this silently breaks a mode nobody tested. Traced each change through all four:

| Change | in-house | repack | blend | outsourced |
|---|:--:|:--:|:--:|:--:|
| #1 sample → coding fold | ✅ | ✅ auto | ✅ auto | — (no coding step) |
| #2 QC → pack fold | ✅ | ✅ auto | ✅ auto¹ | ⚠ **manual rewire** |
| #3 units only (drop cartons) | ✅ | ✅ | ✅ | ✅ |
| #4 remove "Log all remaining" | ✅ | ✅ | ✅ | ✅ |
| #5 drop badges + lateness tint | ✅ | ✅ | ✅ | ✅ |

**Why repack & blend come free:** both build their packing line from the *same shared*
`PACKING_AND_DISPATCH` array (`flour.ts:96`), derived from `flourWorkflow`. Removing
`packer_print_sample_pouches` / `qm_qc_gate_2` from `flourWorkflow` and rewiring deps
there **propagates to repack and blend automatically**. Verify after: repack's
`packer_code_all_pouches` should chain `qm_incoming_goods_check → qm_release_batch_code →
apply_batch_code`; ¹blend's `packer_box_and_carton` must keep its extra
`qm_flour_moisture_test` dep (added via `.map`) and end up depending on
`[code, labels, moisture]`, no qc_gate.

**Outsourced — the exception, do NOT forget:**
- Flow is `incoming-check → qc_gate_2 → box_carton` — here `box_carton` depends **on** the
  gate; the gate is **mid-chain, not a leaf** like it is everywhere else.
- The outsourced graph grabs the gate **by name**: `flour.ts:124`
  `const QC_GATE_2 = flourWorkflow.find(t => t.taskType === 'qm_qc_gate_2')!`.
  **Deleting the task makes this `undefined!` and breaks module load.** Rewrite required:
  fold the QC checks onto `box_carton` and depend it directly on `qm_incoming_goods_check`.
- **Metal Detection CCP still applies** to outsourced (pre-packed goods are still
  MD-screened) — it lands on `box_carton` like every other mode.
- **Change #1 is a genuine no-op** for outsourced (no coding/sample/labels step) — nothing
  to add; just confirm the fold doesn't assume those tasks exist.

**Backend / in-flight cross-cutting (all modes):**
- **Keep `qm_qc_gate_2` in `GATING_TASK_TYPES`** (`taskEngine.ts:34`) and keep
  `QCGate2Form` + `SampleReviewForm` **registered** in `taskForms`. The graph change is
  **new-jobs-only** — in-flight jobs created before this still carry the sample-review and
  QC-gate cards until they drain, and the QM still actions those. Do not deregister.

---

## Not doing (parked)
- **Card-face colours** generally — low priority (the lateness tint goes only because #5
  removes what it meant; the grain-variety border stays).
- **Batch-code typos** — not a current problem; leaving batch code free-text.
- **Rubber-stamp "not-tested" defaults** — fine for now.
- **`ReceiveGoodsForm` placeholder-as-label** — real but it's an inventory card, out of scope.
- **BOM "packaging used per unit" block** — kept (only waste was unused).

## Already effectively done
- **Milling & sieving task cards** are no longer spawned for new jobs (plan-driven via
  Mill Plan + Production). `SieveRunForm`/`MillingHostForm` remain only for in-flight
  pre-cutover jobs. No new work — flagged for eventual removal once those drain.

---

## The one decision I need from you
**QC-gate Metal Detection:** keep it as a discrete recorded CCP with auto-quarantine on
fail (my recommendation, per change #2), or collapse the whole gate to a single "QC done"
checkbox with no metal-detection record?

Approve the plan (and answer the CCP question) and I'll build the batch on this branch,
verifying `tsc` + the workflow tests as I go.
