import mongoose from 'mongoose'

// Per-org override of the linear duration model for one task type.
// expectedMinutes = setupMinutes + perUnitMinutes × volume (see services/durations.ts).
const TaskDurationConfigSchema = new mongoose.Schema({
  orgId: { type: String, required: true, index: true },
  taskType: { type: String, required: true },
  setupMinutes: { type: Number, required: true, min: 0 },
  perUnitMinutes: { type: Number, required: true, min: 0, default: 0 },
}, { timestamps: true })

TaskDurationConfigSchema.index({ orgId: 1, taskType: 1 }, { unique: true })

export default mongoose.model('TaskDurationConfig', TaskDurationConfigSchema)
