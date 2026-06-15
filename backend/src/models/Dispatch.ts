import mongoose from 'mongoose'

// Dispatch record created when the dispatcher_dispatch task completes. Carries the
// driver/truck/receiver details + the finished-goods totals dispatched (from cartoning).
const DispatchSchema = new mongoose.Schema({
  orgId: { type: String, required: true, index: true },
  jobId: { type: mongoose.Schema.Types.ObjectId, ref: 'ProductionJob', required: true, index: true },
  driverName: String,
  driverPhone: String,
  truckPlate: String,
  insuranceNo: String,
  receiverPhone: String,
  totalCartons: Number,
  totalUnits: Number,
  totalWeightKg: Number,
  dispatchedBy: { type: String, required: true },
  dispatchedAt: Date,
}, { timestamps: true })

export default mongoose.model('Dispatch', DispatchSchema)
