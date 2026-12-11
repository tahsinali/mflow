import mongoose from 'mongoose'

// One planner window's incoming demand, stored (Tahsin 2026-10-18: the 8-week trend should read stored numbers, not
// recount every order on each page load). units = every order line due in [start, start + 6], shipped or not
// ("demand is demand"); kg = those units × their pack size, where known (unsizedUnits = the rest).
// computedAt decides when it is counted again: a past window once a day (a late PO or a new SKU mapping can still
// change it), the current one every 10 minutes.
const DemandWeekSchema = new mongoose.Schema({
  orgId: { type: String, required: true },
  start: { type: String, required: true },          // local 'YYYY-MM-DD', the window's first day
  units: { type: Number, default: 0 },
  kg: { type: Number, default: 0 },
  unsizedUnits: { type: Number, default: 0 },
  // ₹ at PO line prices (ex-GST); unpricedUnits = units with no price. Missing (stored before ₹ existed) = counted again.
  rs: { type: Number, default: undefined },
  unpricedUnits: { type: Number, default: 0 },
  // Per channel = per company (the PAN inside the GSTIN: FirstClub Bangalore + Hyderabad = FirstClub). null = not
  // counted yet (a window stored before channels existed), so it is counted again.
  byChannel: { type: [{ _id: false, key: String, label: String, units: Number, kg: Number, rs: Number }], default: undefined },
  // What has shipped against the POs due in this window, whenever it left, in the same shape as the demand above. It can
  // never exceed what was ordered. Missing = stored before this existed, so it is counted again.
  shippedByDue: {
    type: new mongoose.Schema({
      units: Number, kg: Number, unsizedUnits: Number, rs: Number, unpricedUnits: Number,
      byChannel: [{ _id: false, key: String, label: String, units: Number, kg: Number, rs: Number }],
    }, { _id: false }),
    default: undefined,
  },
  computedAt: { type: Date, required: true },
}, { timestamps: true })

DemandWeekSchema.index({ orgId: 1, start: 1 }, { unique: true })

export default mongoose.model('DemandWeek', DemandWeekSchema)
