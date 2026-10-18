import { Schema, model } from 'mongoose'

// An invoice raised OUTSIDE MFlow (the pre-Oct-2026 Google Sheet), imported so B2B Billing can compare it with its
// GRN and receivables know it's owed (spec 2026-10-18-imported-invoices-from-sheet.md). Billing + AR only: it is
// not a dispatch and never touches jobs, stock, closeout or traceability.
const ImportedInvoiceSchema = new Schema({
  orgId: { type: String, required: true },
  invoiceNo: { type: String, required: true },       // as stored in MFlow — the sheet's number, plus a client suffix on a clash (MS1233_F)
  sheetInvoiceNo: { type: String, required: true },  // exactly as the sheet printed it
  looseKey: { type: String, required: true },        // looseInvoiceKey(invoiceNo) — the join key, within one client
  clientGstin: { type: String, required: true },
  clientName: { type: String, default: null },
  invoiceDate: { type: String, required: true },     // YYYY-MM-DD
  // The sheet records no dispatch date unless someone adds a "Dispatch date" column. Without one it is the invoice
  // date (these invoices were raised the day goods shipped) and flagged 'invoice_date' — an assumption, not a record.
  dispatchDate: { type: String, required: true },    // YYYY-MM-DD
  dispatchDateSource: { type: String, enum: ['sheet', 'invoice_date'], required: true },
  poNumber: { type: String, default: null },
  total: { type: Number, required: true },           // ₹ incl GST
  sheetGrnValue: { type: Number, default: null },    // the sheet's own GRN column (reference only — GrnDocument is the truth)
  payment: {
    receivedOn: { type: String, default: null },     // as written in the sheet (can hold two dates)
    receivedAmount: { type: Number, default: null },
    pending: { type: Number, default: null },        // the sheet's Pending (GRN − received)
    utr: { type: String, default: null },
    txnId: { type: String, default: null },
    flag: { type: String, default: null },
  },
  outstanding: { type: Number, required: true },     // what the receivable carries
  // 'pdf' ⇒ the invoice's own PDF, uploaded on B2B Billing and read by Claude (no payment info: imports unpaid).
  // dispatchDateSource 'sheet' then means the PDF printed a dispatch date.
  source: { type: String, enum: ['sheet', 'pdf'], default: 'sheet' },
  fileUrl: { type: String, default: null },          // the uploaded PDF (source 'pdf')
  sheetRow: { type: Number, default: null },
  fileHash: { type: String, default: null },
  importedBy: { type: String, required: true },
  importedByName: { type: String, default: null },
  // Removed by a plant manager from B2B Billing (a duplicate, usually) — hidden everywhere, kept for the audit trail and
  // restorable. Never resurrected by a re-forward or re-import (dedup still finds it).
  removedAt: { type: Date, default: null },
  removedBy: { type: String, default: null },
  removedByName: { type: String, default: null },
  removeReason: { type: String, default: null },
  isTest: { type: Boolean, default: false },
}, { timestamps: true })

ImportedInvoiceSchema.index({ orgId: 1, clientGstin: 1, looseKey: 1 }, { unique: true })
ImportedInvoiceSchema.index({ orgId: 1, invoiceDate: 1 })

export default model('ImportedInvoice', ImportedInvoiceSchema)
