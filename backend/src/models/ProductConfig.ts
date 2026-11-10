import mongoose from 'mongoose'
import { PSD_DEFAULT_SPEC } from '../constants/psd'

const ProductConfigSchema = new mongoose.Schema({
  orgId: { type: String, required: true, index: true },
  productKey: { type: String, required: true },   // grainVariety, e.g. 'ragi'
  // DEPRECATED (drums→kg migration, 2026-07): sub-lots are measured in kg directly. Retained
  // (optional) only so historical audit rows + any un-backfilled legacy sub-lot fallback still read.
  kgPerDrum: { type: Number },
  minStockKg: { type: Number, default: 0 },       // safety-stock floor; projected on-hand below this = "short"
  yieldPct: { type: Number, default: 0.96 },       // extraction/yield; raw grain required = flour ÷ yieldPct
  // Lot-expiry shelf life (days) for intermediate flour. A new sub-lot gets
  // expiresAt = createdAt + shelfLifeDays. Unset → sub-lots have no expiry.
  shelfLifeDays: { type: Number },
  psdSpec: { type: mongoose.Schema.Types.Mixed, default: () => JSON.parse(JSON.stringify(PSD_DEFAULT_SPEC)) },
  lotSizeDrums: { type: Number, default: 2 },
  machineFilled: { type: Boolean, default: false }, // WS-6 21b: packed on a filling machine (vs manual) → stamps fill task fillMethod
  needsReview: { type: Boolean, default: false },   // true on auto-created stubs until an admin saves real kgPerDrum
  // Product recipe. INVARIANT (enforced by the pre('validate') hook below + the /raw-mapping and
  // /blend-recipe routes): at most ONE of {rawMaterialId, milledRecipe, blendRecipe} is populated. A
  // product is MILLED (single raw material, or a multi-grain milled grist) XOR ASSEMBLED (a blend of
  // already-milled flours + additives) — never both. All three absent = an in_house single-grain stub
  // awaiting a rawMaterialId.
  rawMaterialId: { type: mongoose.Schema.Types.ObjectId, ref: 'RawMaterial' }, // MILLED/repack single material, 1:1
  // in_house MULTI-GRAIN milled grist (e.g. multigrain) — the raw grains milled together, Σ ≈ 1.
  // Mutually exclusive with blendRecipe (milled side vs assembled side).
  milledRecipe: [{
    _id: false,
    rawMaterialId: { type: mongoose.Schema.Types.ObjectId, ref: 'RawMaterial', required: true },
    fraction: { type: Number, required: true },
  }],
  // Assembly-blend (Option A): a finished SKU built by mixing existing intermediate flours + non-milled
  // additives (e.g. pancake mix), as opposed to a 'milled' product made from raw grain. Drives the
  // blend task-graph + consumption. Default 'milled' so every existing config is unchanged.
  productType: { type: String, enum: ['milled', 'blend'], default: 'milled' },
  // Components for a productType:'blend'. fraction = share of OUTPUT kg (Σ ≈ 1.0).
  //  - kind 'grain':        ref = grain variety (varietyKey). MILLED TO ORDER — flour drawn from the
  //                         derived pool, shortfall provisioned as a per-composite milling job.
  //  - kind 'repack':       ref = RawMaterial _id (category 'other'); drawn FEFO from its lots at mix.
  //  - kind 'additive':     ref = RawMaterial _id (category 'additive'); drawn FEFO from its lots at mix.
  //  - kind 'intermediate': (legacy) ref = productKey; drawn from the flour pool, no auto-mill.
  // process:true marks a material USED IN MAKING but not part of the recipe's 100 — frying oil/ghee
  // (Tahsin 2026-11-10: 2.5 L oil + 0.5 L ghee fries 52 jars of thekua). Only additive/repack lines. The
  // non-process lines still sum to 1.0; process lines sit on top, so Σ fraction can exceed 1. Every
  // reader multiplies kg × fraction (cost, stock draw, backflush), so they are costed and consumed as-is.
  blendRecipe: {
    type: [{
      _id: false,
      kind: { type: String, enum: ['intermediate', 'grain', 'repack', 'additive'], required: true },
      ref: { type: String, required: true },
      fraction: { type: Number, required: true },
      process: { type: Boolean },
    }],
    default: [],
  },
  updatedBy: { type: String, required: true },
}, { timestamps: true })

ProductConfigSchema.index({ orgId: 1, productKey: 1 }, { unique: true })

// INVARIANT guard for direct document saves (seeds, migrations via .save(), any Model.create). The
// milled-side mapping (rawMaterialId 1:1 OR milledRecipe multi-grain grist) and the blend-side recipe
// (blendRecipe) are mutually exclusive — at most one of the three may be populated. The /raw-mapping and
// /blend-recipe routes are the primary enforcement (they cross-clear the other side); Mongoose does NOT
// run this hook for findOneAndUpdate, so this is defense-in-depth for the create/save paths.
ProductConfigSchema.pre('validate', function () {
  const hasSingle = this.rawMaterialId != null
  const hasMilled = Array.isArray(this.milledRecipe) && this.milledRecipe.length > 0
  const hasBlend = Array.isArray(this.blendRecipe) && this.blendRecipe.length > 0
  if ([hasSingle, hasMilled, hasBlend].filter(Boolean).length > 1) {
    const which = [hasSingle && 'rawMaterialId', hasMilled && 'milledRecipe', hasBlend && 'blendRecipe'].filter(Boolean).join(' + ')
    throw new Error(`ProductConfig ${this.productKey}: at most one of {rawMaterialId, milledRecipe, blendRecipe} may be set (has ${which}).`)
  }
  // Keep productType coherent: a product carrying a blendRecipe is 'blend'.
  if (hasBlend && this.productType !== 'blend') this.productType = 'blend'
})

export default mongoose.model('ProductConfig', ProductConfigSchema)
