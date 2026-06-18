import mongoose from 'mongoose'

const TaskSchema = new mongoose.Schema({
  orgId: { type: String, required: true, index: true },
  jobId: { type: mongoose.Schema.Types.ObjectId, ref: 'ProductionJob', required: true, index: true },
  taskType: { type: String, required: true },
  roleRequired: {
    type: String,
    enum: ['plant_manager','ops_manager','quality_manager','supervisor',
           'inventory_manager','miller','siever','packer','dispatcher'],
    required: true
  },
  assignedTo: { type: String },
  assignedToName: { type: String },
  dependsOn: [{ type: mongoose.Schema.Types.ObjectId, ref: 'Task' }],
  startsAfter: { type: String },   // taskType (same job) that must START before this unlocks; see flour.ts
  status: {
    type: String,
    enum: ['locked', 'ready', 'in_progress', 'done', 'blocked', 'expired'],
    default: 'locked'
  },
  statusBeforeExpiry: { type: String },   // set on PO expiry, cleared on reopen
  dueDate: Date, // backward-scheduled stage due date; absent on legacy tasks
  readyAt: Date,
  startedAt: Date,
  completedAt: Date,
  durationMinutes: Number,
  completionData: { type: mongoose.Schema.Types.Mixed, default: {} },
  notes: String,
  photoUrls: [String],
  equipmentId: { type: mongoose.Schema.Types.ObjectId, ref: 'Equipment' },
  sequence: { type: Number, required: true },
}, { timestamps: true })

TaskSchema.index({ orgId: 1, status: 1, roleRequired: 1 })
TaskSchema.index({ orgId: 1, assignedTo: 1, status: 1 })

export default mongoose.model('Task', TaskSchema)
