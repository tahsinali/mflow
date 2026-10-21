import { Schema, model } from 'mongoose'

// One client GRN, as the B2B Billing source of truth (spec 2026-10-08-b2b-billing-grn-source-of-truth.md).
// Every readable GRN lands here whether or not its PO is in MFlow or a dispatch was recorded — the value is read
// off the GRN itself (qty × ex-GST rate × GST). GrnReceipt is untouched and still serves reconciliation, AR,
// closeout and credit notes for PO-matched GRNs; this collection only feeds the billing register.

const LineSchema = new Schema({
  clientSku: { type: String, required: true },
  invoiceNo: { type: String, default: null },       // our invoice this line receipts, as printed
  invoiceKey: { type: String, default: null },      // normInvoiceNo(invoiceNo) — the register's merge key
  invoiceDate: { type: String, default: null },     // YYYY-MM-DD as printed; null ⇒ period falls back to grnDate
  dateSetBy: { type: String, default: null },       // uid when a human dated an undated line
  qty: { type: Number, required: true },            // the GRN qty — what the client pays for
  unitRate: { type: Number, default: null },        // ex-GST ₹/unit
  gstRate: { type: Number, default: null },         // %
  priceSource: { type: String, enum: ['grn', 'po', null], default: null },   // 'po' only when the GRN printed no rate
  lineAmount: { type: Number, default: null },      // the GRN's own GST-inclusive line total, when printed
  value: { type: Number, default: null },           // GST-inclusive; null ⇒ unpriced
  amountMismatch: { type: Boolean, default: false },  // |value − lineAmount| > ₹1 — a parser misread, not a hold
}, { _id: false })

const GrnDocumentSchema = new Schema({
  orgId: { type: String, required: true },
  fileHash: { type: String, required: true },
  fileUrl: { type: String, default: null },
  fileRemovedAt: { type: Date, default: null },    // set when the 30-day retention sweep deleted the file (grnFileStore)
  source: { type: String, enum: ['upload', 'inbound_email', 'backfill'], required: true },
  sourceEmailId: { type: String, default: null },
  uploadedAt: { type: Date, required: true },
  uploadedBy: { type: String, required: true },
  uploadedByName: { type: String, default: null },
  clientGstin: { type: String, required: true },
  clientName: { type: String, default: null },
  grnNumber: { type: String, default: null },
  grnDate: { type: String, default: null },         // YYYY-MM-DD
  grnDateSetBy: { type: String, default: null },    // uid, when a person dated an undated GRN on B2B Billing
  parsedPoNumber: { type: String, default: null },
  poNumber: { type: String, default: null },        // canonical MFlow PO when matched at filing time
  lines: { type: [LineSchema], default: [] },
  // Dispatches a human attached this GRN to from a B2B Billing row ("Upload GRN" on an awaiting invoice). The
  // register joins on it whatever invoice number the GRN prints — or none (Hyperpure's Excel GRN).
  challanIds: { type: [Schema.Types.ObjectId], default: [] },
  // …or the invoice(s) made outside MFlow (ImportedInvoice, the old sheet) it was attached to the same way.
  importedInvoiceIds: { type: [Schema.Types.ObjectId], default: [] },
  // Removed by a plant manager from B2B Billing (a duplicate, usually) — hidden everywhere, kept for the audit trail and
  // restorable. Never resurrected by a re-forward or re-import (dedup still finds it).
  removedAt: { type: Date, default: null },
  removedBy: { type: String, default: null },
  removedByName: { type: String, default: null },
  removeReason: { type: String, default: null },
  isTest: { type: Boolean, default: false },
}, { timestamps: true })

GrnDocumentSchema.index({ orgId: 1, fileHash: 1 }, { unique: true })
GrnDocumentSchema.index({ orgId: 1, clientGstin: 1, grnNumber: 1 })
GrnDocumentSchema.index({ orgId: 1, 'lines.invoiceDate': 1 })
GrnDocumentSchema.index({ orgId: 1, grnDate: 1 })
GrnDocumentSchema.index({ orgId: 1, 'lines.invoiceKey': 1 })
GrnDocumentSchema.index({ orgId: 1, challanIds: 1 })
GrnDocumentSchema.index({ orgId: 1, importedInvoiceIds: 1 })

export default model('GrnDocument', GrnDocumentSchema)
