import mongoose from 'mongoose'

// One mutable plan per org per day — the manager's daily [variety, target kg] intent for
// plan-driven milling/sieving (replaces PO-driven scheduling for those two stages; packing
// stays PO-driven/FEFO). Later tasks upsert by {orgId, day} and read `lines`.
const lineSchema = new mongoose.Schema({
  variety: { type: String, required: true },
  targetKg: { type: Number, required: true, min: 0 },
}, { _id: false })

const productionPlanSchema = new mongoose.Schema({
  orgId: { type: String, required: true, index: true },
  day: { type: String, required: true },           // IST yyyy-mm-dd
  lines: { type: [lineSchema], default: [] },
  createdBy: { type: String, required: true },
  updatedBy: { type: String, required: true },
}, { timestamps: true })

productionPlanSchema.index({ orgId: 1, day: 1 }, { unique: true })

export const ProductionPlan = mongoose.model('ProductionPlan', productionPlanSchema)
