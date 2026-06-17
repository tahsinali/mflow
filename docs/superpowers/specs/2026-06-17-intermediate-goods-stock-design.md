# Intermediate-Goods Stock (per-variety atta) — Design

**Date:** 2026-06-17
**Status:** Approved (design); implementation plan to follow
**Builds on:** backward-scheduling (`2026-06-17-backward-scheduling-design.md`) — reuses per-task
stage **due dates** for demand/supply bucketing. Precedes / enables the **outsourced-jobs** feature
(`2026-06-17-outsourced-jobs-design.md`), which feeds `+received` entries into this stock.

## Goal

Give the system a trustworthy view of **intermediate-goods (sieved atta) stock per product**, where
"product" = **`grainVariety`** (Sharbati, Ragi, …). It serves three concrete jobs Tahsin named:

1. **A source of truth that catches floor chaos.** Packers may declare a variety "out" while drums
   sit forgotten in a corner. The system's computed balance is the cross-check — disagreement is a
   *flag to investigate*, reconciled via a physical-count adjustment.
2. **A low-stock alarm to the people who can fix it.** When a variety is projected short → alert
   **miller + siever** (produce more) and **managers**.
3. **Dynamic planning for the outsource decision.** "Will I have enough Sharbati for the upcoming
   days' packing, or do I need to outsource?" — answered continuously, not just in the evening.

## Core principle — stock is *derived*, not a new store

Reusing existing primitives, on-hand stock is a **computed aggregation**, not an event table to
keep in sync:

```
on-hand(variety) =
    Σ produced   (SubLots:   drumCount × ProductConfig.kgPerDrum, for that variety's jobs)
  − Σ consumed   (packed:    completed jobs' packedTotalKg
                            + in-progress fill: PackTally.count × job.packSizeGrams / 1000)
  + Σ adjustments (see below)
```

- **Produced** = sieved sub-lots (`SubLot.drumCount × ProductConfig.kgPerDrum`), grouped by the
  job's `grainVariety`. (Later: outsourced receipts — see Outsourcing linkage.)
- **Consumed** = packed kg. Completed packing writes `ProductionJob.packedTotalKg`
  (`packedUnits × packSizeGrams / 1000`). In-progress packing is the `packer_fill_pouches`
  `PackTally` entries (`count × packSizeGrams / 1000`) so the live number doesn't overstate while a
  job is mid-pack.
- Everything keys on `grainVariety` + `orgId`, both already present. No new ledger collection.

## The one new primitive — `StockAdjustment`

The only fact the system cannot derive (the "supervisor found two drums" case). A small collection:

```ts
{
  orgId: string,            // res.locals.orgId
  grainVariety: string,     // product key
  deltaKg: number,          // signed: +found stock, −write-off/spillage
  reason: string,           // 'found_stock' | 'spillage' | 'write_off' | 'correction' | free text
  source?: 'outsourced',    // optional tag (outsourcing receipts mark produced stock as outsourced)
  createdBy: string,        // res.locals.uid
  createdAt,
}
```
Index `{ orgId: 1, grainVariety: 1 }`. Security per house rules (orgId/createdBy from
`res.locals`, field allowlist, opaque error codes). Role: supervisor / ops_manager / plant_manager.

## Shortfall projection — the planning brain

Stock carries across days, so this is a **rolling projection**, not a per-day check. The atomic
unit is the **day**; walk forward `stockHorizonDays` **working days** (reusing the off-day/holiday
calendar from scheduling):

```
projected_balance(day D) = on-hand(today)
                         + Σ scheduled sieving produced through D   (supply)
                         − Σ packing demand through D               (demand)
```

- **Demand(variety, day)** = `Σ ProductionJob.qty` for that variety's **not-yet-packed** jobs whose
  **packing task `dueDate`** falls on that day. Reuses the consolidation day-split
  (`groupByVariety` in `frontend/src/tasks/consolidation.ts`), applied to packing tasks.
- **Supply(variety, day)** = expected sieving output for that variety's jobs whose **sieving
  `dueDate`** falls on/through that day and not yet sieved (target ≈ `job.qty`; actuals replace it
  as sub-lots are logged).
- **Shortfall day** = first D where `projected_balance(D) < 0`. How far out it is drives the
  decision: near term → expedite in-house; within outsource lead → outsource.
- "Low stock" is therefore **not a fixed threshold** — it's "projection goes negative within the
  horizon."

### Config — `stockHorizonDays`
Add to `Organization.settings` (same home as `leadTimeOffsetDays` / `weeklyOffDays`):
`stockHorizonDays: { type: Number, default: 3 }`. Admin help text: *"Set at or above your outsource
lead time so low-stock alerts fire early enough to act."* Editable in the admin scheduling editor.

## Floor mechanics

- **Declared-empty cross-check.** When a packer marks a variety out-of-stock while derived on-hand
  > 0, raise a flag to the **supervisor** to verify → resolves to a `StockAdjustment` (found stock,
  or write-off the gap). (Captures the "two drums" workflow.)
- **Low-stock alert (L2).** When the projection goes negative within the horizon for a variety,
  raise an **in-app alert** to **miller + siever** (+ a manager dashboard flag), reusing the
  mill-check **RTDB** pattern (`useFloorMillTimer` / `MillStatusBar` style) — a per-variety
  low-stock flag node. Real push (FCM/WhatsApp) waits for the unbuilt notification module.

## Surfaces

- **Stock view** (ops_manager / plant_manager): per-variety **on-hand**, demand by day, and the
  **shortfall day** — the dynamic planning screen (replaces the "evening snapshot" idea; it's live).
- **Packer card:** remaining on-hand for the variety being packed (read-only), so packers see the
  pool drain.
- **Supervisor adjustment action:** set/adjust actual on-hand for a variety with a reason →
  `StockAdjustment`.

## Slice

- **L1 — visibility + truth-source:** derived on-hand computation, the stock view, `StockAdjustment`
  + supervisor adjustment UI, declared-empty flag, and the shortfall projection (display only).
- **L2 — active alarm:** the low-stock RTDB alert to miller/siever + manager flag, on the same
  projection. Threshold-free (projection-driven).

Each ships value independently; L1 is the bulk.

## Outsourcing linkage

When the outsourced-jobs feature lands, the `inventory_receive_goods` received-kg becomes a
**produced/received** contribution to this stock for the variety, recorded as a `StockAdjustment`
with `source: 'outsourced'` (or an analogous produced entry) — so outsourced atta is in the same
pool, **marked as outsourced** for reconciliation. No change to the derivation otherwise.

## Out of scope (flagged)

- **Push notifications** (FCM/WhatsApp) — needs the notification module; L2 uses in-app/RTDB only.
- **Lot / FIFO / batch-level stock** — quantity balance only; batch traceability stays at the
  job/batch-code level.
- **Per-SKU reservation/allocation & hard blocking** — shared balance + visibility + warnings; the
  floor isn't blocked from packing.
- **SKU→product split & grain (raw) inventory** — separate efforts; this keys on the existing
  `grainVariety` and tracks intermediate goods only.

## Testing

No automated suite — `tsc` (both ends) + `vite build` + manual (servers via `dev.sh`):
1. **Types/build.**
2. **Derivation:** sieve sub-lots for a Sharbati job → on-hand rises by `drumCount × kgPerDrum`;
   pack a Sharbati SKU → on-hand falls by packed kg; mid-pack fill reflects via PackTally.
3. **Adjustment:** supervisor adds `+50 kg found_stock` → on-hand rises; audit/record present;
   role-guarded (packer rejected).
4. **Declared-empty flag:** packer marks variety out while on-hand > 0 → supervisor flag raised.
5. **Projection:** with packing demand due tomorrow > on-hand + scheduled sieving → shortfall day =
   tomorrow; widen `stockHorizonDays` and confirm a further-out shortfall is detected.
6. **L2 alert:** projection negative within horizon → miller/siever in-app low-stock flag appears;
   clears when stock recovers (sieve more / adjust up).
