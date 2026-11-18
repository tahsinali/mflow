import mongoose from 'mongoose'

// A shipment to one client: anchors the delivery-challan PDF, the tax-invoice PDF, and GRN
// reconciliation. Price/tax are snapshotted onto lines at dispatch so issued invoices are immutable.
const ChallanLineSchema = new mongoose.Schema({
  // Optional. Dispatch is recorded against the PO, not a production job: a line says what left the
  // building, and most do so with no job behind them. Still set on lines written by legacy flows and
  // by anything that did track production, which is why cost/trace readers keep reading it — they
  // simply have nothing to read on a job-free line.
  jobId: { type: mongoose.Schema.Types.ObjectId, ref: 'ProductionJob' },
  clientSku: String,
  productLabel: String,
  // Typed by whoever records the dispatch. This is the recall handle: it is the only link from a
  // shipment back to what was made, now that a dispatch carries no production record of its own.
  batchCode: String,
  packSizeGrams: Number,
  dispatchedUnits: { type: Number, required: true },
  dispatchedCartons: Number,
  dispatchedWeightKg: Number,
  unitSellPrice: Number,
  hsn: String,
  gstRate: Number,
  coo: String,
}, { _id: false })

const ReconLineSchema = new mongoose.Schema({
  challanLineIndex: Number,
  dispatchedUnits: Number,
  receivedUnits: Number,
  qtyStatus: { type: String, enum: ['match', 'short', 'excess', 'not_received'] },
  invoicedValue: Number,
  receivedValue: Number,
  valueVariance: Number,
}, { _id: false })

const ChallanSchema = new mongoose.Schema({
  orgId: { type: String, required: true, index: true },
  clientGstin: { type: String, required: true },
  clientName: String,
  poNumbers: { type: [String], default: [] },   // #5: distinct PO numbers of the jobs on this challan (PO-match on GRN upload)
  challanNo: String,   // assigned at dispatch
  invoiceNo: String,   // assigned at dispatch
  ewayBillNo: String,        // external e-way bill number (generated outside MFlow; legally required >Rs.50k)
  externalInvoiceNo: String, // optional external/accounting invoice number for this consignment
  // Where externalInvoiceNo came from: keyed at dispatch, or read off the client's GRN copy later (filling a
  // blank / GRNDISP-* placeholder, or a human confirming the GRN's number on the B2B Billing register), or
  // typed in on the Credit Notes screen to fill a placeholder the debit note's original invoice sat on.
  invoiceNoSource: { type: String, enum: ['dispatch', 'grn', 'credit_note'], default: 'dispatch' },
  invoiceNoFromGrnAt: Date,
  invoiceNoSetBy: String,    // 'grn-attribution' (automatic) or the uid who confirmed it
  gstMode: { type: String, enum: ['intra', 'inter'] },
  lines: { type: [ChallanLineSchema], default: [] },
  // 'void': the dispatch was undone because its PO was cancelled before anything came of it (services/cancelShipped).
  // Kept, not deleted, so its challan and invoice numbers stay accounted for; every reader of shipments filters on
  // DISPATCHED_STATUSES, so a void one counts nowhere, and its stock deductions are reversed.
  status: { type: String, enum: ['draft', 'dispatched', 'reconciled', 'discrepancy', 'void'], default: 'draft' },
  voidedAt: Date,
  voidedBy: String,
  voidNote: String,
  // Legacy single-GRN slot (pre-multi-GRN). Read as a fallback for challans reconciled before `grns`
  // existed; on the next upload it is migrated into `grns[0]`. New writes go to `grns` + `grnReconciliation`.
  grn: {
    uploadedAt: Date,
    fileHash: String,
    parsedLines: [{ clientSku: String, batchCode: String, receivedQty: Number, damagedQty: Number, rejectedQty: Number, _id: false }],
    reconciliation: {
      lines: { type: [ReconLineSchema], default: undefined },
      totalInvoiced: Number,
      totalReceivedValue: Number,
      totalValueVariance: Number,
      hasDiscrepancy: Boolean,
    },
  },
  // #5b: multiple GRNs per challan — a PO group is receipted by several GRNs. Each upload is kept
  // verbatim here; `grnReconciliation` is recomputed over the SUM of received qty across all of them.
  grns: {
    type: [{
      uploadedAt: Date,
      fileHash: String,
      poNumber: String,   // the PO this GRN names (used for the per-upload PO-match guard)
      parsedLines: [{ clientSku: String, batchCode: String, receivedQty: Number, damagedQty: Number, rejectedQty: Number, _id: false }],
      _id: false,
    }],
    default: undefined,
  },
  grnReconciliation: {
    lines: { type: [ReconLineSchema], default: undefined },
    totalInvoiced: Number,
    totalReceivedValue: Number,
    totalValueVariance: Number,
    hasDiscrepancy: Boolean,
  },
  dispatchedBy: String,
  // Stamped when the dispatch quantities were corrected after the fact (see Invoice.amendedAt).
  amendedAt: Date,
  amendedBy: String,
  dispatchedAt: Date,
  // Units on this challan a job's pack tally already deducted packing for (packed before the cutover, shipped after).
  // Lives here, not on the lines, because an amend rebuilds the lines. See services/dispatchBackflush.ts.
  packingPrepaid: { type: [{ clientSku: String, units: Number, _id: false }], default: undefined },
  stockSyncLockAt: Date,  // held while services/dispatchBackflush.ts posts this challan's deductions
  createdBy: { type: String, required: true },
  // Not the primary test-data signal for this model (purge scopes Challan via lines.jobId → job.isTest, per
  // CLAUDE.md); this mirrors the creating PO's challans so a PO-level GrnReceipt can inherit it directly.
  isTest: { type: Boolean, default: false },
}, { timestamps: true })

ChallanSchema.index({ orgId: 1, status: 1 })

// Dispatcher windows challans by dispatch date (posDispatchedInWindow) and looks them up per-PO
// (the grn-overview route's priced-lines query). Without these both fall back to scanning every
// dispatched challan in the org — measured at ~330ms and growing with each shipment.
ChallanSchema.index({ orgId: 1, status: 1, dispatchedAt: -1 })
ChallanSchema.index({ orgId: 1, poNumbers: 1 })

// The other half of the same $or: a legacy/untagged challan is reached through its line's job
// (dispatchAttribution's rule, and the purge's Challan scoping). Unindexed this was the slowest
// branch of the grn-overview priced-lines query — 421ms of its 462ms.
ChallanSchema.index({ orgId: 1, 'lines.jobId': 1 })

// The statuses that mean a challan HAS physically shipped: 'dispatched' plus the post-GRN states
// 'reconciled'/'discrepancy' (a GRN upload flips a dispatched challan to one of these, but the goods
// still left the door). Any report of "what was dispatched/shipped/delivered" must count all three —
// filtering to 'dispatched' alone silently drops everything already GRN-reconciled. (Contrast:
// receiptReminderSweep intentionally wants 'dispatched'-only — the not-yet-GRN'd set.)
export const DISPATCHED_STATUSES = ['dispatched', 'reconciled', 'discrepancy'] as const

export default mongoose.model('Challan', ChallanSchema)
