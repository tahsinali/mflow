import mongoose from 'mongoose'

// Append-only signed movements. On-hand(material) = Σ delta. Never updated/deleted.
const MaterialLedgerSchema = new mongoose.Schema({
  orgId: { type: String, required: true, index: true },
  materialId: { type: mongoose.Schema.Types.ObjectId, ref: 'PackingMaterial', required: true, index: true },
  delta: { type: Number, required: true },   // +receipt/stock_in, -consumption/misprint/write_off
  reason: { type: String, required: true,
    enum: ['receipt', 'consumption', 'misprint', 'stock_in', 'write_off', 'leftover_reuse', 'adjustment', 'receipt_reversal'] },
  jobId: { type: mongoose.Schema.Types.ObjectId, ref: 'ProductionJob' },
  poId: { type: mongoose.Schema.Types.ObjectId, ref: 'MaterialPO' },
  challanId: { type: mongoose.Schema.Types.ObjectId, ref: 'Challan' },  // set on rows posted by services/dispatchBackflush.ts
  note: { type: String },
  // receipt rows: ₹ per piece this receipt cost, ex-GST (the receiver's price, else the PO line's; an invoice's line
  // price). MIS prices packing from the latest receipt on or before the month's end (services/mis.ts).
  unitCost: { type: Number },
  createdBy: { type: String, required: true },
}, { timestamps: true })

MaterialLedgerSchema.index({ orgId: 1, materialId: 1 })
MaterialLedgerSchema.index({ orgId: 1, challanId: 1 }, { sparse: true })
export default mongoose.model('MaterialLedger', MaterialLedgerSchema)
