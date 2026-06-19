import mongoose from 'mongoose'

// The one fact stock can't derive: a physical-count truth-up (e.g. supervisor found 2 drums).
const StockAdjustmentSchema = new mongoose.Schema({
  orgId: { type: String, required: true, index: true },
  grainVariety: { type: String, required: true },
  deltaKg: { type: Number, required: true },  // signed: +found, -write-off/spillage
  reason: { type: String, required: true },   // 'found_stock'|'spillage'|'write_off'|'correction'|free text
  source: { type: String },                   // optional tag, e.g. 'outsourced'
  createdBy: { type: String, required: true },
  isTest: { type: Boolean, default: false, index: true },
}, { timestamps: true })

StockAdjustmentSchema.index({ orgId: 1, grainVariety: 1 })

export default mongoose.model('StockAdjustment', StockAdjustmentSchema)
