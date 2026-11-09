import mongoose from 'mongoose'

// One per org: the two packing machines and the weekly buffer.
//   ffs.rates          — packs per machine hour by pack size, on rolls (fully automatic) and in pouches (semi)
//   ffs.changeoverHours — lost on every switch of product or rolls ↔ pouches within a day
//   small.rates        — packs per machine hour by pack size; small.dailyMax = most packs it takes in a day,
//                        the rest of that day's filling goes by hand
//   buffer             — hours of one team's day kept empty (weekday 0 = Sunday)
const RateRow = new mongoose.Schema({ packSizeGrams: Number, roll: Number, pouch: Number, rate: Number }, { _id: false })
const PlannerSettingsSchema = new mongoose.Schema({
  orgId: { type: String, required: true, unique: true },
  ffs: {
    rates: { type: [RateRow], default: [{ packSizeGrams: 1000, roll: 600, pouch: 250 }, { packSizeGrams: 5000, roll: 300, pouch: 120 }] },
    changeoverHours: { type: Number, default: 0.5 },
  },
  small: {
    rates: { type: [RateRow], default: [{ packSizeGrams: 100, rate: 200 }] },
    dailyMax: { type: Number, default: 1500 },
  },
  // The Work tab's hours row turns orange above this many hours in a section's day (Tahsin 2026-11-06).
  workdayHours: { type: Number, default: 8, min: 1, max: 24 },
  // Names of people not in MFlow ('name:<Name>') taken off the suggestions in Setup. Past days keep them.
  removedNames: { type: [String], default: [] },
  buffer: {
    teamId: { type: String, default: null },
    weekday: { type: Number, default: 2, min: 0, max: 6 },
    hours: { type: Number, default: 4 },
  },
}, { timestamps: true })

export default mongoose.model('PlannerSettings', PlannerSettingsSchema)
