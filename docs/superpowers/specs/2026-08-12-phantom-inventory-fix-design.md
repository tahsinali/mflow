# Phantom Inventory Fix — Design Spec

**Date:** 2026-08-12
**Branch/worktree:** `feat/phantom-inventory` / `~/code/mflow-phantom-inventory`
**Status:** Design approved (Approach 1). Awaiting spec review → implementation plan.
**Related memory:** `mflow_phantom_inventory.md` (diagnosis, 2026-08-11).

## Problem

MFlow's flour inventory page overstates on-hand stock. It shows flour that has already
been shipped or that may not physically exist. There are two distinct causes:

### 1. Expired-ghost (display bug, ~4.9t sharbati)

`combineStock` (`backend/src/services/stock.ts`) computes
`expiredKg = min(producedExpired, onHand − qcPassedOnHand)` where `producedExpired` is the
**gross** kg of every QC-passed lot whose best-before date has passed — regardless of how
much of that lot was already drawn/packed. So two fully-drawn, fully-shipped sharbati lots
(SH-10 4000kg, SH-1 899.9kg) still display as ~4.9t of "expired" flour in storage. The
batch is empty; the label is wrong.

### 2. On-hand overstatement (book-vs-physical gap, ~11.9t sharbati)

`computeStock` derives on-hand as a **variety-level aggregate with no lot awareness**:

```
onHand(variety) = Σ produced − Σ consumed + Σ adjustments
```

where `produced = Σ subLotKg` over non-reversed SubLots, and `consumed = Σ packedTotalKg`
(completed jobs) + fill-tally kg (in-progress) + blend recipe draws. For sharbati:
produced ≈ 82,830kg, packed ≈ 70,901kg → on-hand ≈ 11,929kg. Whether that ~12t physically
exists is a question the software **cannot** answer — the flour may have been lost, spilled,
downgraded, or milling may have been over-counted. The system optimistically assumes it is
in storage. This is the more dangerous ghost: production planning draws against it.

### Why the obvious fixes are wrong (documented traps)

- **A blunt variety-level `StockAdjustment` (negative delta) is the WRONG tool.** A negative
  delta lands in the `p − c + a` numerator for *both* `onHand` *and* `qcPassedOnHand`, so it
  zeroes fresh drawable flour along with the ghost. Never use it to "remove expired."
- **Switching on-hand to the lot ledger makes it WORSE.** A per-lot ledger (`SubLotLedger`)
  already exists, but it is **consumption-only, traceability-only, written at task-completion
  and wrapped non-fatally**, and its FEFO draw refuses to push a lot negative (raising a
  `traceability_gap` flag instead). It therefore **under-records** draws: ledger draws ≈
  63,542kg vs packed ≈ 70,901kg. `onHand = produced − ledgerDraws` would give ~19.3t —
  *worse* than today's 11.9t. The ledger is a lower bound on consumption, not physical truth.

## Goals

1. Stop showing already-shipped/empty batches as "expired" stock (the display bug). Code-only.
2. Give a manager a lot-targeted way to reconcile book on-hand down to a **physical count**,
   writing off the ghost from the oldest/expired batches first — never the fresh pool.
3. As a bonus consistency fix, correct FEFO draw order so soon-to-expire flour is used first.

**Non-goal:** rebuilding inventory on a single per-lot ledger (the real fix — the separate
"Kova" project — is weeks out). This spec is a targeted stopgap.

## Approach (Approach 1: aggregate total + FEFO split + lot-targeted write-down)

Keep the trustworthy aggregate `onHand` **total**, but make the expired/drawable **split**
lot-accurate; and add a lot-level write-down driven by a physical count for the total gap.

### Part A — Netting refactor (`services/stock.ts`)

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

**Note:** Part A alone does not remove the ~11.9t — it stops the ~4.9t mislabel and shifts
the remainder from "expired" to "drawable." Removing the ~11.9t is Part B.

### Part B — Lot-targeted reconciliation tool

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
2. Verify netting on the live stock page: the ~4.9t sharbati "expired" ghost should vanish
   immediately with no data change.
3. Operationally: obtain physical counts per variety, run Preview → Commit per variety to
   write down the book-vs-physical gaps (starting with the ~11.9t sharbati).

## Out of scope

- Making `SubLotLedger` draws fatal/complete or backfilling historical `traceability_gap`s.
- Flipping any consumer to read per-lot remaining as its on-hand source.
- The single-ledger inventory rebuild (Kova).
