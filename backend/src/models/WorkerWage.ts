import mongoose from 'mongoose'

const WorkerWageSchema = new mongoose.Schema({
  orgId: { type: String, required: true, index: true },
  workerName: { type: String, required: true },
  monthlyWage: { type: Number, required: true, min: 0 },
  effectiveMonth: { type: String, required: true }, // 'YYYY-MM'
  active: { type: Boolean, default: true, index: true },
  isTest: { type: Boolean, default: false },
  createdBy: { type: String, required: true },
}, { timestamps: true })

WorkerWageSchema.index({ orgId: 1, effectiveMonth: 1, active: 1 })

export default mongoose.model('WorkerWage', WorkerWageSchema)
