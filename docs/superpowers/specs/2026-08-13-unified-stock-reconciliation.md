# Unified Stock Reconciliation — Design Spec

**Date:** 2026-08-13
**Status:** Approved (design decisions locked with Tahsin)
**Owner:** Tahsin Ali

## Problem

We shipped "reconcile to physical count" for **intermediate goods (the flour pool)** on the Stock page: a plant manager counts physical flour, enters the kg, and the system writes the book on-hand *down* to that count against the oldest lots (FEFO), stamping `SubLot.writeOffKg`. Preview → Commit, no writes until commit.

The other four inventory types have **only** a manual signed ± adjustment form — no reconcile-to-physical-count flow:

- **Raw materials** (grain) — `RawMaterialLedger`, lot-based.
- **Additives / repack items** — also `RawMaterialLedger` (same store, different `category`).
- **Finished goods** — `FinishedGoodsLedger`, lot-based (each lot = a batch/SKU).
- **Packing materials** — `MaterialLedger`, **material-level, no lots**.

We want the same reconcile UX for all of them.

> **Naming note:** what shipped is a *point-in-time physical-count truth-up*, not a date-range "period" reconciliation. There is no reconciliation-period model. This spec keeps that semantics — "reconcile" = truth book to a physical count *now*.

## Decisions (locked)

1. **One generic engine.** A single reconcile interface + one route pair + one FEFO primitive + one UI panel. Each inventory type gets a thin **adapter** implementing a common contract. (Chosen over per-type copy-paste.)
2. **Bidirectional, all five (including flour).** Reconcile handles both directions:
   - **Shrinkage** (book > physical): write the book down.
   - **Overage** (physical > book): book a positive correction. This is a **behavior change for flour**, which today only writes down.
3. **Unify all five into the engine**, including refactoring the live flour path to route through it. The existing flour service (`planVarietyReconcile`/`commitVarietyReconcile`) and its routes (`/stock/reconcile[/commit]`) are **kept working** (the deployed frontend and old cached bundles call them), extended for bidirectional overage, and **wrapped** by the flour adapter — least-risk unification.
4. **No new persistence model.** The existing ledgers/adjustments ARE the audit trail. Every reconcile write carries a `physical reconciliation YYYY-MM-DD` note (or `adjustReason`). A dedicated `StockReconciliation` batch/undo record is a deliberate **non-goal** (future work if undo is ever needed).
5. **Remove the manual ± adjustment forms from all four stock pages.** Reconcile is strictly more general — any manual delta is expressible as `physical = book ± delta`, so the manual forms are now redundant surface area, not a distinct capability. The forms (flour's "Adjust Milled Flour Stock", additive/repack's `MaterialAdjustForm` ×2, raw materials', finished goods', and packing's "Update stock") are **deleted from the frontend**, replaced entirely by `ReconcilePanel`. **Backend adjust endpoints are kept** (`POST /stock/adjustments`, `/raw-materials/:id/adjust`, `/raw-materials/lots/:lotId/adjust`, `/materials/stock-in`, `/finished-goods/lots/:lotId/adjust`) — out of caution, since other flows/scripts may call them directly; only their UI entry points are removed.
6. **Reconcile routes widened to `plant_manager` OR `inventory_manager` OR `supervisor`.** The manual forms being removed were gated `INV_ROLES` (plant_manager + inventory_manager) on raw/FG/packing, and the wider `STOCK_ROLES` (+ops_manager +supervisor) on flour. Deleting those forms without widening reconcile would strip inventory_manager of all UI stock-correction ability — a real capability regression — and, per whole-branch review, would also 403 supervisor on flour (`sonu@`/`raja@`, who had it via the old flour form). Both confirmed with Tahsin; supervisor access was widened uniformly across all four categories rather than per-category, for one predictable gate. The **new generic** `/stock/reconcile/:category/*` routes (Task 6) check `plant_manager` OR `inventory_manager` OR `supervisor`. The **pre-existing legacy** flour routes (`POST /stock/reconcile`, `POST /stock/reconcile/commit`, already live pre-plan) are left `plant_manager`-only — they are a pure back-compat shim for old cached bundles; the rebuilt frontend never calls them (StockView's flour section now uses the generic `category="flour"` panel).

## Persistence per category (necessarily differs; the interface hides it)

| Category (`category`) | Reconcile item (`itemId`) | Grouping unit | Shrinkage (gap > 0) | Overage (gap < 0) | FEFO? |
|---|---|---|---|---|---|
| `flour` | grain variety | kg | `SubLot.writeOffKg` `$inc` FEFO (oldest/expired first) | `+StockAdjustment` (deltaKg, reason `found_stock`) | yes |
| `raw` (grain, additive, repack) | `rawMaterialId` | material `unit` | `−RawMaterialLedger` `adjustment` rows FEFO across the material's lots | `+RawMaterialLedger` `adjustment` on the seeded adjustment lot (`GRN-…-000`) | yes |
| `finished_goods` | FG lot `_id` | units | `−FinishedGoodsLedger` `adjustment` on that lot | `+FinishedGoodsLedger` `adjustment` on that lot | n/a (single lot) |
| `packing` | `materialId` (PackingMaterial) | material `unit` | `−MaterialLedger` `adjustment` | `+MaterialLedger` `adjustment` | n/a (no lots) |

Book on-hand is already derived by summing these stores (`computeStock`, `computeOnHandByMaterial`, `computeOnHandByLot`, `computeOnHand`), so on-hand self-corrects after commit — no cache to invalidate.

**Reason on reconcile rows:** ledger `reason` = `'adjustment'` (the row-kind enum); the human reason = the shared `data_correction` label surfaced as a note/`adjustReason` of the form `physical reconciliation YYYY-MM-DD`. Flour overage uses `StockAdjustment.reason = 'found_stock'` to match the existing found-stock semantics that `computeStock` already sums.

## The engine contract

### Shared types (`backend/src/services/reconcile/types.ts`)

```ts
export type ReconcileCategory = 'flour' | 'raw' | 'finished_goods' | 'packing'

// A FEFO write-down line (shrinkage tied to a specific lot).
export interface ReconcileWriteOff { lotId: string; label: string; qty: number; expired: boolean }

// One reconcilable item as shown in the panel's picker.
export interface ReconcileItem { itemId: string; label: string; unit: string; bookOnHand: number }

// The dry-run/commit result. `writeOffs` is populated for lot-based shrinkage (flour/raw); FG/packing and
// all overages express the whole delta through `correction` instead. `gap = bookOnHand - physicalQty`.
export interface ReconcilePlan {
  category: ReconcileCategory
  itemId: string
  label: string
  unit: string
  bookOnHand: number
  physicalQty: number
  gap: number                       // book − physical; >0 shrink, <0 overage, 0 balanced
  writeOffs: ReconcileWriteOff[]    // FEFO shrink allocation; [] for FG/packing/overage
  correction: number                // signed grouping-level delta not tied to a lot (overage>0, residual-shrink<0)
  residual: number                  // shrink that couldn't tie to a lot (≥0; ~0 except flour edge)
  resultingOnHand: number
}

export interface ReconcileAdapter {
  category: ReconcileCategory
  plan(orgId: string, itemId: string, physicalQty: number): Promise<ReconcilePlan>
  commit(orgId: string, itemId: string, physicalQty: number, userId: string): Promise<ReconcilePlan>
}
```

> **No `listItems` / `/items` endpoint.** The panel's item picker is populated from data the parent page already loads (varieties with on-hand, materials, FG lots). Each parent maps its existing rows to `ReconcileItem[]` and passes them as a prop. This avoids a redundant fetch and sidesteps the grain-vs-additive-vs-repack subfilter (all three reuse `category="raw"`).

### Shared FEFO allocator (`backend/src/services/reconcile/allocate.ts`)

Pure helper reused by the flour and raw adapters (flour already has `walkLotRemaining`; this generalises the "spread a shrink gap across FEFO lots" step so both adapters share it):

```ts
export interface FefoLot { lotId: string; label: string; remaining: number; expiresAt: Date | null; expired: boolean }

// Allocate a positive shrink `gap` across lots already sorted FEFO. Never drives a lot negative.
// Returns the per-lot write-offs and the residual gap that no lot could absorb.
export function allocateShrink(
  gap: number, lotsFefo: FefoLot[],
): { writeOffs: ReconcileWriteOff[]; residual: number }
```

### Registry (`backend/src/services/reconcile/index.ts`)

```ts
const ADAPTERS: Record<ReconcileCategory, ReconcileAdapter> = {
  flour: flourAdapter, raw: rawAdapter, finished_goods: finishedGoodsAdapter, packing: packingAdapter,
}
export function reconcileAdapter(category: string): ReconcileAdapter | null
```

### Routes (`backend/src/routes/stock.ts`, generic; `plant_manager` OR `inventory_manager` OR `supervisor`)

- `POST /stock/reconcile/:category/preview` body `{ itemId, physicalQty }` → `ReconcilePlan` (dry-run).
- `POST /stock/reconcile/:category/commit` body `{ itemId, physicalQty }` → `ReconcilePlan` (applies).

Validation: unknown category → 400 `invalid_category`; missing itemId → 400 `item_required`; non-finite/negative physicalQty → 400 `invalid_physical`. Errors logged server-side, opaque codes to client (`reconcile_failed`).

**Back-compat:** the existing `POST /stock/reconcile` and `POST /stock/reconcile/commit` (flour, `{variety, physicalKg}` → old `ReconcilePlan` shape) are **retained unchanged** for one release so cached old frontends keep working. They call the same (now bidirectional) `planVarietyReconcile`/`commitVarietyReconcile`.

### Frontend

- One generic `frontend/src/stock/reconcile.ts` API layer: `reconcilePreview(category, itemId, physicalQty)`, `reconcileCommit(category, itemId, physicalQty)`, plus the shared `ReconcileItem`/`ReconcilePlan` TS types.
- One generic `<ReconcilePanel category={…} title items={…} onDone={…} />` component (generalised from the flour panel): item `<select>` (from the `items` prop) + physical-count input + Preview → renders `writeOffs` (if any) or the single `correction`, both shrink and overage, resulting on-hand → explicit Commit.
- Wired into: `StockView` (flour section — replaces the flour-specific panel; plus additive + repack sections via `category="raw"`), `RawMaterialsStockPage` (grain, `category="raw"`), `FinishedGoodsStockPage` (`category="finished_goods"`), `MaterialsView` (packing, `category="packing"`).

## Behavior details / edge cases

- **Balanced** (`gap === 0`): no writes; panel shows "Book matches physical." Commit is a no-op returning the plan.
- **Overage** always books a single grouping-level positive correction (never a lot write-off). For `raw`, this reuses the existing seed-adjustment-lot path (`GRN-…-000`). For `flour`, a `StockAdjustment` row.
- **Raw shrink residual** is structurally ~0 (book = Σ lot remaining). If a race leaves a tiny residual, it surfaces in `residual` and the panel tells the manager to adjust manually (matches flour's existing residual copy).
- **FG/packing** never use FEFO — a single signed `adjustment` row. `writeOffs` is `[]`; the panel shows the single correction line.
- **Role gate:** the new generic reconcile routes are `plant_manager` OR `inventory_manager` OR `supervisor` (Decision 6, revised post-review) — since the manual forms they replace are gone, reconcile must remain reachable by whoever previously used those forms. Widened uniformly across all four categories rather than per-category (raw/finished_goods/packing's old manual forms were plant_manager/inventory_manager only; flour's was the wider STOCK_ROLES) — one predictable gate, confirmed with Tahsin. Frontend: `StockView`/`RawMaterialsStockPage`/`FinishedGoodsStockPage` render the panel unconditionally to whoever can view the page (already includes supervisor); `MaterialsView` (packing) gates its panel on a `canReconcile` check distinct from the page's `isInv` (which still governs unrelated config/leftovers UI).
- **Test-data:** reconcile writes ledger/adjustment rows scoped by `orgId`; no `isTest` tagging (these are corrections to real stock, same as the existing adjust paths).

## Non-goals

- No date-range/period reconciliation, no reconciliation snapshot/history model, no multi-row undo.
- No change to how on-hand is computed or displayed.
- No removal of the backend adjust endpoints themselves (Decision 5) — only their frontend forms.
- Packing gains no lot dimension.

## Testing

Mirror `backend/src/test-reconcile-stock.ts` (service-level, unique per-test `orgId`, `connectDB()`, direct service calls) and `backend/src/test-reconcile-routes-contract.ts` (HTTP contract via `as(identity)`/`expectDenied`). Vitest auto-globs `src/**/test-*.ts`. Each adapter gets a service test (shrink FEFO, overage, balanced, dry-run-no-write, commit-writes) and the generic routes get a contract test (auth 403 for non-PM, 400 validation, preview-no-write, commit-writes, per category). Flour regression: existing `test-reconcile-*.ts` must stay green after the bidirectional extension.
