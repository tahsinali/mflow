import mongoose from 'mongoose'

const TaskDurationConfigSchema = new mongoose.Schema({
  orgId: { type: String, required: true, index: true },
  taskType: { type: String, required: true },
  expectedMinutes: { type: Number, required: true, min: 1 },
}, { timestamps: true })

TaskDurationConfigSchema.index({ orgId: 1, taskType: 1 }, { unique: true })

export default mongoose.model('TaskDurationConfig', TaskDurationConfigSchema)
