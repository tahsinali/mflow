import mongoose from 'mongoose'

// One stock-keeping raw material (grain/additive). On-hand is derived from RawMaterialLedger
// (Slice 2), not stored here. Holds the procurement price catalogue (unitCost/HSN/GST/COO) that
// fills real PO totals/tax. varietyKey ↔ ProductionJob.grainVariety links single-grain products.
const RawMaterialSchema = new mongoose.Schema({
  orgId: { type: String, required: true, index: true },
  name: { type: String, required: true },
  varietyKey: { type: String, required: true },
  category: { type: String, enum: ['grain', 'additive', 'other'], default: 'grain' },
  unit: { type: String, default: 'kg' },
  unitCost: { type: Number },
  hsn: { type: String },
  gstRate: { type: Number },
  countryOfOrigin: { type: String },
  preferredVendorId: { type: mongoose.Schema.Types.ObjectId, ref: 'Vendor' },
  parLevel: { type: Number, default: 0 },
  amberThreshold: { type: Number, default: 0 },
  redThreshold: { type: Number, default: 0 },
  orderMultiple: { type: Number, default: 1 },
  leadTimeDays: { type: Number, default: 0 },        // supplier lead time (days); drives the future low-stock alert lookahead
  // Lot-expiry shelf life (days). When set, an inwarded lot with no printed expiry gets
  // expiresAt = receivedAt + shelfLifeDays. Covers grain + additives (same GrainLot model).
  shelfLifeDays: { type: Number },
  active: { type: Boolean, default: true },
  createdBy: { type: String, required: true },
}, { timestamps: true })

RawMaterialSchema.index({ orgId: 1, active: 1 })
RawMaterialSchema.index({ orgId: 1, varietyKey: 1 })
export default mongoose.model('RawMaterial', RawMaterialSchema)
