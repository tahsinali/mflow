import mongoose from 'mongoose'

// Default materials a product-SKU consumes. Packer may substitute at pack time;
// actual consumption records what was picked, not these defaults.
const MaterialBomSchema = new mongoose.Schema({
  orgId: { type: String, required: true, index: true },
  productSku: { type: String, required: true },
  lines: [{
    materialId: { type: mongoose.Schema.Types.ObjectId, ref: 'PackingMaterial', required: true },
    qty: { type: Number, required: true },     // per unit packed
    isDefault: { type: Boolean, default: true },
  }],
  updatedBy: { type: String, required: true },
  isTest: { type: Boolean, default: false, index: true },
}, { timestamps: true })

MaterialBomSchema.index({ orgId: 1, productSku: 1 }, { unique: true })
export default mongoose.model('MaterialBom', MaterialBomSchema)
