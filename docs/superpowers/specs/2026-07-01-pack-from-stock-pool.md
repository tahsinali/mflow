# Spec: Pack-from-Stock (decouple filling from in-job milling)

**Status:** Draft for review (2026-07-01). Design doc — a TDD build plan follows once approved.

## Problem

Today a job is a linear pipeline: it mills → sieves → packs **its own** grain (28-task chain, filling gated on that job's sieving completing). That's wrong in two real cases:
- **Over-production:** if a miller produced more flour than the job needed, a later job can't use the surplus — it waits for its own milling instead of packing flour that's already sitting in stock.
- **Blends:** a pancake needs jowar flour + wheat flour + additives; those flours are produced by *other* jobs, so the pancake can't be modeled as "mill my own grain."

Both point to the same fix: **filling should start when the intermediate flour it needs is in stock — regardless of which job produced it — not when a prior task in its own job completes.** Milling/sieving become producers that fill a pooled flour stock; filling is a consumer that pulls from it. Milling/sieving runs are **already pooled**, and batch-coding is **already parallelized** — so this is a *rewiring of the filling gate*, not a new architecture. Filling joins batch-coding as a parallelized task.

## Goal

Filling (`packer_fill_pouches`) becomes ready when enough intermediate flour stock of the job's variety is available (checkout-aware), **warns but never blocks** on shortfall, **draws specific lots** (traceable to milling run → grain lot), and — for components with no milling underway (blends) — **provisions milling** to replenish the pool.

## Model

1. **Stock-gated filling.** A fill task's readiness condition changes from "my job's sieving is done" to **"available intermediate flour (this variety) ≥ 0"** (it shows regardless; see warn-not-block). Mirrors the blend step's existing `evaluateBlend` stock check, applied to normal fills.

2. **Checkout allocation (derived, no new reservation store).** Available flour for a new fill =
   `computeStock(variety)` − Σ over **already-started (in_progress) fill tasks** of their still-required kg.
   So once job A starts filling, job B sees A's requirement subtracted — first-come checks out its share. Derived from in-progress fills each time (consistent with how `computeStock` already derives), so no separate reservation collection to keep in sync.

3. **Soft-block everywhere; stock may go negative; alarm on over-draw.** No gate ever hard-blocks — flour, blend components, AND packing material (pouches). If available < required, the task still proceeds; the operator sees a **warning** (what's short, by how much). On the actual over-draw, on-hand is **allowed to go negative** (never clamped at 0), the negative is **shown** on the stock pages, and a manager **`negative_stock` alarm** is raised so the discrepancy gets reconciled (physical count off, unrecorded receipt, etc.). Rationale: the system records reality and flags it — it never stops the floor.

4. **Lot-level draw (traceability).** On fill consumption, deduct **specific SubLots FEFO** (oldest first) so the pack traces pack → SubLot → milling run → grain lot. Today a normal job's flour flows mill→sieve→fill *inside* the job with no explicit pooled-lot draw; blend intermediates are drawn as a *derived quantity* with no lot record. Both need real lot-level consumption records for "no traceability gaps."

5. **Demand provisioning (blend/multi-component).** When a fill/blend needs a component variety that isn't already being produced (no open milling job, insufficient stock), the demand **tops up an existing not-yet-started milling job for that variety, or creates one**, with:
   - **Deadline pulled up** to beat the consuming job's dispatch date.
   - **Quantity grossed up for milling loss** (need N kg flour ⇒ mill N / yield kg raw).
   Single-grain products self-provision via normal PO→job creation; this mainly serves blends' component flours.

## Current blocking to remove / change (verified 2026-07-01)

All of these become **soft** (proceed + warn + allow-negative + alarm) — decided 2026-07-01:
- **`routes/tasks.ts:188–193`** — `blender_blend_mix` start 409 on zero component stock → **remove the block**; start anyway, warn, and let the component draw go negative with a `negative_stock` alarm.
- **`routes/tasks.ts:225–226` + `:90`** — `packer_fill_pouches`/`packer_code_all_pouches` completion 409 on zero **pouch** capacity, and the `/availability` `blocked` flag the UI disables on → **remove the block**; complete anyway, pouch stock goes negative + alarm. (Tahsin overrode the "keep pouches a hard stop" recommendation — soft everywhere.)
- **New fill (flour) gate** is soft from the start — never replicate the 409 pattern.
- **On-hand must not clamp at 0.** Wherever stock is computed/displayed (`computeStock`, materials/intermediate/raw/FG stock pages), negatives must pass through and render (not `Math.max(0, …)`).

## Decided
- **Soft-block everywhere** (incl. pouches); stock may go negative; negatives shown; `negative_stock` alarm on over-draw. (2026-07-01)
- **FEFO tie-break** for SubLot draw = SubLot `createdAt`.

## Open decisions (need Tahsin)
1. **Milling yield source:** per-product yield % on Product Config (default ~0.95, tunable in UI, like the duration rates) vs. a single flat org-wide default for now? Needed to gross up provisioning (need N kg flour ⇒ mill N/yield kg raw).
2. **Provisioning trigger:** up-front at PO/job creation (recommended — milling needs lead time; the deadline pull-up only helps if planned early) vs. lazily when a fill finds stock short?

## Affected areas (for the build plan)

- `services/availability.ts` — add checkout-aware available-flour calc (on-hand − in-progress-fill commitments); `evaluateBlend`/`evaluateTask` return warn info, not block.
- `services/stock.ts` — intermediate on-hand already derived; expose per-variety available for the fill gate.
- `routes/tasks.ts` — fill readiness on stock (warn-not-block); remove the blend start 409; blend/fill consumption does lot-level FEFO draw.
- `services/rawConsumption.ts` — intermediate draw becomes lot-tracked (SubLot FEFO) with ledger records, not derived-only.
- Milling provisioning service (new) — top-up/create milling job for component demand, deadline pull-up, yield gross-up.
- `workflows/flour.ts` / `taskEngine.ts` — fill task's gate/dependency change (from sieving-complete to stock-available).
- Frontend — fill card shows availability + shortage warning; remove the "blocked" disable in the fill/blend case; stock pages render negative on-hand.
- Negative-stock alarm — emit a `negative_stock` manager flag when a draw takes a material/variety below 0 (idempotent: one open flag per material until it's back ≥ 0), reusing the `emitFlag` bus.
- Un-clamp on-hand — audit `computeStock` and every stock read/display for `Math.max(0, …)` and remove it so negatives surface.

## Non-goals

- No change to the pouch/packing-material model beyond the open decision above.
- Valuation/cost basis unchanged.
