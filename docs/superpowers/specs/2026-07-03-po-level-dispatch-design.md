# PO-level dispatch tracking + Dispatch History (Sales Orders, GRN, MLOT)

**Date:** 2026-07-03
**Status:** Design — awaiting review
**Owner:** Tahsin Ali
**Supersedes:** the earlier `...-po-level-dispatch-tax-invoice-design.md` draft (document generation removed).

## Motivation

Two problems, one of which just dissolved:

- **No customer-PO entity.** A customer PO exists only as a `poNumber` **string scattered across jobs**
  (`MaterialPo` is *procurement*, unrelated). There's nowhere to hold PO status, its GRN, or its accounting
  rollup — yet dispatch, GRN, and MLOT all need to be tracked **per PO**.
- **Consolidation leaks into accounting.** Jobs are merged across POs for *production* efficiency
  (`sourceAllocations`), but the GRN view combines POs into one row so a per-PO GRN can't attach 1:1.

**What dissolved:** by law an **e-way bill** (external) is required for consignments over ₹50k, which this
business regularly exceeds. The e-way bill is the document that travels with the goods, generated outside
MFlow. So MFlow **does not issue any document** — no tax invoice, no delivery challan, no PDF. Dispatch
here is just *marking goods as gone*.

## Core principle

**Consolidation is a production-only optimization. MFlow tracks dispatch, GRN, and accounting per PO, but
issues no document — the e-way bill is external. We record its number for the audit trail.**

## Decisions (locked in design review)

1. **New first-class `SalesOrder` entity** — one per (orgId, poNumber, clientGstin). Jobs reference it.
   Holds status, the ordered snapshot, per-PO GRN, MLOT, and the multi-year history.
2. **No document generation.** Delete the tax-invoice + delivery-challan PDFs (`invoicePdf.ts`,
   `challanPdf.ts`) and the "Create Challan → draft → Download/Back/Close" flow. The e-way bill is external.
3. **Dispatch = a lightweight action.** Select completed job(s) going out as a **consignment** (1+ jobs,
   possibly spanning POs), mark **Dispatched**. This:
   - records dispatched units/value + timestamp,
   - attributes dispatched units to each PO via `sourceAllocations` (for GRN/MLOT — *not* invoicing),
   - advances each job to `dispatched`,
   - captures an **optional e-way bill number** (and/or external invoice number) on the consignment.
   Dispatch is **rolling and partial** — a PO's jobs may complete and dispatch across multiple days.
4. **PO auto-closes — no manual close button.** A Sales Order is `open` until **(all its jobs dispatched)**
   OR **(`poExpiryDate` reached)**, whichever comes first, then `closed`. Reuse the existing `poExpiry.ts`
   sweep; leftover undispatched jobs at expiry go to the existing `expired` status and count as MLOT.
5. **"Dispatch History" page** — rename the current "GRN Reconciliation" page + nav link to **"Dispatch
   History"**, and **delete the old separate Dispatch History page + link**. It shows:
   - **one row per PO** (never a merged `"POa + POb"` row),
   - **every PO ever** (multi-year), default **today**, with **yesterday / 7d / 30d / custom** (no 90d),
     including today's still-**open** POs,
   - status `open` / `closed` (`draft` only transiently, mid-upload),
   - per-PO **GRN** (1:1) and **MLOT** (closed POs only).
6. **MLOT (Money Left On the Table)** — ₹-based on snapshotted `unitSellPrice`:
   - `dispatch_gap = ordered_value − dispatched_value` — nonzero **only** when a PO closes via **expiry**
     with leftovers; zero when fully dispatched.
   - `recon_gap = dispatched_value − received_value` — GRN shortfall; **shortfalls only** (GRN *excess* is
     flagged as a discrepancy, never credited as negative MLOT).
   - `MLOT = dispatch_gap + recon_gap`; `dispatch_gap` finalized at close, `recon_gap` updated on GRN upload.
   - Shown only for **closed** POs.

## `SalesOrder` — the new entity

One document per (orgId, poNumber, clientGstin). Created at PO ingestion (`draft`), promoted to `open` when
jobs are created, `closed` by the auto-close rule.

Fields (indicative):
- Identity: `orgId`, `poNumber`, `clientGstin`, `clientName`.
- `status: 'draft' | 'open' | 'closed'`; `closedAt`, `closedReason: 'all_dispatched' | 'expired'`.
- `poExpiryDate`, `dispatchTargetDate` (carried from the PO draft).
- **Ordered snapshot** (MLOT baseline): `orderedLines[{ clientSku, productLabel, units, unitSellPrice,
  hsn, gstRate }]`, `orderedValue`.
- **Dispatch rollup:** `dispatchedUnits`, `dispatchedValue`.
- **GRN:** the uploaded GRN(s) + reconciliation for this PO (moved here from the Challan model).
- **MLOT:** `dispatchGap`, `reconGap`, `mlotTotal`.
- Index: unique `(orgId, poNumber, clientGstin)`.

## Consignment (dispatch event)

A **consignment** is one physical dispatch — one truck / one e-way bill — carrying 1+ jobs that may span
multiple POs. Reuse/extend the existing `dispatches` collection rather than invent a new one:
- `date`, `jobIds[]`, `createdBy`,
- **`ewayBillNo` (optional)**, optional `externalInvoiceNo`,
- rolled-up `totalValue`.
Each job's dispatched units flow to its owning Sales Order(s) via `sourceAllocations`, so per-PO dispatched
totals stay exact even when a consignment mixes POs.

> E-way bill is legally required above ₹50k but generated externally; MFlow only **records the number**.

## Auto-close (reusing existing expiry infra)

- **All-dispatched close:** when the last of a Sales Order's jobs is marked dispatched → set `closed`,
  `closedReason: 'all_dispatched'`, finalize `dispatch_gap` (= 0).
- **Expiry close:** the existing `poExpiry.ts` sweep, on `poExpiryDate`, expires undispatched jobs
  (`status: 'expired'`) → set the Sales Order `closed`, `closedReason: 'expired'`, `dispatch_gap = ordered −
  dispatched`.
- No manual close button; a PO the team won't fully fulfil simply lapses at expiry (leftovers → MLOT).

## GRN reconciliation (per PO, on the Sales Order)

- GRN uploaded per PO, reconciled against that PO's **dispatched** units (baseline is dispatched, since
  there is no invoice). Updates `recon_gap` → `mlotTotal`; excess flagged, not credited.

## Migration / backfill

- **Create a `SalesOrder` for every existing distinct (poNumber, client)** across all jobs. Derive status
  (`closed` if all jobs dispatched or past `poExpiryDate`, else `open`), snapshot ordered units/value from
  `sourceAllocations` (fallback job qty), and **migrate existing per-challan GRNs onto the owning Sales
  Order**. Idempotent, re-runnable.
- **Challan model disposition:** its dispatch role → the `dispatches`/consignment record; its GRN → the
  Sales Order. Decide at plan time whether to fully migrate + drop the Challan collection or keep it as a
  read-only legacy source; either way no new challans are written.

## Deletions / renames summary

- Delete `invoicePdf.ts`, `challanPdf.ts`, and the Create-Challan draft/download flow + all "Download
  PDF / Challan" affordances.
- Rename "GRN Reconciliation" → **"Dispatch History"** (nav + page + route); delete the old Dispatch
  History page + link.
- Replace the dispatch UI with the lightweight **mark-completed + mark-dispatched (consignment + optional
  e-way bill number)** action.

## Testing

- **Model/unit:** dispatch attributes per-PO via `sourceAllocations` (consignment mixing POs → correct
  per-PO dispatched totals); MLOT `dispatch_gap` = 0 on all-dispatched vs `ordered − dispatched` on expiry;
  `recon_gap` shortfall-only (excess flagged, not credited).
- **Flow/contract:** mark-dispatched advances jobs + records consignment + e-way bill number; last-job
  dispatch auto-closes the SO; expiry sweep closes the SO and expires leftovers.
- **Dispatch History:** one row per PO (never merged), date filters (today default; yesterday/7d/30d/custom),
  open vs closed, MLOT only on closed, per-PO GRN 1:1.
- **Migration:** every existing poNumber → exactly one Sales Order, correct derived status + ordered
  snapshot; existing GRNs land on the right PO.

## Out of scope

- **Any document generation** — tax invoice, delivery challan, e-way bill. MFlow records the external
  e-way bill number only.
- `varietyKey` removal / grain-identity work — separate spec (`2026-07-03-canonical-grain-identity-design.md`).
- Renaming `ProductionJob.grainVariety` / `ClientSkuMapping.grainVariety`.

## Open items to confirm at plan time

- Whether `draft` Sales Orders (mid-upload) appear in the Dispatch History list or are hidden until `open`.
- Challan-model disposition (full migrate + drop vs keep as legacy read-only).
- Suggested phasing: (1) `SalesOrder` model + backfill + auto-close, (2) dispatch action + consignment +
  e-way bill capture, (3) Dispatch History page + per-PO GRN + MLOT.
