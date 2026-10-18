import { Schema, model } from 'mongoose'

// Short-lived home for an invoice PDF read on B2B Billing, between /billing/invoice-pdf/read (Claude reads it, once)
// and preview/commit. Commit builds the ImportedInvoice from HERE, never from the request body.
const InvoicePdfParseCacheSchema = new Schema({
  orgId: { type: String, required: true },
  fileHash: { type: String, required: true },
  fileName: { type: String, default: null },
  fileUrl: { type: String, default: null },
  parsed: { type: Schema.Types.Mixed, required: true },   // ParsedOurInvoice
  createdAt: { type: Date, default: Date.now },
})

InvoicePdfParseCacheSchema.index({ orgId: 1, fileHash: 1 }, { unique: true })
InvoicePdfParseCacheSchema.index({ createdAt: 1 }, { expireAfterSeconds: 6 * 60 * 60 })  // TTL: 6 hours

export default model('InvoicePdfParseCache', InvoicePdfParseCacheSchema)
