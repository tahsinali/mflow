import { Schema, model } from 'mongoose'

const ParsedLineSchema = new Schema({
  clientSku: { type: String, required: true },
  batchCode: { type: String, default: null },
  receivedQty: { type: Number, required: true },
  damagedQty: { type: Number, default: null },
  rejectedQty: { type: Number, default: null },
}, { _id: false })

const UploadSchema = new Schema({
  uploadedAt: { type: Date, required: true },
  uploadedBy: { type: String, required: true },
  uploadedByName: { type: String, default: null },
  fileHash: { type: String, required: true },
  fileUrl: { type: String, default: null },        // null for pre-migration legacy entries (file was discarded)
  fileRemovedAt: { type: Date, default: null },    // set when the 30-day retention sweep deleted the file (grnFileStore)
  parsedPoNumber: { type: String, default: null },
  grnNumber: { type: String, default: null },      // client's GRN number as printed; null on entries filed before 2026-12
  parsedLines: { type: [ParsedLineSchema], default: [] },
  // Provenance: how this GRN entered the system. 'upload' = a human uploaded it on the GRN page;
  // 'inbound_email' = auto-filed from a forwarded vendor email (sourceEmailFrom/Id record the trail).
  source: { type: String, enum: ['upload', 'inbound_email'], default: 'upload' },
  sourceEmailFrom: { type: String, default: null },
  sourceEmailId: { type: String, default: null },
  // Per-invoice attribution (B2B Billing register). A PO can ship on several challans; a GRN copy receipts one
  // or more of them, keyed by the invoice number(s) the client prints on it. See services/invoiceAttribution.ts.
  parsedInvoiceNos: { type: [String], default: [] },  // our invoice number(s) as printed on the GRN copy
  challanIds: { type: [{ type: Schema.Types.ObjectId, ref: 'Challan' }], default: [] },   // empty = unallocated
  matchedBy: { type: String, enum: ['invoice_no', 'qty_fit', 'manual', null], default: null },
  // Why an upload is NOT attributed: 'invoice_mismatch' (cites an invoice no dispatch on the PO carries —
  // flagged), 'ambiguous' (no clear qty fit), 'no_dispatch' (nothing dispatched on the PO yet). null otherwise.
  attributionNote: { type: String, enum: ['invoice_mismatch', 'ambiguous', 'no_dispatch', null], default: null },
}, { _id: false })

const ReconLineSchema = new Schema({
  clientSku: String, dispatchedUnits: Number, receivedUnits: Number,
  qtyStatus: { type: String, enum: ['match', 'short', 'excess', 'not_received'] },
  invoicedValue: Number, receivedValue: Number, valueVariance: Number,
}, { _id: false })

const ReconSchema = new Schema({
  lines: { type: [ReconLineSchema], default: [] },
  totalInvoiced: Number, totalReceivedValue: Number, totalValueVariance: Number,
  hasDiscrepancy: Boolean,
}, { _id: false })

// One row per (orgId, poNumber, clientGstin). GRN uploads + PO-level reconciliation live here, NOT on
// the challan — a PO can ship on several challans and its GRNs reconcile against the whole PO.
const GrnReceiptSchema = new Schema({
  orgId: { type: String, required: true, index: true },
  poNumber: { type: String, required: true },
  clientGstin: { type: String, required: true },
  clientName: { type: String, default: null },
  grns: { type: [UploadSchema], default: [] },
  reconciliation: { type: ReconSchema, default: null },
  status: { type: String, enum: ['awaiting', 'reconciled', 'discrepancy'], default: 'awaiting' },
  isTest: { type: Boolean, default: false },   // ALWAYS set explicitly from the PO's challans on create
  dispatchLockAt: { type: Date, default: null },   // held while a dispatch is being recorded from this PO's GRNs (grnDispatchRecognition)
  dispatchLockBy: { type: String, default: null },  // the holder's token — only the holder releases the lock
}, { timestamps: true })

GrnReceiptSchema.index({ orgId: 1, poNumber: 1, clientGstin: 1 }, { unique: true })

export default model('GrnReceipt', GrnReceiptSchema)
