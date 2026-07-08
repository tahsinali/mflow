import mongoose from 'mongoose'

const TaskSchema = new mongoose.Schema({
  orgId: { type: String, required: true, index: true },
  jobId: { type: mongoose.Schema.Types.ObjectId, ref: 'ProductionJob', required: true, index: true },
  taskType: { type: String, required: true },
  roleRequired: {
    type: String,
    // 'dispatcher' retained here (unlike User.roles): the retired dispatcher role still labels legacy
    // dispatcher_dispatch task rows, and dispatch access is granted via the cross-role rule in canDoTask.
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
  releasedAt: Date,   // last time an owner released this back to the pool (drives the "incomplete task" ribbon)
  completedAt: Date,
  durationMinutes: Number,
  // Watch tower: baseline expected duration, snapshotted at creation so later config edits
  // never rewrite history. Drives overrun + staleness + buffer-burn detection.
  expectedMinutes: { type: Number },
  // Work volume snapshotted at creation, and its basis. Drives the volume-scaled
  // expectedMinutes above, and — paired with durationMinutes on completion — the
  // observed-rate report (services/rateReport.ts). 0 for fixed ('none') tasks.
  volume: { type: Number, default: 0 },
  unitBasis: { type: String, enum: ['kg', 'units', 'none'], default: 'none' },
  // Logging-fidelity hook (set by the freshness sweep, zero worker action). A future
  // gamification module aggregates these per assignedTo. No points/leaderboard now.
  fidelity: {
    wentStale: { type: Boolean, default: false },
    firstStaleAt: { type: Date },
    clearedAt: { type: Date },
  },
  pickupLatencyMs: { type: Number }, // reserved: startedAt − M2 notifiedAt, once M2 lands
  completionData: { type: mongoose.Schema.Types.Mixed, default: {} },
  notes: String,
  photoUrls: [String],
  equipmentId: { type: mongoose.Schema.Types.ObjectId, ref: 'Equipment' },
  sequence: { type: Number, required: true },
  fillMethod: { type: String, enum: ['machine', 'manual'] }, // machine vs manual fill, recorded on the Pack card to split the fill-rate benchmark
}, { timestamps: true })

TaskSchema.index({ orgId: 1, status: 1, roleRequired: 1 })
TaskSchema.index({ orgId: 1, assignedTo: 1, status: 1 })

export default mongoose.model('Task', TaskSchema)
