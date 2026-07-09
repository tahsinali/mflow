import mongoose from 'mongoose'
import { PSD_DEFAULT_SPEC } from '../constants/psd'

const ProductConfigSchema = new mongoose.Schema({
  orgId: { type: String, required: true, index: true },
  productKey: { type: String, required: true },   // grainVariety, e.g. 'ragi'
  // DEPRECATED (drums→kg migration, 2026-07): sub-lots are measured in kg directly. Retained
  // (optional) only so historical audit rows + any un-backfilled legacy sub-lot fallback still read.
  kgPerDrum: { type: Number },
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
  // Assembly-blend (Option A): a finished SKU built by mixing existing intermediate flours + non-milled
  // additives (e.g. pancake mix), as opposed to a 'milled' product made from raw grain. Drives the
  // blend task-graph + consumption. Default 'milled' so every existing config is unchanged.
  productType: { type: String, enum: ['milled', 'blend'], default: 'milled' },
  // Components for a productType:'blend'. fraction = share of OUTPUT kg (Σ ≈ 1.0).
  //  - kind 'grain':        ref = grain variety (productKey). MILLED TO ORDER — drawn from the derived
  //                         flour pool, and the shortfall is provisioned as a per-composite milling job
  //                         (consolidated by variety on the run card). Debited from the pool like intermediate.
  //  - kind 'intermediate': ref = source variety productKey; drawn from the derived flour pool (no auto-mill).
  //  - kind 'additive':     ref = RawMaterial _id (string); drawn FEFO from stock at blend completion.
  blendRecipe: {
    type: [{
      _id: false,
      kind: { type: String, enum: ['intermediate', 'grain', 'additive'], required: true },
      ref: { type: String, required: true },
      fraction: { type: Number, required: true },
    }],
    default: [],
  },
  updatedBy: { type: String, required: true },
}, { timestamps: true })

ProductConfigSchema.index({ orgId: 1, productKey: 1 }, { unique: true })

export default mongoose.model('ProductConfig', ProductConfigSchema)
