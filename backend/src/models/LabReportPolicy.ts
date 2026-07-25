import mongoose from 'mongoose'

// Per-product lab-report cadence, managed on the lab-reports page (deliberately NOT on product config
// — it reads better next to the reports themselves). `cadenceMonths` is 3 or 6; `null` = never test.
// A product with no policy row falls back to the 3-month standard. Drives only the NON-BINDING "due
// for a lab report" suggestion list — never blocks anything.
const LabReportPolicySchema = new mongoose.Schema({
  orgId: { type: String, required: true, index: true },
  productKey: { type: String, required: true },
  cadenceMonths: { type: Number, default: null },       // 3 | 6 | null(never)
  updatedBy: { type: String, default: '' },
}, { timestamps: true })

LabReportPolicySchema.index({ orgId: 1, productKey: 1 }, { unique: true })

export default mongoose.model('LabReportPolicy', LabReportPolicySchema)
