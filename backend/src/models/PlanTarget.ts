import mongoose from 'mongoose'

// An edited Needed count on the Work tab (Tahsin 2026-11-06). Stickering and batch-coding start from the PO quantities in
// a 7-day window; a row here replaces that for one product, step and window. No row = the PO quantity still applies.
const PlanTargetSchema = new mongoose.Schema({
  orgId: { type: String, required: true },
  ourSku: { type: String, required: true },
  step: { type: String, enum: ['stickering', 'batch_coding'], required: true },
  windowStart: { type: String, required: true },   // local 'YYYY-MM-DD', the window's first day
  units: { type: Number, required: true, min: 0 },
  updatedBy: { type: String, required: true },
}, { timestamps: true })

PlanTargetSchema.index({ orgId: 1, ourSku: 1, step: 1, windowStart: 1 }, { unique: true })
PlanTargetSchema.index({ orgId: 1, windowStart: 1 })

export default mongoose.model('PlanTarget', PlanTargetSchema)
