import mongoose from 'mongoose'

// Milling Plan History (Task: history tab): Demand and Stock are LIVE-only concepts everywhere else in
// the app (computeStock/computeMillingPlan always recompute from current state, nothing is stored per
// day) — so a past day's Demand/Stock has no record unless captured at the time. One row per
// {orgId, day, variety}, written once at end-of-day by the EOD sweep (services/millingSnapshot.ts).
// Target/Actual Milled do NOT need this table — both are already day-keyed on ProductionPlan/SubLot and
// stay live-queryable for any day, past or present.
const MillingDailySnapshotSchema = new mongoose.Schema({
  orgId: { type: String, required: true, index: true },
  day: { type: String, required: true },      // IST yyyy-mm-dd
  variety: { type: String, required: true },
  demandKg: { type: Number, required: true },
  poolKg: { type: Number, required: true },
}, { timestamps: true })

MillingDailySnapshotSchema.index({ orgId: 1, day: 1, variety: 1 }, { unique: true })

export default mongoose.model('MillingDailySnapshot', MillingDailySnapshotSchema)
