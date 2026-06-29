import mongoose from 'mongoose'

// A batch of finished retail units produced by one job (created when its Box & Carton step
// completes). Immutable identity/attributes live here; quantity movements live in FinishedGoodsLedger
// (on-hand = Σ delta for the lot). Mirrors the GrainLot + RawMaterialLedger split for raw materials.
const FinishedGoodsLotSchema = new mongoose.Schema({
  orgId: { type: String, required: true, index: true },
  jobId: { type: mongoose.Schema.Types.ObjectId, ref: 'ProductionJob', index: true },   // optional: absent for white-label arrivals
  source: { type: String, enum: ['production', 'white_label'], default: 'production' },
  vendorId: { type: mongoose.Schema.Types.ObjectId, ref: 'Vendor' },
  supplierBatchRef: { type: String },
  receivedAt: { type: Date },
  batchCode: { type: String, index: true },   // for recall / traceability (FEFO uses expiryDate)
  clientSku: { type: String },
  productLabel: { type: String },
  grainVariety: { type: String },
  packSizeGrams: { type: Number },
  packForm: { type: String },                  // pouch | jar | carton
  producedQty: { type: Number, required: true },   // units at production (the +produced ledger row)
  expiryDate: { type: Date },
  mrp: { type: Number },
  unitSellPrice: { type: Number },             // ₹/unit the buyer pays — FG value at sell price
  unitCost: { type: Number },                  // ₹/unit produced cost (optional; for cost-basis valuation)
  createdBy: { type: String, required: true },
}, { timestamps: true })

FinishedGoodsLotSchema.index({ orgId: 1, clientSku: 1 })
FinishedGoodsLotSchema.index({ orgId: 1, jobId: 1 }, { unique: true, partialFilterExpression: { jobId: { $exists: true } } }) // one FG lot per producing job; white-label lots (no jobId) are excluded from this constraint

export default mongoose.model('FinishedGoodsLot', FinishedGoodsLotSchema)
