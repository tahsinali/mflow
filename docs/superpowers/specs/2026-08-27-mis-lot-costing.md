# MIS grain costing: stable past months + period-charged yield variance

**Status:** scoped, not started · **Raised by:** the ₹1,24,023/kg amaranth incident, 2026-08-26

## Decisions taken (Tahsin, 2026-08-27)

1. **Real yield variance, spillage and rework must reach COGS.** Today they vanish.
2. **Standard cost + an explicit variance line**, not absorbed actual unit cost — so yield loss is a
   number you can see per month and per grain, not smeared into product cost.
3. **Period charging** — variance is borne by the month the grain was drawn, not the month the
   resulting product sells.
4. **Use the milling production data** (`SubLot.grainUsedKg` / `flourKg`) as the actual basis, with the
   config `yieldPct` as fallback when a run has no measured grain input.

Decision 3 is what selects 2: absorbed cost cannot be period-charged without breaking the model.

### Already done (2026-08-27)

- **`yieldPct` re-baselined** 0.92 → **0.96** on all 30 flour/blend configs; the 8 spice/ghee/makhana
  configs stay at 1 (not milled, no yield loss). `multigrain` had no value at all and was silently
  defaulting to 0.92 — now explicit. Schema default also moved to 0.96.
- **`grossUp` corrected** to `1 / yieldPct` (`mis.ts:32`). It was `1 + (1 - yieldPct)` — the first-order
  expansion of 1/y, close at high yield (1.0400 vs 1.0417 at 0.96) but understating grain badly as
  yield falls (1.20 vs 1.25 at 0.80). Guarded against a zero/missing yield returning Infinity. Pinned
  by a regression test at 0.80, where the two formulas disagree most.
- Combined effect: grain gross-up 1.08 → 1.0417, i.e. **~3.5% less grain COGS on every milled product,
  retroactively across all months** (no month close — see Defect 1).
- Per-variety `yieldPct` baselines were considered and deferred; Tahsin will set them in the UI.

## Two defects, one shared root

Both live in `services/mis.ts` → `latestGrainCost` / `rawCostForKg`:

```
grainCost = finishedKg × recipeFraction × grossUp(cfg.yieldPct) × latestGrainCost(material)
                        └─ theoretical quantity ─┘   └─ undated price ─┘
```

### Defect 1 — the price has no date bound

```ts
GrainLot.find({ orgId, rawMaterialId, unitCost: { $ne: null } })
  .sort({ receivedAt: -1, createdAt: -1 }).limit(1)
cost = lot[0]?.unitCost ?? rm.unitCost ?? 0
```

Newest priced lot **as of now**, not as of the reported month. There is no month close anywhere —
`misMonth.ts` is pure date arithmetic, `MisOverride` is a manual per-line ₹ escape hatch. Every request
recomputes from live data.

So **receiving wheat at a new price silently restates every prior month's wheat COGS.** Past P&Ls do
not reproduce, and rising input prices understate historical margins. On 2026-08-25 one fat-fingered
amaranth receipt (₹1,24,023/kg vs ₹125) became the latest priced amaranth lot and costed *every*
amaranth product ~992× high on *every* report until corrected on 08-27.

The material master is **not** implicated — `rm.unitCost` is only the fallback for a material with no
priced lot at all.

### Defect 2 — the quantity is theoretical

`finishedKg × grossUp(yieldPct)` back-computes grain from finished output via a config yield. Actual
consumption is recorded (`RawMaterialLedger`, with `lotId` + `jobId`) and ignored. Per decision 1 this
must change.

## What the data supports (verified against prod, `millstory-bangalore`, 2026-08-27)

| Fact | Value | Implication |
|---|---|---|
| Dispatched challan lines carrying `jobId` | **372 / 372 (100%)** | The job-less case `rawCostForKg` guards for does not occur. |
| `RawMaterialLedger` rows | carry `lotId`, `jobId`, `reason`, `delta`, dated | **Actual per-lot, per-job consumption already recorded.** No new capture needed. |
| Grain consumption rows | 540 | |
| … drawing a **priced** lot | 412 (76.3%) | Directly valuable. |
| … drawing a lot with **no price** | 128 (23.7%) | Needs the fallback chain. |
| … drawing a **missing** lot | 0 | No referential gaps. |
| Unpriced lots by month | Jun 7, Jul 31, **Aug 5 of 57** | Overwhelmingly legacy; burden shrinking. |
| Unpriced lots with a `poId` | 20 of 43 | Recoverable from the PO line — `inventoryValuation.ts:72` already does this back-fill. |
| Lots missing `receivedAt` | 0 of 162 | A date-bounded lookup is safe. |
| Existing P&L line `raw_wastage` | CM1, `{ kind: 'manual' }` | **The slot already exists**, hand-keyed today. |
| `SubLot.chokerKg` populated | 131 / 190 lots (69%); 91/118 in Aug | Well captured — but see "chokar is the plug" below. |
| `SubLot.grainUsedKg` populated | 49 lots, **all since 2026-08-11**; ~63% of runs since | Capture is new. June/July have none → fallback carries real weight today. |
| Runs balancing exactly (g − f − c == 0) | **45 of 49** | Chokar is the operator's plug figure, not an independent measurement. |
| Measured actual yield | median **96.5%**, p25 95.6, p75 97.5, range 90–99.5 | A real 9.5-point spread — genuine variance to capture. |
| `SubLot.grainLotAllocations` | **0 of 190 populated** | Field exists, nothing writes it. Per-lot attribution within a multi-lot run is unavailable; use `grainLotId`. |
| Channel allocation | `shareOf()` = revenue share, `pnl.ts:212` | A company-wide variance pool needs **no new allocation design**. |

## Design

### Part 1 — date-bound the price (fixes Defect 1)

Add an `asOf` bound so month *M* costs at prices known by end of *M*:

```ts
GrainLot.find({ orgId, rawMaterialId, unitCost: { $ne: null }, receivedAt: { $lte: asOf } })
```

Thread the period end through `latestGrainCost` → `rawCostForKg` / `blendCostForKg` /
`repackCostForKg` and their callers in `mis.ts` and `pnl.ts`. **The `costCache` key must include
`asOf`** or months will poison each other within one request.

Correcting a genuine typo still restates history — that is correct and desired. What stops is a *new
purchase* moving old months.

### Part 2 — period-charged yield variance (fixes Defect 2)

**Source of actual grain: `SubLot`, not the ledger.** The milling forms record `grainUsedKg` (grain in)
and `flourKg` (flour out) per sub-lot, dated, per variety. That measures yield *at the mill*, cleanly
separated from downstream sieving and packing losses — better than inferring it from finished output.

**Chokar is the plug, not the signal.** 45 of 49 measured runs balance *exactly*
(`grainUsedKg − flourKg − chokerKg == 0`), because the entry form shows a live balance diff
(`ProductionRun.tsx:285`) and operators let chokar absorb the remainder. So `chokerKg` carries no
independent information for costing — the two genuinely measured numbers are grain in and flour out.
Chokar remains the right basis for the separate `by_product_sales` credit line, which has real resale
value; it is simply not a yield input.

Per sub-lot milled in the period:

```
actualGrainKg = SubLot.grainUsedKg                        // measured
              ?? SubLot.flourKg × grossUp(cfg.yieldPct)   // fallback when not captured
standardGrainKg = SubLot.flourKg × grossUp(cfg.yieldPct)
variance₹       = Σ over varieties (actualGrainKg − standardGrainKg) × dateBoundedLotCost
```

Note the fallback makes variance **identically zero** for uncaptured runs, which is the honest answer —
an unmeasured run has no observed variance — and avoids inventing one from a stale constant.

Sum to one company-wide ₹ pool for the month and surface it on the **existing `raw_wastage` CM1
line**, changed from `{ kind: 'manual' }` to computed. Allocate across channels through the existing
`allocatedPool` / `shareOf` revenue-share machinery. `MisOverride` already covers every line key, so
the manual escape hatch survives if a computed figure looks wrong.

Reusing `raw_wastage` rather than adding a line matters: a hand-keyed wastage number is almost
certainly someone's estimate of *this same loss*, so a new line would double-count it.

**Period attribution:** pair actual and standard **per job**, attributing the job to the month its
milling completed. Attributing each side by its own row dates creates a boundary artefact — a job
milling 31 Aug and producing sub-lots 1 Sep would book a large positive variance in Aug and a negative
one in Sep.

**Valuing actual consumption** uses the same fallback chain and the `CostGapFlag` precedent: PO
back-fill → material master → flag as uncosted rather than silently booking ₹0.

## Consequences worth accepting knowingly

- **Build-inventory months carry variance for flour not yet sold.** `raw_material` is the standard cost
  of goods *sold*; variance is measured on goods *produced*. Different populations — that is exactly
  what period charging means, and it is what was chosen, but a heavy milling month will show variance
  against lighter sales.
- **Early months may move once on rollout.** A month with no priced lot yet currently borrows a *later*
  lot's price; date-bounding drops it to the master price or ₹0. Run a before/after diff over real
  months before shipping Part 1.
- **Gross margin at total level is unchanged** versus absorbed actual costing. Only the visibility and
  the timing differ.

## Sequencing

1. **Unpriced-lot back-fill** (43 lots, 20 recoverable from their POs). Independently useful; improves
   the quality of both parts. Reuse `inventoryValuation.ts:72`.
2. **Part 1** — date bound. Small, self-contained, testable, and the property needed before any
   historical P&L can be relied on.
3. **Part 2** — variance line. Larger; depends on Part 1's dated cost for valuation.

## Open questions

1. Attributing a job to "the month its milling completed" — confirm the right timestamp (last mill-run
   task completion vs. job completion vs. first consumption row).
2. Should the `raw_wastage` label change (e.g. "Raw Material Wastage & Yield Variance") now that it is
   computed rather than hand-keyed?
3. Negative variance (better-than-recipe yield) — credit COGS, or floor at zero? Crediting is correct
   but a recipe with a pessimistic `yieldPct` would show a standing gain.

## Related

- `services/mis.ts` — `latestGrainCost`, `rawCostForKg`, `blendCostForKg`, `repackCostForKg`
- `services/pnl.ts:212` — `shareOf` / `allocatedPool`
- `services/pnlLines.ts:54` — the `raw_wastage` line
- `services/inventoryValuation.ts:62-97` — per-lot valuation + existing PO price back-fill
- `services/materialPoLifecycle.ts` — `correctPoPrices` (08-27)
- `models/RawMaterialLedger.ts`, `models/SubLotLedger.ts`, `models/GrainLot.ts`
