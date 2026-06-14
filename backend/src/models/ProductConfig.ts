import mongoose from 'mongoose'

const ProductConfigSchema = new mongoose.Schema({
  orgId: { type: String, required: true, index: true },
  productKey: { type: String, required: true },   // grainVariety, e.g. 'ragi'
  kgPerDrum: { type: Number, required: true },
  updatedBy: { type: String, required: true },
}, { timestamps: true })

ProductConfigSchema.index({ orgId: 1, productKey: 1 }, { unique: true })

export default mongoose.model('ProductConfig', ProductConfigSchema)
