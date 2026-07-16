import mongoose from 'mongoose'

const VendorSchema = new mongoose.Schema({
  orgId: { type: String, required: true, index: true },
  name: { type: String, required: true },
  address: { type: String },
  gstin: { type: String },
  contact: { type: String },   // phone/email free text
  // Accounts-payable terms: credit days this vendor gives us. dueDate = PO receivedAt + paymentTermsDays
  // (0 = pay on receipt). billingEmail + sendReminders opt this vendor into an outward payment-due digest.
  paymentTermsDays: { type: Number, default: 0 },
  billingEmail: { type: String },
  sendReminders: { type: Boolean, default: false },
  active: { type: Boolean, default: true },
  createdBy: { type: String, required: true },
}, { timestamps: true })

export default mongoose.model('Vendor', VendorSchema)
