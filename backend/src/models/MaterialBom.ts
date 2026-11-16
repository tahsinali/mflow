import mongoose from 'mongoose'

// Default materials a product-SKU consumes. Packer may substitute at pack time;
// actual consumption records what was picked, not these defaults.
const BomLine = {
  materialId: { type: mongoose.Schema.Types.ObjectId, ref: 'PackingMaterial', required: true },
  qty: { type: Number, required: true },     // per unit packed
  isDefault: { type: Boolean, default: true },
}

const MaterialBomSchema = new mongoose.Schema({
  orgId: { type: String, required: true, index: true },
  productSku: { type: String, required: true },
  lines: [BomLine],
  // Costing only (MIS / P&L / SKU profit): the packing lists this SKU used BEFORE `lines`, each in force until
  // `until` (exclusive), so a pack change costs from the day it happened instead of restating earlier months.
  // Empty for almost every SKU — then `lines` costs every date, as before. Stock (pack / dispatch backflush)
  // always draws `lines`, the list in force now. Sharbati 1 kg moved to a printed pouch from 16 Nov 2026.
  earlier: { type: [{ lines: [BomLine], until: { type: Date, required: true } }], default: [] },
  updatedBy: { type: String, required: true },
}, { timestamps: true })

MaterialBomSchema.index({ orgId: 1, productSku: 1 }, { unique: true })
export default mongoose.model('MaterialBom', MaterialBomSchema)
