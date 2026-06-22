# Inventory Valuation (v1) — Design

**Date:** 2026-06-22
**Status:** Design approved (Tahsin, 2026-06-22). Not yet planned/built.
**Scope:** Backend (lot-cost capture + a valuation derivation service + one read route) and frontend
(a manager-only valuation report page). Read-only; no new ledger or snapshot models.
**Purpose tier:** "**A now, B later**" — v1 is a working-capital *"cash tied up in stock"* view by
category. **Per-product / per-batch COGS & margin is explicitly deferred ("B later")**, as is
valuation of the produced categories ("C later"). See `BACKLOG.md` §2 → "Costing / inventory valuation".

## Problem

MillStory has no view of how much money is tied up in inventory. Cost data exists only partially:
grain raw materials are lot-tracked but lots carry **no cost**; packing materials have neither lots
nor a cost field; spices/makhana aren't yet modeled as cost-bearing raw materials at all. The goal is
a periodic, on-demand report of **inventory value on hand, broken out by category**, starting with the
two categories that represent actual cash purchases.

## Decisions (locked this session)

- **v1 values the two PURCHASED categories only:**
  | Category | Contents | Valuation basis |
  |----------|----------|-----------------|
  | **Raw materials** | grain + bulk spices + makhana (all cost-bearing `RawMaterial` lots) | **actual lot cost** — Σ(lot remaining × that lot's purchase `unitCost`) |
  | **Packing materials** | pouches, labels, consumables | **standard cost** — on-hand qty × `PackingMaterial.unitCost` |
- **Produced categories are OUT of v1:** intermediate goods (in-house milled/sieved flour) and
  finished goods (packed-not-dispatched) require a cost roll-forward (grain + packing through yield) →
  deferred as **"C later"**. The report shows only raw + packing in v1.
- **Mixed valuation basis is intentional:** raw materials swing with mandi prices and are lot-tracked,
  so they get *actual lot cost*; packing (pouches/labels) is stable-priced and has no lots, so a single
  *standard catalog cost* is enough. The report labels packing as "at standard".
- **On-demand only — no snapshots.** Value is computed live from the ledgers each time the report is
  opened. Historical month-over-month snapshots are deferred (would pair better with "C later" so the
  trend is complete).
- **Only AVAILABLE (open-lot) stock is valued in v1.** Quarantined-pending-QC lots have no
  `RawMaterialLedger` rows yet (the receipt is withheld until QC release), so they are naturally
  excluded. **Known limitation:** cash was spent on quarantined stock but it is not counted until QC
  release; acceptable for v1, revisit if material.
- **Single currency (INR).** Multi-currency / landed-cost / freight remain out of scope (per M5).

## Dependencies & build order

This feature is **downstream of M5** and must be built last in this chain:

1. M5 raw-material model + lots + ledger — **done** (Slices 1–2, deployed).
2. **M5 Slice 3 — vendor-invoice ingestion (PDF)** — the primary path that captures per-lot cost.
   Vendors issue PDF invoices; ingestion parses them (reusing the PO-ingestion stack) and stamps cost
   onto the created lots. **Build before valuation.**
3. **M5 Slice 4b reversal** — spices/makhana inwarded as cost-bearing `RawMaterial` lots (not the
   quantity-only intermediate-goods `StockAdjustment`). Required so they appear in the raw-materials
   category with a cost. **Build before valuation.**
4. **This valuation v1** — reads the lot costs the above produce.

## Data model changes (additive, small)

### `GrainLot.unitCost` (new field)
Purchase cost per unit, stamped **at receipt** by every inwarding path:
- **Invoice ingestion (primary):** the reviewed per-line unit cost from the vendor PDF.
- **PO-receive:** the PO line's unit price.
- **Manual inwarding:** entered in the inwarding form.

`GrainLot` already holds `qtyReceived`; remaining is derived from `RawMaterialLedger`. `unitCost` is
the only new field. A lot with no `unitCost` is valued at 0 and surfaced (see Missing-cost guard).

### `PackingMaterial.unitCost` (new field)
Standard cost per unit, set on the packing catalog (Raw/Packing Materials config). Packing has no
lots, so this single catalog cost is the basis. `MaterialLedger` is unchanged (no per-row cost).

### No new models
On-hand stays fully derived (`RawMaterialLedger` for raw, `MaterialLedger` for packing). No snapshot
model, no valuation ledger.

## Computation — `services/inventoryValuation.ts`

A derivation service (pure where possible; DB reads at the edges):

- **Raw materials:**
  1. Load this org's `RawMaterialLedger` rows → remaining per lot via existing
     `computeRemainingByLot` (only open lots have rows → quarantined excluded).
  2. Load `GrainLot` docs → map `lotId → { rawMaterialId, unitCost }`.
  3. Per lot: `value = remaining × unitCost`. Sum per material and into the raw-category total.
- **Packing materials:**
  1. On-hand per material = Σ `MaterialLedger.delta` (existing pattern).
  2. `value = onHand × PackingMaterial.unitCost`. Sum into the packing-category total.
- **Missing-cost guard:** any lot or packing material with no `unitCost` (or `0`/null) contributes 0
  to value **and** is collected into a `missingCost` list (`{ category, name, onHand }`) so the report
  shows "N items missing cost" rather than silently undercounting.
- Output shape:
  ```ts
  {
    asOf: Date,
    grandTotal: number,
    categories: {
      raw:     { total: number, items: { materialId, name, onHand, value }[] },
      packing: { total: number, items: { materialId, name, onHand, unitCost, value }[] },
    },
    missingCost: { category: 'raw' | 'packing', name: string, onHand: number }[],
  }
  ```

## Route — `routes/inventory.ts` (new, mounted at `/inventory`)

- **`GET /inventory/valuation`** — `requireAuth`; **manager-only** (`plant_manager`, `ops_manager`);
  `orgId` from `res.locals`; returns the computed shape above. Opaque error code on failure;
  org-scoped reads only (IDOR-safe). Read-only — no writes.

## Frontend — `frontend/src/inventory/`

- **Inventory Valuation report page** (manager-gated nav, under **Inventory**): category cards (raw
  total, packing total, grand total), a per-material drill-down table per category, an "as of <time>"
  stamp, a "packing valued at standard cost" note, and the missing-cost notice when non-empty.
- Add the `unitCost` field to the **packing catalog** editor (and ensure the **raw inwarding /
  invoice-review** forms capture lot `unitCost`, per the dependency slices).

## Error handling

- Append-only ledgers; on-hand/remaining derived (no drift). Valuation is a pure read.
- Org-scoped everywhere; manager-only.
- Missing cost → value 0 + visible notice (never hidden).
- Quarantined stock excluded (documented limitation).

## Verification

Backend assertion suites (add to `npm test`):
1. **Raw actual-lot-cost:** two lots of one material at different `unitCost`, partially consumed →
   value = Σ(remaining × that lot's cost); exhausted lot contributes 0.
2. **Packing standard cost:** on-hand × `PackingMaterial.unitCost`.
3. **Missing-cost guard:** a lot/material with no `unitCost` → 0 value + an entry in `missingCost`.
4. **Quarantined excluded:** a quarantined lot (no ledger rows) contributes 0.
5. **Tenancy:** another org's lots/materials never appear.
6. **Route contract (L2):** `GET /inventory/valuation` role-gated (non-manager denied) + multi-tenant
   isolation.

Manual / live:
7. After Slice 3 + 4b: ingest a vendor PDF invoice → lot gets a cost → open the report → raw category
   shows the value; set a packing `unitCost` → packing category shows the value; a costless lot shows
   in the missing-cost notice.
8. Frontend `npm run build` clean; backend `npx tsc --noEmit` clean.

## Out of scope (later)

- **Produced-category valuation ("C later"):** intermediate (in-house flour) + finished goods via cost
  roll-forward through yield.
- **Per-product / per-batch COGS & margin ("B later").**
- Stored periodic snapshots / value-over-time trend.
- Multi-currency, landed cost, freight; packing lot-level actual costing.
