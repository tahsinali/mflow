# Packing Materials (PM) Inventory & Procurement — Design

**Date:** 2026-06-17
**Status:** Approved (brainstorm) — ready for implementation plan
**Repo:** `~/code/mflow`

## Problem

The floor packs flour into pouches with labels, but the **packing materials** (pouches,
labels, etc.) are not tracked anywhere. The team has no signal when a material is running
low, no way to raise a purchase, and receipts are informal. We need a closed procurement
loop: **track on-hand → alert when low → create a vendor PO (as a PDF) → receive goods →
make them available to the packing team.**

This is the *materials* counterpart to the existing **intermediate-goods (flour) stock**
feature. Flour stock is *derived* because flour has an in-system source (sieving). Packing
materials are *bought then consumed* with no internal source, so they need a real inventory
ledger instead.

## Scope

**In scope (v1):**
- Packing-material catalog + per-item config (vendor, thresholds, par, BOM).
- Derived consumption from actual packing, with packer substitution and misprint scrap.
- Reactive (on-hand threshold) + proactive (planned-demand) low-stock alerts.
- Manual low-flagging for bulk consumables.
- Vendor catalog (first vendor model in the app).
- Purchase orders: draft → plant-manager approval → **PDF generation** → receive (partial).
- Manual stock-in for ad-hoc/local purchases.

**Out of scope (v1):**
- Casing sacks and cartons (explicitly dropped from material tracking).
- Receipt-time accept/reject (incoming QC) split — damage handled via write-off adjustment.
- Auto-emailing POs to vendors — PDF is generated and sent out-of-band.
- Multi-sourcing (one preferred vendor per item; reassignable).
- Many-to-many role assignment — its own follow-up spec (see Dependencies). PM is built
  role-gated and stays forward-compatible.

## Material taxonomy

| Category | Keyed by | Tracking | Notes |
|----------|----------|----------|-------|
| `printed_pouch` | size × product-SKU | derived | artwork pre-printed |
| `blank_pouch` | size | derived | generic; used with a label |
| `front_label` | product-SKU | derived | per-SKU artwork |
| `back_label` | product-SKU | derived | per-SKU; **high misprint waste** (wrong batch code) |
| `consumable` | item | manual | packing tape, masking tape, ink cartridges, **bar-code paper rolls** |

- **Derived** items auto-decrement from actual packing.
- **Manual** consumables are bulk-supply (a roll yields thousands of labels); any staff can
  flag them low. No per-unit derivation.
- Staff can add new items in either category via the config UI.

## Data model (new, PM-specific)

All new Mongoose models, `orgId`-scoped, following existing security rules (`orgId`/`createdBy`
from `res.locals`, explicit field allowlists, no `...req.body`).

### `PackingMaterial` (catalog + config)
- `orgId`, `category`, `name`, `size?`, `productSku?`
- `tracking`: `'derived' | 'manual'`
- `unit`: e.g. `'pieces'`, `'rolls'`
- `preferredVendorId`
- `parLevel`, `amberThreshold`, `redThreshold` (out = 0)
- `orderMultiple` (optional, default `1`)
- `active`

### `Vendor`
- `orgId`, `name`, `address`, `gstin?`, `contact?` (phone/email), `active`

### `MaterialLedger` (append-only, signed — the single source of on-hand)
- `orgId`, `materialId`, `delta` (signed number)
- `reason`: `'receipt' | 'consumption' | 'misprint' | 'stock_in' | 'write_off'`
- `jobId?`, `poId?` (refs)
- `note?`, `createdBy`
- **On-hand(item) = Σ delta** over all entries for that item.

### `MaterialBom` (default materials per SKU)
- `orgId`, `productSku`
- `lines`: `[{ materialId, qty, isDefault }]`
- BOM is the **default suggestion** the packer sees; actual consumption records what was picked.

### `MaterialPO`
- `orgId`, `vendorId`, `poNumber`
- `lines`: `[{ materialId, qtyOrdered, qtyReceived }]`
- `status`: `'draft' | 'approved' | 'sent' | 'partially_received' | 'received' | 'closed'`
- `createdBy`, `approvedBy?`, `approvedAt?`, `pdfGeneratedAt?`

### `PackTally` extension
- Add `materialsUsed?: [{ materialId, qty }]` to the fill/seal entry. Logging the entry also
  writes the corresponding `consumption` ledger deltas.

## Consumption & on-hand

1. At **fill/seal**, the packer's `PackTally` entry is **pre-filled with the BOM default**
   material(s) for that SKU. One tap confirms; substitution swaps the picked item (e.g. out
   of printed pouch → blank pouch + label). **Consumption records what was actually picked.**
2. A separate **"scrapped N back labels"** quick action writes a `misprint` ledger delta and
   feeds a per-SKU **misprint-rate** stat.
3. Substituting off a primary material auto-raises / confirms that material's low flag.
4. On-hand is always derived from the ledger; it depletes only on **actual** packing, never on
   planned quantity.

## Alerts (reuse `SystemFlag`)

- **Reactive (threshold):** on-hand vs item thresholds → `low_stock` SystemFlag, severity
  `info` (amber) / `warning` (red) / `critical` (out).
- **Proactive (planned-demand look-ahead):** `shortfall = onHand − Σ(BOM × scheduled jobs over
  horizonDays)`; if negative → flag "short for this week's plan." Reuses the flour stock
  projection's horizon config. **This is a projection layered on on-hand, never a decrement.**
- **Manual consumables:** any staff hits "flag low" → `low_stock` SystemFlag.

## Procurement

1. Low items → system drafts a **`MaterialPO` per vendor** (one PO bundles all of that
   vendor's low items). Suggested qty per line = `parLevel − onHand`, rounded up to
   `orderMultiple`; **editable**.
2. `inventory_manager` reviews/edits the draft.
3. **`plant_manager` approves** (may also edit quantities) → status `approved`.
4. **Generate PO PDF** via `pdfkit` (server-side): org letterhead, vendor block, line items,
   quantities, PO number, date. Status → `sent`.
5. PDF is sent to the vendor **out-of-band** (WhatsApp/email by the inventory_manager). No
   auto-email from the app.

## Receiving

- **Partial deliveries supported:** enter received qty per PO line → `receipt` ledger delta
  (+) → immediately available to the packing pick-list. PO → `partially_received` until fully
  received or closed short by the inventory_manager.
- **Damage:** handled via a `write_off` ledger delta (no receipt-time accept/reject split).
- **Manual stock-in:** `stock_in` ledger delta (+) for ad-hoc/local cash purchases with no PO.

## Config & integration

- BOM, thresholds, par/MOQ, and vendors are edited in a **DB-backed config UI** (like
  `/sku-catalog`), not a code file — non-technical staff enter BOMs.
- **New-SKU hook:** when PO ingestion determines a *new* product-SKU, raise a `needs_bom`
  SystemFlag prompting BOM entry for that SKU. Piggybacks on the existing `needs-config`
  determination flow.
- **Role gating:**
  - `inventory_manager`: catalog, BOM/threshold/vendor config, draft PO, receive, stock-in.
  - `plant_manager`: approve PO (in addition to all inventory_manager actions).
  - `packer`: material-confirm on fill/seal + scrap back labels (inside packing only).
  - Any staff: flag a manual consumable low.

## UI surfaces (new routes, linked from `/admin`)

- **`/materials`** — catalog with live on-hand + amber/red/out status + manual "flag low".
- **`/materials/config`** — BOM per SKU, thresholds, par/MOQ, vendors.
- **`/materials/po`** — draft / approve / generate PDF / receive POs.
- Packing screens gain the material-confirm step and the "scrap back labels" action.

## PDF generation

- **`pdfkit`, server-side.** Programmatic one-page PO, no headless browser, small dependency.
  Server owns the PO number and data. The generated PDF is streamed for download and the
  generation timestamp recorded on the `MaterialPO`.

## Dependencies & forward-compatibility

- **Multi-role assignment** (many roles per account; admin assigns/removes) is a *separate*
  follow-up spec — already on the BACKLOG as the Week-8 "individual user accounts +
  role-assignment UI" item. PM gates by *role*, so when multi-role lands, overloaded accounts
  (e.g. a supervisor also holding `inventory_manager`) get PM screens with no rework.

## Open items for spec review

- **`orderMultiple` / MOQ rounding** is included as optional (default 1). Confirm whether
  pouches/labels actually come in fixed bundle sizes worth rounding to, or drop the field.

## Build phasing (rough — detailed in the plan)

1. Catalog + ledger + on-hand + config UI (`PackingMaterial`, `MaterialLedger`, `MaterialBom`,
   `Vendor`, `/materials`, `/materials/config`).
2. Consumption: BOM default + packer pick at fill/seal + misprint scrap.
3. Alerts: reactive thresholds + manual flagging; then proactive demand projection.
4. Procurement: draft PO → approval → `pdfkit` PDF.
5. Receiving: partial receipts + manual stock-in.
6. New-SKU `needs_bom` hook into PO ingestion.
