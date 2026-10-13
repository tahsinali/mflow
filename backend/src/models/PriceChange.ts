import mongoose from 'mongoose'

// Append-only record of every change to a client SKU's price on the master. Written whenever someone
// settles a price discrepancy, or edits the price on the SKU Catalogue.
//
// This is an audit trail, NOT effective dating. Nothing reads a price "as of" a date, and deliberately
// so: the price that applied to any actual transaction is already snapshotted on the PO line and the
// challan line that used it, immutably. Making the master date-aware would create a second, parallel
// history that could disagree with those — and the day it did, nobody could say which was true. This
// answers the question people actually ask, "when did this change, and who changed it".
const PriceChangeSchema = new mongoose.Schema({
  orgId: { type: String, required: true, index: true },
  clientGstin: { type: String, required: true },
  clientSku: { type: String, required: true },
  productLabel: { type: String },

  field: { type: String, enum: ['nlc', 'sellingPrice', 'mrp'], required: true },
  oldPrice: { type: Number, default: null },   // null = was never set
  newPrice: { type: Number, default: null },   // null = cleared
  // Why it moved. 'po_discrepancy' = a client PO quoted a different price and someone accepted it;
  // 'manual' = edited directly on the SKU Catalogue.
  reason: { type: String, enum: ['po_discrepancy', 'manual'], default: 'manual' },
  poNumber: { type: String, default: null },   // the PO that prompted it, for a discrepancy
  note: { type: String, default: null },

  changedBy: { type: String, required: true },
}, { timestamps: true })

// The history panel reads one SKU's trail, newest first.
PriceChangeSchema.index({ orgId: 1, clientGstin: 1, clientSku: 1, createdAt: -1 })

export default mongoose.model('PriceChange', PriceChangeSchema)
