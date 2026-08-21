import mongoose from 'mongoose'

// One grant of the one-time 3-day grace extension a verifier can give an about-to-expire upkeep
// item (services/complianceExpiry.ts). `key` identifies exactly one occurrence — either
// `${scheduleId}|${uid}|${dueDateISO}` for a never-logged occurrence, or `log:${logId}` for a
// failed log sitting unredone. The unique index on (orgId, key) is what actually enforces
// "one-time only" — not a pre-check, which would race — mirroring the same DB-level guarantee
// `ComplianceLog.reworkOfLogId` already uses for "at most one redo per failed log".
const ComplianceExtensionSchema = new mongoose.Schema({
  orgId: { type: String, required: true, index: true },
  key: { type: String, required: true },
  grantedAt: { type: Date, required: true },
  grantedBy: { type: String, required: true },
  grantedByName: { type: String, default: '' },
  newDueAt: { type: Date, required: true },
}, { timestamps: true })

ComplianceExtensionSchema.index({ orgId: 1, key: 1 }, { unique: true })

export default mongoose.model('ComplianceExtension', ComplianceExtensionSchema)
