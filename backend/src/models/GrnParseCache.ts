import { Schema, model } from 'mongoose'

const ParsedLineSchema = new Schema({
  clientSku: String, batchCode: { type: String, default: null }, receivedQty: Number,
  damagedQty: { type: Number, default: null }, rejectedQty: { type: Number, default: null },
  // Billing fields (spec 2026-10-08) — carried through to GrnDocument at commit.
  invoiceNo: String, invoiceDate: String, unitRate: Number, gstRate: Number, lineAmount: Number,
}, { _id: false })

// Short-lived home for a parsed GRN between /grn/resolve (parse, once) and /grn/commit (write). Commit
// reads the parse from HERE, never from the request body, so reviewed quantities can't be tampered with.
const GrnParseCacheSchema = new Schema({
  orgId: { type: String, required: true },
  fileHash: { type: String, required: true },
  fileUrl: { type: String, default: null },
  parsedPoNumber: { type: String, default: null },
  parsedInvoiceNos: { type: [String], default: [] },
  parsedClient: { name: { type: String, default: null }, gstin: { type: String, default: null } },
  parsedLines: { type: [ParsedLineSchema], default: [] },
  grnNumber: { type: String, default: null },
  grnDate: { type: String, default: null },
  createdAt: { type: Date, default: Date.now },
})

GrnParseCacheSchema.index({ orgId: 1, fileHash: 1 }, { unique: true })
GrnParseCacheSchema.index({ createdAt: 1 }, { expireAfterSeconds: 2 * 60 * 60 })  // TTL: 2 hours

export default model('GrnParseCache', GrnParseCacheSchema)
