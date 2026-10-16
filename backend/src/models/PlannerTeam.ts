import mongoose from 'mongoose'

// A crew the Task Planner plans for (e.g. Small items, Flours): who is in it and how many hours each member
// works on each weekday. hours[0] = Sunday … hours[6] = Saturday; 0 = the team is off that day.
// Members are Firebase uids or 'name:<Name>' (people not in MFlow), like PlanCell.assignees.
const PlannerTeamSchema = new mongoose.Schema({
  orgId: { type: String, required: true },
  name: { type: String, required: true },
  members: { type: [String], default: [] },
  hours: { type: [Number], default: [0, 8, 8, 8, 8, 8, 8] },
  // Hours of this team's day kept empty for overflow and catch-up, on one weekday (null = no buffer).
  buffer: { weekday: { type: Number, min: 0, max: 6, default: null }, hours: { type: Number, min: 0, max: 24, default: 0 } },
  sort: { type: Number, default: 0 },
}, { timestamps: true })

PlannerTeamSchema.index({ orgId: 1, name: 1 }, { unique: true })

export default mongoose.model('PlannerTeam', PlannerTeamSchema)
