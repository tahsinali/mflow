import mongoose from 'mongoose'

// Append-only signed movements. On-hand(material) = Σ delta. Never updated/deleted.
const MaterialLedgerSchema = new mongoose.Schema({
  orgId: { type: String, required: true, index: true },
  materialId: { type: mongoose.Schema.Types.ObjectId, ref: 'PackingMaterial', required: true, index: true },
  delta: { type: Number, required: true },   // +receipt/stock_in, -consumption/misprint/write_off
  reason: { type: String, required: true,
    enum: ['receipt', 'consumption', 'misprint', 'stock_in', 'write_off', 'leftover_reuse', 'adjustment'] },
  jobId: { type: mongoose.Schema.Types.ObjectId, ref: 'ProductionJob' },
  poId: { type: mongoose.Schema.Types.ObjectId, ref: 'MaterialPO' },
  note: { type: String },
  createdBy: { type: String, required: true },
  isTest: { type: Boolean, default: false, index: true },
}, { timestamps: true })

MaterialLedgerSchema.index({ orgId: 1, materialId: 1 })
export default mongoose.model('MaterialLedger', MaterialLedgerSchema)
