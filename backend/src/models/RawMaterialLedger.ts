import mongoose from 'mongoose'

// Append-only signed movements for raw materials. On-hand(material) = Σ delta over its lots;
// lot remaining = Σ delta for that lotId. Never updated/deleted. Mirrors MaterialLedger.
const RawMaterialLedgerSchema = new mongoose.Schema({
  orgId: { type: String, required: true, index: true },
  rawMaterialId: { type: mongoose.Schema.Types.ObjectId, ref: 'RawMaterial', required: true, index: true },
  lotId: { type: String, required: true },
  delta: { type: Number, required: true },   // +receipt/stock_in, -consumption/write_off
  reason: { type: String, required: true,
    enum: ['receipt', 'consumption', 'write_off', 'stock_in', 'adjustment'] },
  jobId: { type: mongoose.Schema.Types.ObjectId, ref: 'ProductionJob' },
  poId: { type: mongoose.Schema.Types.ObjectId, ref: 'MaterialPO' },
  note: { type: String },
  createdBy: { type: String, required: true },
  isTest: { type: Boolean, default: false, index: true },
}, { timestamps: true })

RawMaterialLedgerSchema.index({ orgId: 1, rawMaterialId: 1 })
RawMaterialLedgerSchema.index({ orgId: 1, lotId: 1 })
export default mongoose.model('RawMaterialLedger', RawMaterialLedgerSchema)
