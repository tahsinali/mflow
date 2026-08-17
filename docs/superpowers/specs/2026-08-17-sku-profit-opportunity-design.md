# SKU Profit Opportunity Dashboard — Design

**Goal:** A `plant_manager`-only dashboard that ranks SKUs by profit ₹ contributed over a chosen date range, with a per-client breakdown per SKU, so Tahsin can decide which SKUs to drop and which to promote. Computed off **demand** (client POs), not actual dispatch — "profit opportunity" represents what the order book is worth, not what already shipped.

**Why demand-based, not dispatch-based:** MFlow already has a per-client, per-calendar-month realized P&L (`/reports/pnl`, the "MIS" page) built off actual `Challan` dispatches with a full CM1→CM2→EBITDA waterfall. That page already answers "how did we actually do, by client, this month." This dashboard answers a different question — "what does my current order book look like, SKU by SKU, and is it worth keeping" — which is a demand-side, product-first view, and doesn't need the payroll/opex/SG&A machinery the MIS page carries. It reuses the *low-level* per-unit cost helpers from `mis.ts` (`rawCostForKg`, `repackCostForKg`, `blendCostForKg`, `packingCostPerUnit`) but neither modifies nor extends `mis.ts` or `pnl.ts` — those stay exactly as they are for the existing MIS page.

## Data source

`PoDraft` — the model backing the existing Demand Dashboard (`/demand`, shown to users as "SO" cards). Each `PoDraft.lines[]` entry already carries everything needed to cost it without joining `Challan` or `ClientSkuMapping`:

- `clientSku`, `qty` (units ordered), `unitPrice` (₹/unit, null if the PO didn't carry one)
- `grainVariety`, `packSizeGrams`, `packForm`, `productionMode` (`in_house` | `outsourced` | `repack`) — the *determined* mapping fields, set during PO review
- top-level `PoDraft.clientGstin`, `clientName`, `dispatchTargetDate` (the field that drives all scheduling/display for a PO, per its own doc comment)

**Scope filter:** `status ∈ {review, created, completed}` (all non-discarded/non-expired demand — the full order book, fulfilled or not) and `dispatchTargetDate` within the requested range.

## Computation (`services/skuProfit.ts`, new file)

For each qualifying line:

1. `finishedKg = qty × (packSizeGrams / 1000)`
2. Resolve `cfg` via `getConfigByVariety(orgId, line.grainVariety, cfgCache)` (same helper `mis.ts`/`pnl.ts` use)
3. Cost:
   - `productionMode ∈ {repack, outsourced}` → `repackCostForKg`
   - else if `cfg.productType === 'blend'` (or has a `blendRecipe` with no `milledRecipe`) → `blendCostForKg`
   - else → `rawCostForKg` (pass `{ grainVariety: line.grainVariety }` in place of a `ProductionJob` — `rawCostForKg` only reads `.grainVariety` off it, matching how `blendCostForKg`'s `intermediate` branch already calls it without a real job)
   - plus `packingCostPerUnit(orgId, line.clientSku, bomCache) × qty`
4. `revenue = qty × (line.unitPrice ?? 0)`
5. `profit = revenue − rawCost − packingCost`; `marginPct = revenue > 0 ? profit / revenue : 0`

**No outward logistics.** Logistics is a cost incurred at dispatch; demand hasn't dispatched yet, so it has no place in an "opportunity" figure. (This also removes the allocation question the realized-dispatch version of this design would have needed — nothing to allocate.)

**Data-gap discipline** (same taxonomy as `mis.ts`/`pnl.ts` — exclude, don't silently zero):

- `unpriced` — `unitPrice` is null or 0 while `qty > 0` (revenue would be understated, and the SKU would look artificially unprofitable)
- `uncosted` — no `RawMaterial` cost master resolves for the line's variety/recipe
- `zero_raw_cost` — a cost master resolved but priced ₹0 (never a legitimate real cost)

Flagged lines are excluded from every total and counted in a `costGapFlags[]` list the UI surfaces — a data gap must never quietly read as "this SKU is a loss."

**Grouping:** cell = `(clientGstin, clientSku)`. Roll up two ways from the same cells:

- **By SKU** (primary/default): sum every client's cells for that `clientSku`. This is what's ranked.
- **By client, within a SKU**: the cells under that SKU, for the expandable drill-down (e.g. "Ragi Atta is profitable for Zomato but losing money on Firstclub's negotiated price").

## API

`GET /reports/sku-profit?range=&from=&to=`

- Money-gated: `hasMoneyAccess(res)` → `403 { error: 'forbidden' }` (same convention as `/reports/pnl`). **This is a new, separate gate from `/demand`**, which is deliberately ungated (no ₹) and visible to `ops_manager` too — profit ₹ must never ride along on that existing response.
- `range` reuses the same preset vocabulary `routes/demand.ts`'s `resolveRange` already defines (`today`, `yesterday`, `last7`, `mtd`, `custom` with `from`/`to`), for UI consistency with the Demand Dashboard the user already knows. Default `last7`.

```ts
interface SkuProfitClientRow {
  clientGstin: string; clientName: string
  units: number; revenue: number; rawCost: number; packingCost: number; profit: number; marginPct: number
}
interface SkuProfitRow {
  clientSku: string; productLabel: string
  units: number; revenue: number; rawCost: number; packingCost: number; profit: number; marginPct: number
  clients: SkuProfitClientRow[]        // per-client breakdown, same shape rolled up
}
interface SkuProfitReport {
  from: string; to: string             // IST calendar days, inclusive
  skus: SkuProfitRow[]                 // sorted by profit desc
  totals: { units: number; revenue: number; rawCost: number; packingCost: number; profit: number; marginPct: number }
  costGapFlags: CostGapFlag[]          // reused type from mis.ts
}
```

## UI

New page under Reports (money-gated nav entry, alongside the existing MIS/P&L entry) — e.g. "Profit Opportunity."

- Date-range picker matching the Demand Dashboard's preset chips (Today / Yesterday / Last 7 / MTD / Custom).
- A SKU table sorted by profit ₹ descending by default (sortable to margin% / units), columns: SKU, revenue, raw cost, packing cost, profit ₹, margin %, units.
- Click a SKU row to expand its per-client breakdown inline.
- A visible banner/count when `costGapFlags` is non-empty (e.g. "3 lines excluded — missing price or cost master") linking to the flagged lines, so gaps are never silently invisible.

## Testing

- `test-sku-profit.ts`: seeded org with `PoDraft`s across `review`/`created`/`completed`/`discarded` (discarded excluded), a repack line, a blend line, a line with null `unitPrice` (flagged `unpriced`, excluded from totals), a line with no `RawMaterial` master (flagged `uncosted`). Assert: SKU rollup sums match the sum of its per-client rows; totals reconcile; `resolveRange`-style date filtering only includes lines whose `dispatchTargetDate` falls in range.
- Route contract: `403` without money access; `200` shape; default range is `last7`.
- Backend gate: `npx tsc --noEmit`. Frontend gate: `npm run build`.

## Deferred (not in this pass)

- Realized (dispatch-based) SKU profit — the existing `/reports/pnl` already covers realized, per-client, per-month economics; a dispatch-based SKU view can be added later if needed, reusing the same low-level cost helpers.
- Outward logistics attribution (only meaningful once dispatch is in scope).
- Trend/comparison against a prior period (v1 shows one range at a time).
