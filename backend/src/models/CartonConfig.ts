import mongoose from 'mongoose'

// Packets-per-carton, keyed by pack size (grams) and reused by every SKU of that size — pouches AND
// jars alike (W4e). Drives the fill/seal/carton reconciliation: expected cartons = sealed pouches /
// packsPerCarton. Standalone (org-level) so it's edited once per pack size, not per SKU.
const CartonConfigSchema = new mongoose.Schema({
  orgId: { type: String, required: true, index: true },
  packSizeGrams: { type: Number, required: true },   // e.g. 1000 (1kg), 5000 (5kg), 400
  packsPerCarton: { type: Number, required: true },  // e.g. 15, 3
  createdBy: { type: String },
}, { timestamps: true })

CartonConfigSchema.index({ orgId: 1, packSizeGrams: 1 }, { unique: true })

export default mongoose.model('CartonConfig', CartonConfigSchema)
