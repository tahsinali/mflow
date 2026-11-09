import mongoose from 'mongoose'

// Append-only signed movements for raw materials. On-hand(material) = Σ delta over its lots;
// lot remaining = Σ delta for that lotId. Never updated/deleted. Mirrors MaterialLedger.
const RawMaterialLedgerSchema = new mongoose.Schema({
  orgId: { type: String, required: true, index: true },
  rawMaterialId: { type: mongoose.Schema.Types.ObjectId, ref: 'RawMaterial', required: true, index: true },
  lotId: { type: String, required: true },
  delta: { type: Number, required: true },   // +receipt/stock_in, -consumption/write_off
  reason: { type: String, required: true,
    enum: ['receipt', 'consumption', 'write_off', 'stock_in', 'adjustment', 'receipt_reversal'] },
  jobId: { type: mongoose.Schema.Types.ObjectId, ref: 'ProductionJob' },
  poId: { type: mongoose.Schema.Types.ObjectId, ref: 'MaterialPO' },
  challanId: { type: mongoose.Schema.Types.ObjectId, ref: 'Challan' },  // set on rows posted by services/dispatchBackflush.ts
  note: { type: String },
  // Moves grain between a real lot and the material's seed lot, leaving the material's total alone: a milling run says
  // which lot was used, while the dispatch that ships the flour is what takes it off stock (services/production.ts).
  lotTransfer: { type: Boolean },
  createdBy: { type: String, required: true },
}, { timestamps: true })

RawMaterialLedgerSchema.index({ orgId: 1, rawMaterialId: 1 })
RawMaterialLedgerSchema.index({ orgId: 1, lotId: 1 })
RawMaterialLedgerSchema.index({ orgId: 1, challanId: 1 }, { sparse: true })
export default mongoose.model('RawMaterialLedger', RawMaterialLedgerSchema)
