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
  parsedPoNumber: { type: String, default: null },
  parsedLines: { type: [ParsedLineSchema], default: [] },
  // Provenance: how this GRN entered the system. 'upload' = a human uploaded it on the GRN page;
  // 'inbound_email' = auto-filed from a forwarded vendor email (sourceEmailFrom/Id record the trail).
  source: { type: String, enum: ['upload', 'inbound_email'], default: 'upload' },
  sourceEmailFrom: { type: String, default: null },
  sourceEmailId: { type: String, default: null },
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
}, { timestamps: true })

GrnReceiptSchema.index({ orgId: 1, poNumber: 1, clientGstin: 1 }, { unique: true })

export default model('GrnReceipt', GrnReceiptSchema)
