import mongoose from 'mongoose'

const ConfigAuditLogSchema = new mongoose.Schema({
  orgId: { type: String, required: true, index: true },
  scope: { type: String, required: true },        // 'product_config' | 'system_mode' | 'job' | 'account_security'
  key: String,                                     // e.g. productKey, jobId, or the target user's _id
  param: String,                                   // e.g. 'kgPerDrum', 'mode'
  oldValue: mongoose.Schema.Types.Mixed,
  newValue: mongoose.Schema.Types.Mixed,
  changedBy: { type: String, required: true },
  reason: String,
}, { timestamps: true })

export default mongoose.model('ConfigAuditLog', ConfigAuditLogSchema)
