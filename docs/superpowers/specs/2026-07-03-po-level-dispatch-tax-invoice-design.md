# PO-level dispatch, tax invoice, and Dispatch History (Sales Orders + GRN + MLOT)

**Date:** 2026-07-03
**Status:** Design — awaiting review
**Owner:** Tahsin Ali

## Motivation

The dispatch → challan → GRN flow is confusing and structurally inconsistent:

- **No customer-PO entity.** A customer PO exists only as a `poNumber` **string scattered across jobs**
  (`MaterialPo` is *procurement*, unrelated). There is nowhere to hold PO status, its GRN, or its
  accounting rollup.
- **Consolidation leaks into accounting.** Jobs are merged across POs for *production* efficiency (one
  job mills grain for several POs via `sourceAllocations`). But dispatch, tax invoicing, GRN, and
  accounting must happen **per PO** — today a challan can span multiple POs (`poNumbers: [String]`), and
  the GRN-reconciliation view combines POs into one row, so a per-PO GRN can't attach 1:1.
- **Two redundant PDFs** (`challanPdf.ts` price-less delivery challan + `invoicePdf.ts` tax invoice).
- **Two overlapping history surfaces** (a "Dispatch History" page + a "GRN Reconciliation" page).

## Core principle

**Consolidation is a production-only optimization. Dispatch, invoicing, GRN, and accounting all happen at
the individual PO level — merged jobs are forked back apart at dispatch time.**

## Decisions (locked in design review)

1. **New first-class `SalesOrder` entity** — one per (orgId, poNumber, clientGstin). Jobs reference it.
   Holds status, the ordered snapshot, its GRN, and its MLOT. This is the anchor everything else hangs off.
2. **Keep production consolidation; fork per-PO at invoice time.** A consolidated job that served 2 POs is
   **split by `sourceAllocations`** — each PO's tax invoice shows only that PO's allocated units.
3. **One PDF, the tax invoice.** Delete `challanPdf.ts` (price-less delivery challan). Keep `invoicePdf.ts`
   as the sole document, titled **"Tax Invoice"** everywhere (UI + PDF), using the existing `invoiceNo`.
   - Suppress driver/truck fields on the PDF.
   - Show **SKU name** (label + pack size, e.g. "Sharbati 400g"), not just the product name.
4. **Dispatch flow:** `Prepare Dispatch → Create Challan → check jobs (select freely, across POs) → draft
   page`. The draft page shows **three buttons only** (no on-page invoice render):
   - **Download PDF** — downloads the tax invoice(s). A selection spanning N POs yields **N per-PO
     invoices** (data), bundled into **one combined multi-page PDF** (one invoice per PO) for the handover.
   - **Back** — discards the draft. **Zero side effects.**
   - **Close PO and Dispatch** — the only committing action (see §Close).
   - Creating the draft has **no side effects**: no stock/FG movement, no state change. Pure preview.
5. **"Dispatch History" page** — rename the current "GRN Reconciliation" nav link + page to **"Dispatch
   History"**, and **delete the old separate Dispatch History page + nav link**. This single page shows:
   - **One row per PO** (never a merged `"POa + POb"` row).
   - **Every PO ever created** (multi-year history), default **today**, with **yesterday / last 7d / 30d /
     custom range** (drop any 90d option). Includes today's still-**open** POs.
   - PO **status**: `open` / `closed` (`draft` only transiently, mid-upload).
   - Per-PO **GRN** (1:1) and **MLOT** (for closed POs).
6. **MLOT (Money Left On the Table)** — ₹-based, on snapshotted `unitSellPrice`:
   - `dispatch_gap = ordered_value − dispatched_value` (known at Close).
   - `recon_gap = invoiced_value − received_value` (known after GRN upload; **shortfalls only** — GRN
     *excess* is flagged as a discrepancy but never reduces MLOT below the dispatch gap).
   - `MLOT = dispatch_gap + recon_gap`, computed in two stages (at close, then updated on GRN reconcile).
   - Shown only for **closed** POs.

## `SalesOrder` — the new entity

One document per (orgId, poNumber, clientGstin). Created at PO ingestion (status `draft`), promoted to
`open` when jobs are created, `closed` on Close-and-Dispatch.

Fields (indicative):
- Identity: `orgId`, `poNumber`, `clientGstin`, `clientName`.
- `status: 'draft' | 'open' | 'closed'`.
- **Ordered snapshot** (the MLOT baseline): `orderedLines[{ clientSku, productLabel, units, unitSellPrice,
  hsn, gstRate }]`, `orderedValue`. Captured from the ingested PO (`sourceAllocations` / PO draft lines).
- **Dispatch rollup:** `dispatchedValue`, `invoiceIds[]` (the tax invoices issued for this PO).
- **GRN** (moved here from Challan — GRN is per PO): the uploaded GRN(s) + reconciliation for this PO.
- **MLOT:** `dispatchGap`, `reconGap`, `mlotTotal`.
- Lifecycle: `closedAt`, `closedBy`.

Index: unique on `(orgId, poNumber, clientGstin)`.

## Tax invoice / challan model changes

The challan/tax-invoice becomes **single-PO**:
- Drop `poNumbers: [String]`; each invoice belongs to exactly **one** PO (add `salesOrderId` / single
  `poNumber`).
- Keep `invoiceNo` (already exists) as the tax-invoice number; keep price/tax line snapshots (immutable).
- **GRN moves off the challan onto the `SalesOrder`** (per-PO reconciliation, 1:1). The legacy per-challan
  `grn` / `grns` fields are migrated to the owning Sales Order.
- Delete `challanPdf.ts`; `invoicePdf.ts` retitled and edited (driver/truck suppressed, SKU name shown,
  combined multi-page bundling across the batch's per-PO invoices).

Legal note: an Indian tax invoice may accompany goods movement, so dropping the separate delivery challan
is compliant — the tax invoice is the single document handed over.

## Close semantics ("Close PO and Dispatch")

For each PO in the dispatched batch, atomically:
1. **Issue** its tax invoice (assign `invoiceNo`, snapshot lines) and apply the normal dispatch effects
   (FG/stock, `dispatchState`).
2. **Cancel** that PO's **undispatched** jobs (they leave the floor queue) — leftovers are MLOT, not work.
3. **Close** the Sales Order (`status: 'closed'`, `closedAt/By`).
4. **Compute** `dispatch_gap` and store initial MLOT.

A PO is dispatched-and-closed in one commit; there is no partial-dispatch-then-reopen. (See Out of scope.)

## GRN reconciliation (now per PO, on the Sales Order)

- GRN is uploaded per PO and reconciled against that PO's issued invoice(s) — summed if a PO had more than
  one invoice line set.
- On reconcile, update the Sales Order's `recon_gap` and therefore `mlotTotal`; surface excess as a
  discrepancy flag (no negative MLOT).
- A consolidated job's units are allocated to each PO via `sourceAllocations` so per-PO invoiced/received
  values are exact.

## Migration / backfill

- **Create a `SalesOrder` for every existing distinct (poNumber, client)** across all jobs. Derive status:
  `closed` if all its jobs are already dispatched, else `open`. Snapshot ordered units/value from
  `sourceAllocations` (fallback: job qty). Attach existing challans (as its invoices) and migrate any
  per-challan GRN onto the Sales Order.
- One-shot idempotent script; safe to re-run.

## Nav / page changes summary

- Rename "GRN Reconciliation" → **"Dispatch History"** (nav + page + route).
- **Delete** the old "Dispatch History" page + nav link.
- Dispatch draft page: three-button layout, no on-page invoice render.
- Delete challan-PDF generation + any "Download Challan" affordance; keep only "Download Tax Invoice."

## Testing

- **Model/unit:** per-PO invoice split by `sourceAllocations` (consolidated job → correct per-PO units);
  MLOT `dispatch_gap` at close and `recon_gap` on GRN (shortfall only, excess flagged not credited).
- **Flow/contract:** draft creation has no side effects; Back discards cleanly; Close issues invoice +
  cancels leftover jobs + closes SO + sets MLOT, atomically; combined multi-page PDF bundles per-PO
  invoices.
- **Dispatch History:** one row per PO (never merged), date filters (today default; yesterday/7d/30d/custom),
  open vs closed, MLOT only on closed, per-PO GRN 1:1.
- **PDF:** driver/truck suppressed; SKU name (label + pack size) shown; titled "Tax Invoice."
- **Migration:** every existing poNumber yields exactly one Sales Order with correct derived status and
  ordered snapshot; existing GRNs land on the right PO.

## Out of scope

- **Multi-batch partial dispatch of one PO** (ship in installments, close later). Model is dispatch = close,
  one commit per PO; leftovers become MLOT. Revisit only if installment shipping becomes real.
- `varietyKey` removal / grain-identity work — separate spec (`2026-07-03-canonical-grain-identity-design.md`).
- Renaming `ProductionJob.grainVariety` / `ClientSkuMapping.grainVariety`.

## Open items to confirm at plan time

- Whether `draft` Sales Orders (mid-upload) should appear in the Dispatch History list or be hidden until
  `open`; current lean: show as `draft` transiently, matching the stated PO states.
- Invoice-number series continuity across the model change (reuse existing `invoiceNo` assignment as-is).
