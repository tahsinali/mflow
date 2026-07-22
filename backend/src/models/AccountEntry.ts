import mongoose from 'mongoose'

// Lightweight operational AR/AP ledger entry (NOT a book of record). One row per source document,
// keyed idempotently by (orgId, source.kind, source.id). status: AR open→settled; AP committed→open→settled.
const AccountEntrySchema = new mongoose.Schema({
  orgId: { type: String, required: true, index: true },
  type: { type: String, enum: ['receivable', 'payable'], required: true },
  party: { gstin: String, name: String },
  source: {
    kind: { type: String, enum: ['challan', 'material_po', 'repair', 'reimbursement'], required: true },
    id: { type: mongoose.Schema.Types.ObjectId, required: true },
    ref: String, // challanNo / poNumber — for drill-back + display
  },
  amount: { type: Number, default: 0 },     // ₹ incl GST, snapshot at event time
  issuedAt: { type: Date },                  // dispatch date (AR) / receipt date (AP, once received)
  termsDays: { type: Number, default: 0 },
  dueDate: { type: Date },                    // null while an AP entry is 'committed'
  status: { type: String, enum: ['committed', 'open', 'settled', 'cancelled'], default: 'open' },
  settledAt: Date, settledBy: String, note: String,
  lastReminderAt: Date, reminderCount: { type: Number, default: 0 },
  // Per-payment due-date alert milestones (payables): stamped once each so a given entry alerts at
  // most once the day before its dueDate and once on the day. Distinct from lastReminderAt (client dunning).
  dueAlerts: { dayBefore: Date, dayOf: Date },
  createdBy: String,
}, { timestamps: true })

AccountEntrySchema.index({ orgId: 1, 'source.kind': 1, 'source.id': 1 }, { unique: true })
AccountEntrySchema.index({ orgId: 1, type: 1, status: 1, dueDate: 1 })

export default mongoose.model('AccountEntry', AccountEntrySchema)
