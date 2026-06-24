import mongoose from 'mongoose'

// Append-only signed movements of finished-goods units. On-hand(lot) = Σ delta for that lotId.
// +produced (at Box & Carton), -dispatched (at challan dispatch), ±adjustment (manual). Never updated.
const FinishedGoodsLedgerSchema = new mongoose.Schema({
  orgId: { type: String, required: true, index: true },
  lotId: { type: mongoose.Schema.Types.ObjectId, ref: 'FinishedGoodsLot', required: true, index: true },
  jobId: { type: mongoose.Schema.Types.ObjectId, ref: 'ProductionJob', index: true }, // for purge scoping
  challanId: { type: mongoose.Schema.Types.ObjectId, ref: 'Challan' },                 // set on dispatch rows
  delta: { type: Number, required: true },   // +produced, -dispatched, ±adjustment
  reason: { type: String, required: true, enum: ['produced', 'dispatched', 'adjustment'] },
  adjustReason: { type: String },            // one of the 5 shared reasons, on adjustment rows
  note: { type: String },
  createdBy: { type: String, required: true },
  isTest: { type: Boolean, default: false, index: true },
}, { timestamps: true })

FinishedGoodsLedgerSchema.index({ orgId: 1, lotId: 1 })
export default mongoose.model('FinishedGoodsLedger', FinishedGoodsLedgerSchema)
