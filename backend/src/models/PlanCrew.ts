import mongoose from 'mongoose'

// Who works a Work-tab section on one day (Tahsin 2026-11-06: plan by crew, not by product). The section is a task —
// stickering, batch-coding, grinding, mixing, making — or a way of filling: 'ffs', 'small', 'hand'. Saving a crew copies
// it onto that section's PlanCell rows for the day, so the older views and the hours engine keep reading
// PlanCell.assignees; a cell created later takes the crew too. Members are Firebase uids or 'name:<Name>'.
export const SECTION_KEYS = ['stickering', 'batch_coding', 'grinding', 'mixing', 'making', 'ffs', 'small', 'hand'] as const
export type SectionKey = typeof SECTION_KEYS[number]

const PlanCrewSchema = new mongoose.Schema({
  orgId: { type: String, required: true },
  sectionKey: { type: String, enum: SECTION_KEYS, required: true },
  date: { type: String, required: true },          // local 'YYYY-MM-DD'
  assignees: { type: [String], default: [] },
  // Set by Plan the week ('rhythm' from the rhythm, 'auto' from last week); none = set by a person, which a replan keeps.
  source: { type: String, enum: ['rhythm', 'auto'], default: undefined },
  updatedBy: { type: String, required: true },
}, { timestamps: true })

PlanCrewSchema.index({ orgId: 1, sectionKey: 1, date: 1 }, { unique: true })
PlanCrewSchema.index({ orgId: 1, date: 1 })

export default mongoose.model('PlanCrew', PlanCrewSchema)
