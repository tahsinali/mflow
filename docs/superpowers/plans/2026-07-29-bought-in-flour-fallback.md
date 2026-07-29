# Bought-in flour fallback (confirm-before-switch)

**Branch:** `feat/bought-in-fallback` · **Status:** in progress · **Date:** 2026-07-29

## Problem

An in-house **milled** job draws flour only from the milled `SubLot` pool
(`computeStock[variety].qcPassedOnHand`). When that pool is short, the pack/fill
step 409s "no <variety> on hand" even when the warehouse holds **bought-in
flour of the same variety** (intermediate goods). Operators want to use that
flour — but the switch must be a **deliberate, logged** decision, not silent
(HACCP: a milled lot's genealogy must not quietly become part bought-in).

## Identity rule (the landmine — settled)

For a `grainVariety`, three distinct "same-variety" materials exist:

| Thing | Where | Discriminator |
|---|---|---|
| Raw grain (milled → flour) | `RawMaterial` | `category: 'grain'` |
| Milled flour (in-house) | `SubLot` pool | `computeStock[variety]` |
| **Bought-in flour** (intermediate goods) | `RawMaterial` + `GrainLot` lots | `category: { $ne: 'grain' }` |

`{ $ne: 'grain' }` is the codebase's own definition of intermediate goods
(`intermediateMaterials.ts:23` `findNonGrain`). The fallback resolves the
bought-in flour as:

```
RawMaterial.findOne({ orgId, varietyKey: variety, category: { $ne: 'grain' }, active: true })
```

and **never** touches `category: 'grain'`. (Note: today's repack resolver
`RawMaterial.findOne({ orgId, varietyKey })` is ambiguous when both exist — we
add the category filter; a small correctness win folded in.)

Bought-in flour on-hand + draw reuse the **existing repack lot machinery**
(`consumeDeclaredForRun` / GrainLot FEFO), which already respects lot
QC-release and expiry. On-hand = `computeOnHandByMaterial` over
`RawMaterialLedger` deltas for that `rawMaterialId`.

## Draw model — milled-first, confirm-gated

1. Draw the milled `SubLot` pool first (`drawIntermediateFefo` → `SubLotLedger`).
2. If the remaining draw exceeds milled on-hand **and** same-variety bought-in
   flour can cover the shortfall:
   - **Without** operator confirmation → **409 `bought_in_confirm_required`**
     carrying `{ variety, milledShortfallKg, boughtInOnHandKg }`. The step does
     NOT proceed (same as blocked today).
   - **With** confirmation (`useBoughtIn: true` on the request) → draw milled
     to exhaustion, then the remainder from bought-in flour lots (FEFO), and
     **log** the switch (who + how much + job/task).
3. If neither milled nor bought-in can cover → existing `insufficient_flour`
   409 (genuine shortage).

Milled and bought-in stay **separate** in stock views; only the gate sums them.

## Defaults (proceeding unless told otherwise)

- **Who confirms:** the operator running the fill/pack step (packer). Not
  manager-gated — they're at the machine and the switch is logged.
- **Granularity:** confirm once per draw step (the tally that first crosses into
  bought-in); not re-prompted every entry.
- **QC:** only QC-released bought-in lots are drawable (reuse repack FEFO, which
  already excludes held lots). Quarantined intermediate goods are never drawn.

## Two-phase reality (gate vs draw)

`packTally.ts` only **pre-checks** on-hand per tally; the real milled draw
(`drawIntermediateFefo` → `SubLotLedger`) fires later at **task completion** in
`taskEngine`. So:

- **Confirm at the tally gate:** when a cumulative tally crosses milled on-hand
  but bought-in covers, 409 `bought_in_confirm_required` unless `useBoughtIn:true`.
- **Persist the authorization:** store `usedBoughtIn: true` on the `PackTally`
  (and/or a `boughtInAuthorizedKg` marker on the job) so completion knows it may
  draw bought-in.
- **Draw at completion:** `taskEngine` draws milled to exhaustion, then — iff a
  tally for this step was bought-in-authorized — the remainder from bought-in
  lots, logging the switch.

## Wire points

1. `services/availability.ts`
   - `drawableFlourKg`: for in-house jobs, return milled `qcPassedOnHand` **plus**
     same-variety bought-in on-hand (so negativity gate sees the true ceiling).
   - `evaluateTask`: split the flour input into milled vs bought-in so the pack
     step can detect "milled short but bought-in covers".
   - Add helper `boughtInFlourOnHand(orgId, variety)` (category-filtered resolver).
2. `services/taskEngine.ts` — the in-house fill (~520) and Pack-card (~448) draw
   points: after `drawIntermediateFefo` returns a shortfall, branch on the
   `useBoughtIn` flag; draw remainder via the repack lot path against the
   bought-in RawMaterial; write the audit log.
3. `routes/packTally.ts` — thread `useBoughtIn` from the request; return the new
   `bought_in_confirm_required` 409 with the shortfall payload.
4. Traceability: the job's genealogy records both the `SubLotLedger` (milled) and
   `RawMaterialLedger` (bought-in) draws so the trace shows mixed provenance.

## Frontend

- `IncrementalCountLogger.tsx` / `BoxCartonForm.tsx`: on `bought_in_confirm_required`,
  show a confirm dialog — "Milled <variety> short by X kg. Use bought-in
  <variety> flour for the rest? (logged)" — and on accept, resubmit with
  `useBoughtIn: true`.

## Tests (route-contract, backend)

- milled covers → no bought-in touched, no confirm needed.
- milled short + bought-in covers + no flag → 409 `bought_in_confirm_required`
  with correct shortfall/on-hand.
- same + `useBoughtIn: true` → draws milled to 0 then bought-in remainder;
  `RawMaterialLedger` consumption written; audit log present.
- milled short + bought-in also short → `insufficient_flour` (unchanged).
- bought-in resolver ignores `category: 'grain'` (never draws raw grain).

## Out of scope

- Changing repack/outsourced behavior.
- Merging the two pools in stock views (kept distinct by design).
- Auto-selecting bought-in without confirmation.
