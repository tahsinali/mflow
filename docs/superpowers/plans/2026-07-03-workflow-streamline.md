# Workflow streamlining (W1–W10) — plan & status

Streamline/consolidate the 28-task flour workflow. Source of truth: `backend/src/workflows/flour.ts`.
10 dictated notes (W1–W10). This doc is the persistent home for the notes (the originals lived in an
ephemeral session scratchpad) + the build plan for the remaining structural surgery.

Branch for the structural work: **`feature/workflow-streamline`** (off `main` @ 85b932a). NO deploy —
build-for-review. Quick wins (W5/W6/W9) already shipped to prod on `main`.

## Status

| # | Item | Status |
|---|------|--------|
| W5 | Completion date+time on completed cards | **SHIPPED to prod** (main 85b932a) |
| W6 | Card fade 3.2s→1.2s | **SHIPPED to prod** (main 85b932a) |
| W9 | Packing-materials warning shows SKU | **SHIPPED to prod** (main 85b932a) |
| W3 | Fold QM photo-review into Apply Batch Code | **DONE on branch** (08a12d1) — QM sign-off is a required checkbox; `qm_review_batch_code_photo` removed from flour+repack graphs; 463 tests green |
| — | NOICE batch-code generator (foundation for W4g) | **DONE on branch** (e16bed2) `services/batchCode.ts` — suggested+editable; Mill Story format SHELVED (see below) |
| — | Carton-config (foundation for W4e) | **DONE on branch** (38d3722) `models/CartonConfig.ts` + `services/cartonConfig.ts` + routes; packs-per-carton keyed by pack size; `reconcileCartons()` tested |
| W1 | Consolidate sieving into one card | **PLANNED** (below) |
| W8 | Post-run sieve clean skip when no variety change | **PLANNED** (folds into W1) |
| W2 | Flour QC gates intermediate "Available" for fill | **PLANNED** (below) |
| W4 | Fill+Seal+Carton → one card (auto batch code, carton counts) | **PLANNED** (below) — the deepest surgery |
| W7 | Long cards clip buttons | **DEFERRED** — needs repro/browser-verify; no clip found (AppShell is min-h-screen) |
| W10 | "Waiting on materials" card → top + short-code | **DEFERRED** — under-specified; conflicts with floor no-jump rule, use reserved top slot |

## ⚠️ Mill Story batch-code format — SHELVED
`~/Downloads/Mill Story Batch Code Format.pdf` returns EPERM to Read+Bash; it was never read. Any Mill
Story format/product-code table is UNVERIFIED — do NOT invent one. Tahsin said "shelve the millstory
batch coding part for now." Only the NOICE format is built. `suggestBatchCode('millstory', …)` returns
null by design. To build Format A later, Tahsin re-shares the PDF from a readable path.

NOICE format (built, verified): `RF + B + DD + ML + YY + SKU` e.g. `RFB27F2601`. RF=Rainier Foods,
B=Bangalore, DD=day, ML=month letter (Jan A … Dec L), YY=2-digit year, SKU=2-digit product/pack code
(01=Sharbati 400g, 02=1kg, 03=5kg). Date = PACKING date (blank default, may be future-dated).

---

## W1 + W8 — Consolidate sieving into one multi-phase card

Milling is ONE host card (pre-clean→setup→trial→run→cooling→post-clean). Sieving is still 4 siever
tasks + 1 QM gate:
`siever_sieve_setup → siever_sieve_run → siever_log_choker → qm_flour_moisture_test → siever_clean_sieve_post_run`
(`sieve_setup` already merged mesh-grade + integrity + pre-clean in a prior pass.)

**Goal:** fold `sieve_run` + `log_choker` + `post_run_clean` into the sieving host card, mirroring the
milling host-card pattern. **W8:** post-run clean gets a skip option when the next run is the same
variety (mirror milling's skip-clean condition).

**Open decision for Tahsin (why this is planned, not built):** the QM moisture gate
(`qm_flour_moisture_test`) currently sits *between* log-choker and post-run clean. If sieving becomes
one host card, where does the QM gate land?
- Option A: keep the QM gate as a separate task that fires after the sieving card's "run + log"
  phase but before the "post-run clean" phase — i.e. the host card completes its run/log phases,
  releases the QM gate, then the clean phase reopens on the card after QM passes. (Closest to today;
  keeps the CCP audit boundary crisp.)
- Option B: the whole sieving card (incl. clean) completes, and the QM moisture test runs after,
  purely advisory. (Simpler card, but moves the CCP gate downstream of the clean.)
Recommend **A** — preserves the QC ordering Tahsin cares about. Confirm before building.

Milling's host-card multi-phase pattern to mirror: see `miller_milling` UI + how it tracks per-mill
sub-phases without separate tasks. Skip-clean condition: find how milling decides "no grain change"
and reuse it for the sieve clean phase.

## W2 — Flour QC gates intermediate-goods "Available" for fill

**Requirement:** intermediate flour must PASS the Intermediate Goods Quality Check
(`qm_flour_moisture_test`) before it is "Available" to be consumed by packing/fill.

**Why this is a model change, not a task dep:** fill was DELIBERATELY decoupled from the job's own
moisture gate for parallelism (pack-from-stock draws from the SHARED intermediate-flour pool of
SubLots, not this job's own run — see the flour.ts convergence comment). Re-adding a task dep would
undo that. Correct design:
- Add a **QC-passed flag** to intermediate sub-lots (SubLot), set when `qm_flour_moisture_test`
  passes for the run that produced them.
- Fill's FEFO availability/consumption query (`drawIntermediateFefo`) **excludes not-yet-QC'd**
  sub-lots. So parallelism is preserved (fill still doesn't wait on *this* job's QC) but it can only
  draw stock that some job's QC has already cleared.
- Edge: what happens when NO QC-passed stock is available yet? Soft-block gate (like pack-from-stock
  A) with a clear "waiting on QC-passed flour" message, not a hard error.

Touch points: `SubLot` model (flag + set-on-QC-pass), `qm_flour_moisture_test` completion handler in
`taskEngine.ts`, `drawIntermediateFefo` availability filter, and the intermediate stock page
(surface QC-passed vs pending).

## W4 — Fill + Seal + Carton → ONE consolidated packer card

The deepest surgery. Touches the graph, `taskEngine.ts` consumption triggers, several packer forms,
the challan schema, and the batch-code auto-suggest. Needs browser verification (can't be done
autonomously) before trust — hence planned, not blind-built overnight.

**a. Merge** `packer_fill_pouches` + `packer_seal_pouches` + `packer_box_and_carton` into ONE card.
**b.** Stop counting filled/sealed/cartoned separately — packer enters only **sealed pouches** +
**number of cartons**.
**c.** Drop the pouches↔cartons reconciliation *math* as a hard gate — let them enter what they
counted.
**d.** But if sealed-pouches vs cartons don't reconcile (via packs-per-carton) → **WARNING**; if saved
unedited → raise an **ALARM flag**. Use `reconcileCartons(sealed, cartons, perCarton)` (built) →
`{status:'ok'|'mismatch'|'unknown', expectedCartons}`; partial last carton is allowed.
**e.** Packs-per-carton config (built: `CartonConfig` keyed by pack size, `/api/carton-config`) drives
d. Needs a small admin UI to edit it (managers).
**f.** Put **number of cartons** onto the CHALLAN (challan schema + dispatch UI).
**g.** Batch code AUTO-SUGGESTED (built: `suggestBatchCode`), regenerates live as the packer changes
the **packing date**. Packing date BLANK by default, may be FUTURE. When date blank → render PARTIAL
code + RED "Select packing date to complete the batch code." Editable. This replaces the manual
`qm_release_batch_code` type-in; W3's photo-review is already folded away.
**h.** Transmit BOTH **best-by date** AND **shelf life** to the packer on the card (some products print
shelf-life, some best-by). Derive from the packing date (so future-dated too). Source: ProductConfig.

**Consumption rewiring (the risky part):** intermediate flour is drawn at `packer_fill_pouches`
(`drawIntermediateFefo`). If fill merges into the combined card, the consumption trigger's taskType
changes. Options:
- Keep an internal `packer_fill_pouches` phase inside the merged card that still fires the draw at the
  moment sealed-count is entered, OR
- Move the draw trigger to the merged task's completion.
Decide with care — this is the highest-risk change (inventory correctness). Add tests around
`drawIntermediateFefo` firing exactly once on the new trigger. Cross-check `blendWorkflow` (which
re-adds the moisture gate to fill's deps) and `repackWorkflow` (fill is the variety-draw point) —
both reuse `PACKING_AND_DISPATCH`, so merging fill/seal/carton in `flourWorkflow` ripples into them.

**Terminality:** `packer_box_and_carton` is the terminal step that marks the job `completed`
(challan-eligible). The merged card must preserve that (complete → job completed).

**Build order suggestion:** e-config admin UI → h/g card data (best-by/shelf-life + auto-code) →
a/b/d merged card UI → consumption rewiring + tests → f challan. Verify in browser with Tahsin at
each of the last two steps.

## Foundations already on the branch (safe to build on)
- `backend/src/services/batchCode.ts` (+ `test-batch-code.ts`, 5 tests) — NOICE generator, editable.
- `backend/src/models/CartonConfig.ts`, `services/cartonConfig.ts` (+ `test-carton-config.ts`, 4
  tests), `routes/cartonConfig.ts` mounted at `/api/carton-config`.
