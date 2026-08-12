# Phantom Inventory Fix — Design Spec

**Date:** 2026-08-12
**Branch/worktree:** `feat/phantom-inventory` / `~/code/mflow-phantom-inventory`
**Status:** Implemented on feat/phantom-inventory; awaiting deploy + operational physical-count reconciliation.
**Related memory:** `mflow_phantom_inventory.md` (diagnosis, 2026-08-11).

## Problem

MFlow's flour inventory page overstates on-hand stock — it shows flour that has already been
dispatched. **The root cause is an adoption / data-entry gap, not physical loss.**

MFlow is in beta with partial adoption across teams. In real life, flour is milled, packed,
and dispatched every day. Milling amounts are usually entered correctly. But the
**consumption tasks (packing / dispatch) frequently are not *completed* in MFlow** — the work
happened on the floor; the entry didn't. (Occasionally the reverse: packing/dispatch is done
without the milling being logged.) Completion rules were deliberately **relaxed** so one team
isn't blocked waiting on another team's data entry. The result: recorded consumption lags
physical consumption, and book on-hand floats upward.

### One root cause, two symptoms

Both `packedTotalKg` and the per-lot ledger draw (`drawIntermediateFefo`) are written **at
task completion**. So an un-completed consumption task:

- never sets `packedTotalKg` → `consumed` is understated → **phantom on-hand**, and
- never fires the FEFO draw → **the per-lot ledger is understated** too.

`computeStock` (`backend/src/services/stock.ts`) derives on-hand as a **variety-level
aggregate**: `onHand = Σ produced − Σ consumed + Σ adjustments` (produced = Σ `subLotKg`;
consumed = Σ `packedTotalKg` + in-progress fill-tally + blend draws). For sharbati: produced
≈ 82,830kg, recorded-packed ≈ 70,901kg → book on-hand ≈ 11,929kg; recorded ledger draws ≈
63,542kg. Because **real dispatch exceeds recorded-packed**, actual on-hand is *below* 11.9t —
the phantom is worse than the headline number, and no code can infer the un-entered dispatch.
Only a physical count can.

### A smaller display bug layered on top

`combineStock` computes `expiredKg = min(producedExpired, onHand − qcPassedOnHand)` from the
**gross** kg of every QC-passed lot whose best-before has passed — it never subtracts what a
lot already shipped. So old sharbati lots (e.g. SH-10 4000kg, SH-1 899.9kg) whose recorded
draws already emptied them still display as ~4.9t of "expired" flour in storage. This is a
distinct, smaller bug sitting on top of the adoption gap.

### Why the obvious fixes are wrong (documented traps)

- **A blunt variety-level `StockAdjustment` (negative delta) is the WRONG tool.** A negative
  delta lands in the `p − c + a` numerator for *both* `onHand` *and* `qcPassedOnHand`, so it
  zeroes fresh drawable flour along with the ghost. Never use it to "remove expired."
- **The lot ledger cannot be the on-hand source.** It is understated for the *same* reason
  on-hand is — un-completed consumption tasks skip it — and it was added partway through the
  project, so older jobs have no rows at all. `onHand = produced − ledgerDraws` ≈ 19.3t,
  *worse* than today's 11.9t. The ledger is an incomplete tally, not physical truth. (This
  does not contradict the no-overdraw pack gate: that gate checks the **aggregate** pool, and
  recorded-packed 70.9t never exceeded produced 82.8t. The ledger is simply a separate,
  more-incomplete tally — it doesn't imply anyone packed past the block.)

## Goals

1. **Give a manager a lot-targeted way to reconcile book on-hand down to a physical count**,
   writing off the gap from the oldest / expired batches first — never the fresh pool. This is
   the **primary** fix and it is **recurring**: as long as adoption is partial, the gap
   re-accumulates, so this is a periodic ritual (e.g. weekly / monthly count → reconcile), not
   a one-shot. Oldest-first write-down is *correct* for this cause — un-logged dispatch really
   did draw oldest-first, so the write-down mirrors what physically happened.
2. **Stop showing already-shipped / empty batches as "expired" stock** (the display bug).
   Code-only, but **secondary** — it only nets *recorded* consumption, so where the emptying
   dispatch was never logged, the physical-count write-down (Goal 1) is what actually clears
   the lot. It is still a free win for lots that are fully drawn in recorded data.
3. As a bonus consistency fix, correct FEFO draw order so soon-to-expire flour is used first.

**Non-goal:** rebuilding inventory on a single per-lot ledger, or forcing full data-entry
adoption. The real fix (the separate "Kova" project + adoption) is weeks out. This spec is a
targeted stopgap that lets a manager keep the books honest against reality in the meantime.

## Approach (Approach 1: aggregate total + FEFO split + lot-targeted write-down)

The primary fix is **Part B** — the physical-count reconciliation tool, which is the only
thing that can correct the adoption gap. **Part A** (netting) and **Part C** (FEFO order) are
supporting code fixes that ship alongside it. Together: keep the aggregate `onHand` **total**,
make the expired/drawable **split** lot-accurate, and let a manager write the total down to a
real physical count against the oldest lots first. (Parts A/C are presented first below only
because Part B builds on the `writeOffKg` field they read.)

### Part A — Netting refactor (`services/stock.ts`) — *supporting*

The `VarietyStock` interface (`{ produced, consumed, adjustments, onHand, qcPassedOnHand,
expiredKg }`) and `combineStock`'s external contract are **unchanged**, so none of the ~13
consumers (stock page, fill/pack 409 gates, `evaluateBlend`, `millingDemand`, `makeup`,
`provisionMilling`, `scanInventory`, `intermediateStockDb`, `projectShortfall`) need edits.

Change only how the expired/drawable split is derived inside `computeStock`:

- Build, per variety, a **per-lot list** `{ effectiveKg, expiresAt, createdAt, _id, qcPassed }`
  where `effectiveKg = max(0, subLotKg(kg, drumCount, kgPerDrum) − writeOffKg)` (write-down
  from Part B; defaults 0 so Part A stands alone).
- New pure helper allocates the variety's total `consumed` across those lots **FEFO** and
  returns the split:

  ```
  splitRemaining(lots, consumedKg, now) → { qcPassedOnHand, expiredKg }
    sort lots by fefoKey (see Part C)
    walk oldest-first, subtracting consumedKg → per-lot remaining
    expiredKg      = Σ remaining where isExpired(lot, now)
    qcPassedOnHand = Σ remaining where qcPassed !== false AND not expired
  ```

- `onHand` total stays `produced − consumed + adjustments`. Only the split changes. A
  fully-drawn expired lot ends at remaining 0 and drops out of `expiredKg`. The ~4.9t
  expired ghost disappears with no data write.
- Existing clamps hold: `qcPassedOnHand` and `expiredKg` clamp to `[0, onHand]`, so a
  net-negative variety cannot produce a nonsensical split.
- `StockAdjustment` deltas remain variety-level in the `onHand` total; they do not map to
  lots and do not enter the FEFO split.
- Blend and in-progress fill consumption already roll into `consumed`; the helper treats
  all of it as generic oldest-first draw — no special casing.

**Note:** Part A alone does not remove the ~11.9t — it only nets *recorded* consumption. It
stops the ~4.9t mislabel and shifts the recorded remainder from "expired" to "drawable." The
un-recorded dispatch (the bulk of the gap) is removed by Part B's physical-count write-down.

### Part B — Lot-targeted reconciliation tool — *primary fix, recurring*

**Model (`SubLot`, additive — no migration):**

```
writeOffKg:     Number, default 0    // cumulative physical write-down on THIS lot
writeOffReason: String               // e.g. "physical reconciliation 2026-08-12"
writeOffBy:     String (uid)
writeOffAt:     Date
```

`computeStock` uses **effective produced = `subLotKg(...) − writeOffKg`** (floored at 0) per
lot. This flows into both the `onHand` total and the FEFO split, so a write-down drops the
ghost from every consumer at once. Written-off lots are targeted individually — the fresh
pool is never touched, sidestepping the `StockAdjustment` trap.

**Service — `reconcileVarietyToCount(orgId, variety, physicalKg, userId)`:**

1. Compute current book `onHand` for the variety (post-netting).
2. `gap = book − physicalKg`.
   - `gap ≤ 0` → nothing to write off. A *shortfall* (physical > book) is surfaced but **not**
     auto-inflated — adding stock stays a manual `StockAdjustment` decision.
3. Allocate `gap` across lots **worst-first**: expired lots first, then oldest by `fefoKey`,
   incrementing each lot's `writeOffKg` up to its current remaining, until `gap` is absorbed.
   If `gap` exceeds all lots' remaining, write off everything and report the residual.
4. Return a **dry-run preview**: which lots, how much each, resulting on-hand. No writes.
5. A separate `commit` stamps `writeOffKg`/reason/by/at atomically per lot.

**Routes:**

- `POST /stock/reconcile` — preview (dry-run).
- `POST /stock/reconcile/commit` — apply.
- **plant_manager only** (money/inventory authority; matches ₹-gating rules).
- `orgId` from `res.locals.orgId`, `userId` from `res.locals.uid` — never from body.
  Explicit field allowlist. Opaque error codes.

**UI — minimal panel on the existing Stock page** (no dedicated screen — YAGNI; Kova
supersedes this). Per variety: book on-hand, an input for the physical count, a **Preview**
button. Preview renders the proposed per-lot write-down table + resulting on-hand; **Commit**
applies. Nothing writes without an explicit commit.

**Reversibility:** write-downs are auditable (`writeOffBy/At/Reason`) and reversible by
clearing the field — consistent with the "beta: breaking data is fine, but keep it auditable"
stance.

### Part C — FEFO order fix (bonus consistency fix)

`drawIntermediateFefo` (`services/intermediateConsumption.ts`) currently sorts
`{ expiresAt: 1, createdAt: 1, _id: 1 }`. In Mongo `null` sorts *first* ascending, so lots
with **no best-before date draw before** soon-expiring dated lots — backwards for FEFO.

Fix with one canonical comparator, null-last, shared by the draw path and the split:

```
fefoKey(lot) = [ expiresAt?.getTime() ?? Infinity,  createdAt.getTime(),  String(_id) ]
// ascending: soonest-expiry first → dated lots → no-best-before lots last
```

- Sort **in-memory** (`drawIntermediateFefo` already materializes its lots), replacing the
  query `.sort(...)`. `null → Infinity` sorts last cleanly.
- Extract `fefoKey`/`byFefoKey` into a shared module (`services/fefo.ts` or exported from
  `intermediateConsumption.ts`) so the draw path and `splitRemaining` cannot drift.

This changes which lots future fills/packs consume (perishable-first) — the correct behavior,
reducing expiry waste. It changes **no** total and **no** 409 gate (gates read the aggregate
pool, not lot order); ledger idempotency is keyed on `consumingJob`, not order.

## Blast radius

- `services/stock.ts` — internal split logic (interface unchanged → consumers untouched).
- `services/intermediateConsumption.ts` — FEFO sort swapped to shared comparator.
- New `services/fefo.ts` (shared comparator) and reconciliation service.
- `models/SubLot.ts` — 4 additive fields.
- New route handlers under `routes/stock.ts` (or a small `routes/reconcile.ts`).
- Frontend Stock page — one manager-only reconciliation panel.

## Testing

- `splitRemaining`: fully-drawn expired lot → 0 expired; partially-drawn lot → correct
  remaining; null-expiry ordering; `consumed` exceeding all lots.
- `fefoKey`: dated lots sort before null-expiry; createdAt/_id tiebreak stable.
- `reconcileVarietyToCount`: worst-first allocation; `gap ≤ 0` no-op; `gap` larger than all
  lots (residual reported); preview makes no writes; commit is atomic.
- Route-contract: role gate (plant_manager only), `orgId`/`uid` from locals, preview vs
  commit, opaque errors.
- No prod writes during the build. The actual sharbati reconciliation is an operational step
  run **after** deploy, with a real physical count.

## Rollout

1. Ship code (Parts A + C together — they share `fefoKey`; Part B model+tool alongside).
2. Verify netting on the live stock page: the ~4.9t sharbati "expired" ghost should shrink
   immediately with no data change (fully removed only where recorded draws already emptied
   the lot).
3. Operationally — **the main event**: obtain a physical count per variety, run Preview →
   Commit to write the book-vs-physical gap against the oldest lots (starting with sharbati).
4. **Make it recurring.** Because the adoption gap keeps re-opening, schedule this as a
   periodic stock-take (e.g. weekly/monthly) rather than a one-time cleanup — until adoption
   improves and/or the Kova rebuild lands.

## Out of scope

- Making `SubLotLedger` draws fatal/complete or backfilling historical `traceability_gap`s.
- Flipping any consumer to read per-lot remaining as its on-hand source.
- The single-ledger inventory rebuild (Kova).
