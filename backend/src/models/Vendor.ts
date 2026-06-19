import mongoose from 'mongoose'

const VendorSchema = new mongoose.Schema({
  orgId: { type: String, required: true, index: true },
  name: { type: String, required: true },
  address: { type: String },
  gstin: { type: String },
  contact: { type: String },   // phone/email free text
  active: { type: Boolean, default: true },
  createdBy: { type: String, required: true },
  isTest: { type: Boolean, default: false, index: true },
}, { timestamps: true })

export default mongoose.model('Vendor', VendorSchema)
