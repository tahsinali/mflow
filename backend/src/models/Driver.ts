import mongoose from 'mongoose'

// Reusable driver registry for dispatch (org-scoped). New drivers entered at dispatch
// auto-save here; supervisors manage entries.
const DriverSchema = new mongoose.Schema({
  orgId: { type: String, required: true, index: true },
  name: { type: String, required: true },
  phone: { type: String, required: true },
  isActive: { type: Boolean, default: true },
  createdBy: { type: String, required: true },
  isTest: { type: Boolean, default: false }, // pilot-mode rows; swept by admin purge
}, { timestamps: true })

export default mongoose.model('Driver', DriverSchema)
