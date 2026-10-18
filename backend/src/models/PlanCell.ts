import mongoose from 'mongoose'

// One (product, sub-task, local date) square of the Task Planner grid: planned units, who does it,
// and — once the day has started — what was actually done (null = not entered yet, which is
// different from 0 = nothing done). Standalone by design: never read by jobs, tasks or stock.
// An empty cell (planned 0, nobody, no actual) is deleted rather than stored.
const PlanCellSchema = new mongoose.Schema({
  orgId: { type: String, required: true },
  ourSku: { type: String, required: true },
  step: { type: String, enum: ['grinding', 'mixing', 'making', 'batch_coding', 'stickering', 'filling_casing', 'dispatch'], required: true },
  date: { type: String, required: true },          // local 'YYYY-MM-DD'
  plannedUnits: { type: Number, default: 0, min: 0 },
  assignees: { type: [String], default: [] },       // Firebase uids (User.firebaseUid), or 'name:<Name>' for people not in MFlow
  doneUnits: { type: Number, default: null, min: 0 },
  // Who made it: 'rhythm' = Fill from rhythm (a refill may replace it); 'auto' = planned by the app (prep before a
  // new dispatch; a refill keeps it). Any hand edit clears it, so the tile's icon turns from system to person.
  source: { type: String, enum: ['rhythm', 'auto', null], default: null },
  updatedBy: { type: String, required: true },
}, { timestamps: true })

PlanCellSchema.index({ orgId: 1, ourSku: 1, step: 1, date: 1 }, { unique: true })
PlanCellSchema.index({ orgId: 1, date: 1 })          // day sheet, copy last week

export default mongoose.model('PlanCell', PlanCellSchema)
