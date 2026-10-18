import mongoose from 'mongoose'

// A product family (Breakfast, Spices, Flours): products planned together by one team, with the same steps,
// filled the same way and at the same speeds. Products join through PlannerProduct.familyId.
//   steps    — the optional steps this family does (filling + dispatch are always on)
//   filling  — how it is filled: by hand, on the FFS (rolls = auto, pouches = semi) or on the small machine
//   rates    — per person per hour: packs for stickering / batch-coding / hand filling, kg for grinding / mixing
//   buyers   — who places a raw-material / packing-material order when the family's box is ticked
//   fillAhead — fill only orders due within N days of the fill day (null = any)
const PlannerFamilySchema = new mongoose.Schema({
  orgId: { type: String, required: true },
  name: { type: String, required: true },
  teamId: { type: String, default: null },
  steps: { type: [{ type: String, enum: ['stickering', 'batch_coding', 'grinding', 'mixing', 'making'] }], default: [] },
  filling: { type: String, enum: ['hand', 'ffs', 'small'], default: 'hand' },
  rates: {
    stickering: { type: Number, default: 500 },
    batch_coding: { type: Number, default: 800 },
    grinding: { type: Number, default: 200 },
    mixing: { type: Number, default: 200 },
    making: { type: Number, default: 20 },   // kg/h
    hand_filling: { type: Number, default: 120 },
  },
  buyers: { raw: { type: String, default: null }, pack: { type: String, default: null } },
  // Fill only orders due within this many days after the fill day (1 = today + tomorrow, for NOICE's daily
  // batches). null = any open order, as far as the hours go.
  fillAhead: { type: Number, default: null, min: 0, max: 14 },
  sort: { type: Number, default: 0 },
}, { timestamps: true })

PlannerFamilySchema.index({ orgId: 1, name: 1 }, { unique: true })

export default mongoose.model('PlannerFamily', PlannerFamilySchema)
