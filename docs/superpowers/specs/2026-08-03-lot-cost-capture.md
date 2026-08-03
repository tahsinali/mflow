# Lot Cost Capture & Valuation Fallback

**Date:** 2026-08-03
**Branch:** `feat/inventory-debug`
**Trigger:** Inventory Valuation page warns "24 item(s) missing cost — not counted in value".

## Problem

24 items held stock but contributed ₹0 to valuation. Diagnosed against prod data — three
origins, none of which had a cost on the lot:

| Origin | Lots | Cause |
|---|---|---|
| PO receipt | 13 | The receive form's ₹/unit box is optional. It shipped 2026-07-02 but only began **prefilling** from the PO line on 2026-07-16, so before that a receiver had to key each price by hand and often didn't. On 2026-07-11 the *same receipt* captured ₹260 for Cumin and nothing for Turmeric. Every cost-less PO lot predates the prefill (latest 2026-07-15). |
| Standalone inward | 5 | Received 26–27 Jun via an inward form that no longer exists (`recordInwarding` has no `.tsx` caller today). |
| Seed / adjust | 6 | `routes/rawMaterials.ts` minted the `GRN-<code>-000` opening-balance lot with no `unitCost` and no way to supply one. Ongoing — latest 2026-07-30. |

Plus two master-data gaps: `Sealing Tape` has no `PackingMaterial.unitCost`; `Makhana 100g`
FG lots have no `unitSellPrice`. (`Blank 200g pouch - Black` is also unpriced but has no
on-hand, so it stays out of the warning.)

Critically, the price paid for those 13 PO lots **was never lost** — it sits on the PO line.
Valuation simply had no path to it.

## Business rule (confirmed with owner)

Raw material prices vary per purchase. **A lot is valued at what that lot actually cost.**
The pre-set master price is a fallback basis only where no lot-specific price was ever
recorded — never a substitute for one that exists.

### Cost precedence

1. **The lot's own recorded purchase cost** — set at receipt.
2. **The price on the PO the lot came in on** — a real paid price, just stored on the PO.
3. **`RawMaterial.unitCost`** (master/set price) — a catalog estimate, not what was paid.
4. **Nothing** → 0 value + a `missingCost` entry.

Tiers 1 and 2 both report `basis: 'actual'`; only tier 3 is `'standard'`.

**Why tier 2 must outrank tier 3** — they diverge materially in prod:

| Material | PO price (paid) | Master price | Δ |
|---|---|---|---|
| Arrowroot | ₹222 | ₹910 | +310% |
| Bajra | ₹30 | ₹40 | +33% |
| Wheat Khapli | ₹105 | ₹83 | −21% |
| Turmeric Powder | ₹165 | ₹155 | −6% |

Arrowroot is valued 4× high on the master price alone.

### Live lookup, not frozen

Tiers 2 and 3 are resolved on each run rather than written onto the lot.

- **Upside:** no prod backfill, no write to live data. Correcting a price fixes valuation.
- **Accepted tradeoff:** editing a PO or master price retroactively changes historical as-of
  valuations. The as-of banner says so.

### Join safety (measured, not assumed)

`GrainLot` stores `poId` but **no `lineIndex`**, so tier 2 matches the PO line by
`rawMaterialId`. Two risks, both checked against prod:

- Same material on two lines of one PO at different prices → **0 occurrences** across 46 POs.
- Several lots off one PO line (partial receipts; the line holds only the latest price) →
  **2 occurrences**, both with identical prices on both lots, and both lots already carry
  their own cost so the fallback never fires.

Safe today. If a PO ever repeats a material across lines, the lookup silently takes the
first match — persist `lineIndex` at that point.

## Changes

### Backend
1. `routes/rawMaterials.ts` PO receive — falls back to `line.unitCost ?? line.estUnitCost`
   when the receiver leaves the box blank. Guards the tier-1 path going forward.
2. `services/inventoryValuation.ts` — tier 2 + tier 3 fallbacks, and a `basis` field
   (`actual` / `standard` / `mixed`) on each raw/intermediate item.
3. `routes/rawMaterials.ts` `/:id/adjust` — accepts optional `unitCost` for seeded opening
   stock; re-seeding with a price corrects the existing seed lot instead of minting another.

`GrainLot` needs no schema change — `unitCost` already exists.

### Frontend
4. `rawmaterials/api.ts` — `adjustMaterial` takes an optional `unitCost`.
5. `rawmaterials/RawMaterialsStockPage.tsx` — ₹/unit input, shown only when seeding a
   grain's lot 0 (an existing lot already carries its own cost).
6. `inventory/InventoryValuationPage.tsx` — as-of banner no longer claims costs are frozen;
   "set price" / "part set price" tag on standard-valued rows; category shown in the warning.

**Dropped from the original plan:** a cost field on the standalone inward form (that form no
longer exists) and a prod backfill (tier 2 makes it unnecessary for valuation).

## Outcome

| | Before | After |
|---|---|---|
| Missing cost | 24 | **6** |
| Grand total | — | ₹12,97,950 |
| At a real paid price | 25 items | **35 items** (₹6,41,738) |
| At the set price | 8 items | 6 items (₹1,14,585) |

Arrowroot now values at ₹226 (`actual`), not ₹910.

**Remaining 6 — data entry, not code.** No price on record anywhere: Sprouted Green Moong
(15), Foxtail Millet (15), Sprouted Ragi (30), Banana Powder (2), plus `Sealing Tape`
(`PackingMaterial.unitCost`) and `Makhana 100g` (`unitSellPrice`).

## Follow-ups

- **Backfill is still worth doing eventually.** `services/mis.ts:100` reads
  `GrainLot.unitCost` directly with its own fallback chain and cannot see PO prices, so MIS
  costing still misses these lots. Separate change; needs a prod write.
- `Ajwain` renders as `0.10000000000000017` — float accumulation in the ledger sum; round at
  display.

## Verification

- `backend/src/test-inventory-valuation.ts` — 18 tests pass, 6 new: set-price fallback,
  actual-beats-set, mixed basis, neither-available, PO-price fallback, and
  PO-beats-set/lot-beats-both.
- `npx tsc --noEmit` (backend) and `npm run build` (frontend) both clean.
