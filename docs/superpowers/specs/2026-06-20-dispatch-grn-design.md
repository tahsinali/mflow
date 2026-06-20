# M6 — Dispatch Documents & GRN Reconciliation — Design

**Date:** 2026-06-20
**Module:** M6 (final module in the M1–M6 capability roadmap)
**Status:** Design — approved in brainstorm, pending written-spec review

## Purpose

Close the packing→dispatch tail: assemble a **shipment** from finished jobs, produce the two
documents a dispatch actually needs — a **delivery challan** (ships with the goods) and a **tax
invoice** (submitted for payment) — and then **reconcile the client's returned GRN** against what we
dispatched and invoiced, on both **quantity and value**, flagging discrepancies for the ops manager.

This module makes the challan the **final step of a job's lifecycle**: a job reaches `dispatched`
only by being placed on a challan that is then dispatched.

## Scope decisions (settled in brainstorm)

- **Two documents, not one.** A quantity-only **delivery challan** (no prices) and a fully-priced
  **tax invoice** (GST split, amount-in-words). Both render from the same shipment.
- **Shipment-level, not per-job.** A real challan/invoice covers one delivery containing multiple
  SKU lines to **one client**, with one challan number and one invoice number. We introduce a
  `Challan` entity to anchor this; the old per-job `Dispatch` model is retired (folded into
  `Challan.lines`).
- **Challan is the last step.** A "Create Challan" page composes the shipment; its **Dispatch
  button** flips every included job to `dispatched` and completes their `dispatcher_dispatch` tasks
  in one atomic action. Driver/truck/receiver are captured **once** for the shipment.
- **Sell price/tax come from the client PO, not a manual catalogue.** The client PO already states
  the unit selling price and HSN per line — `poParse` extracts both today (`unitPrice`, `hsn`), and
  the PO review screen already lets a manager correct `unitPrice`. The invoice must bill at the price
  the client ordered at (the PO is the contract), so price/tax **flow PO line → `ProductionJob`
  (copied at job creation) → `Challan` line (snapshotted at dispatch)** — two snapshots, no parallel
  catalogue. `gstRate` is the one field `poParse` doesn't yet capture (tax columns are skipped); the
  parse is extended to grab it, correctable on the same review screen. `coo` defaults to `India`.
  The only manual price entry is the fallback for jobs created **without** a PO (`/jobs/new`): those
  get an inline per-line price field on the Create Challan page. This is distinct from M5's
  per-raw-material *procurement cost*; M6 does **not** depend on M5's price catalogue.
- **Cross-client mixing is impossible** (a tax invoice is one buyer GSTIN), enforced by filtering
  the job picker to a single client — not a soft warning.
- **GRN ingestion is manual upload + Claude parse** (reuse the PO-ingestion stack); inbound-email
  auto-ingest is deferred.
- **Reconciliation checks quantity and value** → produces a short-payment exposure figure.

## 1. Data model

### 1.1 New entity: `Challan` (the shipment)

Anchors the challan PDF, the invoice PDF, and the GRN reconciliation.

```
Challan {
  orgId: string (indexed)
  clientGstin: string          // single client — enforced
  clientName: string
  challanNo: string            // sequential, org-scoped, assigned at dispatch (Counter)
  invoiceNo: string            // sequential, org-scoped, assigned at dispatch (Counter)
  // shipment logistics — captured once
  driverName, driverPhone, truckPlate, insuranceNo, receiverPhone: string
  gstMode: 'intra' | 'inter'   // derived: client state code vs org state code
  lines: [{
    jobId: ObjectId(ref ProductionJob)
    clientSku: string
    productLabel: string
    batchCode: string
    packSizeGrams: number
    dispatchedUnits: number
    dispatchedCartons: number
    dispatchedWeightKg: number
    // price/tax snapshotted at dispatch so later catalogue edits never rewrite history
    unitSellPrice: number
    hsn: string
    gstRate: number            // percent, e.g. 5, 12, 18
    coo: string                // country of origin
  }]
  status: 'draft' | 'dispatched' | 'reconciled' | 'discrepancy'
  grn?: {
    uploadedAt: Date
    fileHash: string           // sha256 dedup, like PoDraft.contentHash
    parsedLines: [{ clientSku, batchCode?, receivedQty, damagedQty?, rejectedQty? }]
    reconciliation: {
      lines: [{
        challanLineIndex: number
        dispatchedUnits: number
        receivedUnits: number
        qtyStatus: 'match' | 'short' | 'excess' | 'not_received'
        invoicedValue: number      // dispatchedUnits * unitSellPrice + tax
        receivedValue: number      // receivedUnits * unitSellPrice + tax
        valueVariance: number      // invoicedValue - receivedValue (positive = short-payment risk)
      }]
      totalInvoiced: number
      totalReceivedValue: number
      totalValueVariance: number   // shipment-level short-payment exposure
      hasDiscrepancy: boolean
    }
  }
  dispatchedBy: string
  dispatchedAt: Date
  createdBy: string
  isTest: boolean (default true, indexed)   // test-data purge convention
}
```

Snapshotting price/tax onto `Challan.lines` at dispatch time is deliberate: an issued tax invoice
is an immutable financial record, so it must not change when someone later edits the source job.

### 1.2 Price/tax flow: PO line → `ProductionJob` → `Challan` line

There is **no manual sell-price catalogue.** Price and tax originate in the client PO and ride the
existing ingestion path:

1. **`poParse`** already extracts `unitPrice` and `hsn` per line (`PoDraft.lines[].unitPrice/hsn`).
   It is **extended** to also extract `gstRate` from the PO's tax columns (currently skipped). The PO
   review screen already lets a manager correct `unitPrice`; it gains `hsn`/`gstRate` correction too.
2. **Job creation** (`po.ts` `POST /:id/create`) copies `unitSellPrice` (← `unitPrice`), `hsn`,
   `gstRate`, `coo` (default `India`), and `clientGstin` (← draft header) onto the new
   `ProductionJob`. Add these fields to `ProductionJob`:

   ```
   unitSellPrice: number    // from the PO line; null for PO-less manual jobs
   hsn: string
   gstRate: number          // percent
   coo: string              // default 'India'
   clientGstin: string      // from the PO header (enables single-client challan filtering)
   ```

3. **Challan dispatch** snapshots these from the job onto the `Challan` line (§1.1) — the immutable
   invoice record.

**Fallback for PO-less jobs:** jobs created via `/jobs/new` have no PO and so no `unitSellPrice`.
The Create Challan page surfaces an inline per-line price field (+ `hsn`/`gstRate`) for any line whose
job lacks pricing, captured at challan time. No persisted catalogue is introduced.

### 1.3 `ProductionJob` dispatch state

```
dispatchState: 'not_dispatched' | 'partially_dispatched' | 'dispatched'  (default 'not_dispatched')
challanId: ObjectId(ref Challan)    // set when placed on a dispatched challan
```

A job that is packed but `dispatchState === 'not_dispatched'` is the dispatcher's to-do signal.

### 1.4 Retired: per-job `Dispatch` model

The old `Dispatch` model (per-job driver/truck/totals) is superseded by `Challan.lines` +
shipment-level logistics. Driver/truck registries (`Driver`, `Truck`) are kept and reused.

## 2. Create Challan flow

A **Create Challan** page (dispatcher):

1. **Pick jobs** from a list of **ready-but-not-dispatched** jobs (status packed/`completed`,
   `dispatchState !== 'dispatched'`).
2. **First pick sets the client**; the list then filters to that client only — cross-client mixing
   is impossible.
3. **Partial-pack soft warning:** if a picked job is not fully packed, warn ("not all units
   packed — ship anyway?") but allow.
4. **Editable quantities:** each line's `dispatchedUnits` defaults to packed qty, **editable down**
   to what is actually loaded. Shipping less than packed leaves the job `partially_dispatched`;
   shipping all leaves it `dispatched`.
5. **Logistics once:** enter driver/truck/receiver (reuse `Driver`/`Truck` registries with
   auto-save of new entries).
6. **Dispatch button** (atomic): assign `challanNo` + `invoiceNo` from `Counter`, snapshot
   price/tax onto each line **from the source `ProductionJob`** (`unitSellPrice`/`hsn`/`gstRate`/`coo`),
   set `Challan.status = 'dispatched'`, flip each included job's `dispatchState`, set `challanId`,
   complete each job's `dispatcher_dispatch` task, stamp `dispatchedBy/At`.

If any line still lacks `unitSellPrice`/`hsn`/`gstRate` (a PO-less manual job, or a PO that didn't
state a price), the invoice cannot be correctly produced. **Decision: block the Dispatch action
until every line has the required fields**, captured via the inline per-line price field on the
Create Challan page (§1.2 fallback). No SKU Catalog round-trip.

## 3. Documents (two PDFs)

Both rendered **on-demand** (streamed, following `poPdf.ts`). Seller = our org `company`
letterhead (legalName, GSTIN, PAN, address, logo); buyer/consignee = the client.

- **Delivery Challan PDF** — quantity-only: per line SKU, batch code, pack size, units, cartons,
  weight; shipment totals; driver/truck/receiver; challan no + date. **No prices.**
- **Tax Invoice PDF** — per line: taxable value, **CGST + SGST** (intra-state) *or* **IGST**
  (inter-state) auto-selected from `gstMode`, line total; grand total; **amount-in-words**; our
  GSTIN/PAN; invoice no + date; terms. For payment submission.

Factor the reusable PDF primitives (`sectionBar`, `kv`, `tableRow`, placeholder helpers) out of
`poPdf.ts` into a shared module so all three documents (procurement PO, challan, invoice) share
layout code.

**GST split derivation:** `gstMode = (clientStateCode === orgStateCode) ? 'intra' : 'inter'`, where
the state code is the first 2 digits of the respective GSTIN. CGST = SGST = gstRate/2 for intra;
IGST = gstRate for inter.

**Numbering:** `challanNo` and `invoiceNo` come from the existing `Counter` model, org-scoped and
sequential. GST requires invoice numbers be sequential and gap-free within a financial year — assign
at the dispatch action (issuance), never on draft.

## 4. GRN ingestion + reconciliation

1. **Manual upload** on a dispatched challan → reuse the `poParse` Claude stack to extract per-line
   **received qty** (+ damaged/rejected if the GRN states them) → human **review** screen → confirm.
   `fileHash` dedup like `PoDraft.contentHash`. (Inbound-email auto-ingest deferred.)
2. **Reconcile** each GRN line to a challan line by **client-SKU and/or batch code**:
   - **Quantity:** per line → `match` / `short` (received < dispatched) / `excess` (received >
     dispatched) / `not_received`.
   - **Value:** received qty × snapshotted unit price (+ tax) vs invoiced amount → per-line and
     shipment-total **value variance** = short-payment exposure.
3. **Status:** `Challan.status → 'reconciled'` (all lines match) or `'discrepancy'` (any mismatch).
   The reconciliation breakdown shows on the challan page; a **Discrepancies list** surfaces all
   `discrepancy` challans for the ops manager.

When **M2 (notifications/alerts board)** lands, a discrepancy emits an event into the alerts
board/WhatsApp. M6 ships **without** that dependency — discrepancies are visible in-app meanwhile.

## 5. Roles

- **Dispatcher:** create/dispatch challan; enter any missing per-line price (PO-less jobs); upload GRN.
- **Ops manager / plant manager:** own the Discrepancies list; correct PO price/HSN/GST on the PO
  review screen.

Reuses existing endpoint-gating + role patterns. PO-line price corrections stay on the existing
manager-gated PO review screen (plant_manager/ops_manager).

## 6. Build slices

1. **Price/tax from PO** — extend `poParse` to extract `gstRate`; copy `unitSellPrice`/`hsn`/
   `gstRate`/`coo`/`clientGstin` from `PoDraft` line → `ProductionJob` at job creation; PO review
   screen gains `hsn`/`gstRate` correction; pure GST state-code/split helper.
2. **Challan core** — `Challan` model; Create Challan page (single-client picker, editable
   quantities, logistics, inline price fallback for PO-less lines); atomic Dispatch action
   (numbering, snapshot from job, job-state flip, task completion);
   `ProductionJob.dispatchState`/`challanId`; retire `Dispatch` model.
3. **Documents** — shared PDF primitives factored from `poPdf.ts`; Delivery Challan PDF; Tax Invoice
   PDF with auto GST split + amount-in-words.
4. **GRN + reconciliation** — manual upload + Claude parse + review; quantity + value
   reconciliation; challan status; Discrepancies list.

## 7. Deferred (explicitly out of v1)

- Inbound-email auto-ingestion of GRNs.
- M2 alert routing for discrepancies (plugs in when M2 ships).
- E-way bill / e-invoice IRN generation (GST-portal integration).

## Open items for the build plan

- Exact `Counter` keys + financial-year reset behaviour for `invoiceNo`.
- Whether a job can appear on more than one challan over time (partial dispatch → remainder on a
  later challan): the data model supports it via `partially_dispatched`; the picker must re-surface
  partially-dispatched jobs with their remaining quantity.
- `isTest` purge wiring for `Challan` (add to `services/testData.ts`).
