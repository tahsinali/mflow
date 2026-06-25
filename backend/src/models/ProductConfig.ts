import mongoose from 'mongoose'
import { PSD_DEFAULT_SPEC } from '../constants/psd'

const ProductConfigSchema = new mongoose.Schema({
  orgId: { type: String, required: true, index: true },
  productKey: { type: String, required: true },   // grainVariety, e.g. 'ragi'
  kgPerDrum: { type: Number, required: true },
  minStockKg: { type: Number, default: 0 },       // safety-stock floor; projected on-hand below this = "short"
  yieldPct: { type: Number, default: 0.92 },       // extraction/yield; raw grain required = flour × (1 + (1 − yieldPct))
  psdSpec: { type: mongoose.Schema.Types.Mixed, default: () => JSON.parse(JSON.stringify(PSD_DEFAULT_SPEC)) },
  lotSizeDrums: { type: Number, default: 2 },
  machineFilled: { type: Boolean, default: false }, // WS-6 21b: packed on a filling machine (vs manual) → stamps fill task fillMethod
  needsReview: { type: Boolean, default: false },   // true on auto-created stubs until an admin saves real kgPerDrum
  // M5 Slice 4 — product→raw mapping (at most one populated; both absent = in_house single-grain).
  rawMaterialId: { type: mongoose.Schema.Types.ObjectId, ref: 'RawMaterial' }, // repack/outsourced 1:1
  grainRecipe: [{
    _id: false,
    rawMaterialId: { type: mongoose.Schema.Types.ObjectId, ref: 'RawMaterial', required: true },
    fraction: { type: Number, required: true },                                // in_house blend; Σ ≈ 1
  }],
  updatedBy: { type: String, required: true },
}, { timestamps: true })

ProductConfigSchema.index({ orgId: 1, productKey: 1 }, { unique: true })

export default mongoose.model('ProductConfig', ProductConfigSchema)
