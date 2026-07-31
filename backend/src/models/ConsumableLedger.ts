import mongoose from 'mongoose'

// Append-only signed movements for consumables. On-hand(consumable) = Σ delta. Never updated/deleted.
// Only two ways stock moves: a PO receipt (+) or a manual adjustment (±, e.g. logging usage or a
// stock-take correction). There is deliberately NO job-consumption reason — consumables are a
// standalone inventory, not drawn down by production.
const ConsumableLedgerSchema = new mongoose.Schema({
  orgId: { type: String, required: true, index: true },
  consumableId: { type: mongoose.Schema.Types.ObjectId, ref: 'Consumable', required: true, index: true },
  delta: { type: Number, required: true },   // +receipt, ± adjustment / write-off
  reason: { type: String, required: true, enum: ['receipt', 'adjustment', 'write_off', 'receipt_reversal'] },
  poId: { type: mongoose.Schema.Types.ObjectId, ref: 'MaterialPO' },
  note: { type: String },
  createdBy: { type: String, required: true },
}, { timestamps: true })

ConsumableLedgerSchema.index({ orgId: 1, consumableId: 1 })
export default mongoose.model('ConsumableLedger', ConsumableLedgerSchema)
