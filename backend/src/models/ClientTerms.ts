import mongoose from 'mongoose'

// Per-client accounts-receivable terms. One row per (org, clientGstin) — mirrors ClientBatchFormat.
// Drives when payment is expected on a dispatch (dueDate = dispatchedAt + paymentTermsDays) and, when
// billingEmail is set + sendReminders is on, whether the client gets an outward reminder digest.
const ClientTermsSchema = new mongoose.Schema({
  orgId: { type: String, required: true, index: true },
  clientGstin: { type: String, required: true }, // stable client key (matches ClientSkuMapping/Challan)
  clientName: { type: String },
  shortName: { type: String }, // operator-set display label for dense views (tables/cards) — optional, falls back to clientName
  paymentTermsDays: { type: Number, default: 0 }, // net days from dispatch; 0 = due on dispatch
  billingEmail: { type: String },                 // where outward AR reminders go (optional)
  sendReminders: { type: Boolean, default: false }, // opt-in to emailing THIS client dunning digests
  createdBy: { type: String },
}, { timestamps: true })

ClientTermsSchema.index({ orgId: 1, clientGstin: 1 }, { unique: true })

export default mongoose.model('ClientTerms', ClientTermsSchema)
