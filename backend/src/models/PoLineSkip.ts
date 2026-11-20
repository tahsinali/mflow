import mongoose from 'mongoose'

// "Will not ship" on one line of one PO (Tahsin 2026-11-20): we are not sending this product on this PO (e.g. no Sharbati
// 1 kg to Blinkit on PO X). The line drops out of open demand — the planner's Dispatch and Work tabs, the aggregator's
// "to ship" — as if it were closed. What already shipped still counts. Deleting the row undoes it.
const PoLineSkipSchema = new mongoose.Schema({
  orgId: { type: String, required: true },
  poNumber: { type: String, required: true },
  clientGstin: { type: String, required: true },
  clientSku: { type: String, required: true },
  by: { type: String, required: true },   // firebase uid
}, { timestamps: true })

PoLineSkipSchema.index({ orgId: 1, poNumber: 1, clientGstin: 1, clientSku: 1 }, { unique: true })

export default mongoose.model('PoLineSkip', PoLineSkipSchema)
