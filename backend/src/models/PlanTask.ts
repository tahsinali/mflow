import mongoose from 'mongoose'

// A planned task with no product on a date: a routine task from the rhythm, or a material order raised by
// ticking a family's Raw / Pack box. Prints on the assignees' day sheets. source 'rhythm' = written by Fill
// from rhythm (a refill replaces it); anything else was added or edited by hand and is left alone.
const PlanTaskSchema = new mongoose.Schema({
  orgId: { type: String, required: true },
  date: { type: String, required: true },          // local 'YYYY-MM-DD'
  kind: { type: String, enum: ['routine', 'order'], required: true },
  task: { type: String, required: true },
  assignees: { type: [String], default: [] },
  hours: { type: Number, default: 0.5, min: 0, max: 24 },
  familyId: { type: String, default: null },
  material: { type: String, enum: ['raw', 'pack', null], default: null },
  neededBy: { type: String, default: null },
  // A material order belongs to the planner window it was ticked in (its first day), so the box knows its state.
  forStart: { type: String, default: null },
  source: { type: String, enum: ['rhythm', 'auto', null], default: null },   // 'auto': a material order raised by its box
  // Counted tasks (Tahsin 2026-10-21): Stickering / Batch-coding, one a day for all products — a target (units) and an
  // actual (doneUnits, null = not entered yet), like a product line. null units = an ordinary tick-done task.
  units: { type: Number, default: null, min: 0 },
  doneUnits: { type: Number, default: null, min: 0 },
  done: { type: Boolean, default: false },
  updatedBy: { type: String, required: true },
}, { timestamps: true })

PlanTaskSchema.index({ orgId: 1, date: 1 })

export default mongoose.model('PlanTask', PlanTaskSchema)
