import mongoose from 'mongoose'

// Reusable truck registry for dispatch (org-scoped). New trucks entered at dispatch
// auto-save here; supervisors manage entries.
const TruckSchema = new mongoose.Schema({
  orgId: { type: String, required: true, index: true },
  plate: { type: String, required: true },
  insuranceNo: { type: String },
  isActive: { type: Boolean, default: true },
  createdBy: { type: String, required: true },
}, { timestamps: true })

export default mongoose.model('Truck', TruckSchema)
