import mongoose from 'mongoose'

// Append-only, consumption-only ledger recording which SubLots a fill (or blend intermediate) drew.
// Traceability layer ONLY — does NOT feed computeStock's aggregate on-hand math. kg is a positive
// consumed amount; per-lot remaining is producedKg − Σ kg. Mirrors RawMaterialLedger's role for grain.
const SubLotLedgerSchema = new mongoose.Schema({
  orgId: { type: String, required: true, index: true },
  subLotId: { type: mongoose.Schema.Types.ObjectId, ref: 'SubLot', required: true, index: true },
  producingJobId: { type: mongoose.Schema.Types.ObjectId, ref: 'ProductionJob', required: true },
  consumingJobId: { type: mongoose.Schema.Types.ObjectId, ref: 'ProductionJob', required: true, index: true },
  taskId: { type: mongoose.Schema.Types.ObjectId, ref: 'Task' },
  variety: { type: String, required: true },
  kg: { type: Number, required: true },
  reason: { type: String, enum: ['fill_consumption', 'blend_intermediate'], required: true },
  createdBy: { type: String, required: true },
}, { timestamps: true })

SubLotLedgerSchema.index({ orgId: 1, consumingJobId: 1, reason: 1 })

export default mongoose.models.SubLotLedger || mongoose.model('SubLotLedger', SubLotLedgerSchema)
