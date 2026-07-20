import mongoose from 'mongoose'

// A recurring facility-compliance activity: "what must happen, how often, who owns it". Feeds two
// surfaces — the assignee's "My Compliance" due list, and the daily overdue sweep. One engine covers
// all three log types (maintenance / hygiene / pest) discriminated by `type`; the handful of
// type-specific fields live on the log entry, not here. Master/config data → isTest defaults false.
const ComplianceScheduleSchema = new mongoose.Schema({
  orgId: { type: String, required: true, index: true },
  type: { type: String, enum: ['maintenance', 'hygiene', 'pest'], required: true },
  title: { type: String, required: true },              // "Daily sifter cleaning", "Monthly stone-mill service"
  target: { type: String, default: '' },                // free-text zone / station (hygiene, pest)
  equipmentId: { type: mongoose.Schema.Types.ObjectId, ref: 'Equipment' }, // maintenance: the machine
  frequency: { type: String, enum: ['daily', 'weekly', 'biweekly', 'monthly', 'quarterly'], required: true },
  intervalDays: { type: Number },                       // optional override; wins over `frequency` when set
  // Assignment is EITHER a single named person (assignedTo) OR a whole role (assignedRole). A role
  // fans the activity out to everyone holding that role, each of whom must complete it every cycle —
  // "daily surface cleaning by each packer". Per-person due is derived from each worker's own logs, so
  // the schedule's `nextDueAt` acts only as the shared first-due anchor for role schedules.
  assignedTo: { type: String, default: '' },            // Firebase uid of the responsible person
  assignedToName: { type: String, default: '' },        // denormalised for display
  assignedRole: { type: String, default: '' },          // role this fans out to (mutually exclusive with assignedTo)
  vendorId: { type: mongoose.Schema.Types.ObjectId, ref: 'Vendor' }, // pest contractor / repair vendor
  // Optional per-item attestation list — "hand washed", "jewellery removed", "nails not painted".
  // Rendered as checkboxes on the log form and SNAPSHOTTED onto each log, so editing the wording
  // here never rewrites what a worker actually attested to on a past entry.
  checklist: { type: [String], default: [] },
  // Optional yes/no questions — "Any pest sighting?", "Machine guard in place?". Unlike a checklist
  // item (ticked or not), each carries an explicit recorded answer. Snapshotted onto the log too.
  questions: { type: [String], default: [] },
  requiresVerify: { type: Boolean, default: false },    // needs a second-person sign-off
  nextDueAt: { type: Date, required: true },
  lastCompletedAt: { type: Date },
  active: { type: Boolean, default: true },
  isTest: { type: Boolean, default: false },
  createdBy: { type: String, required: true },
}, { timestamps: true })

ComplianceScheduleSchema.index({ orgId: 1, active: 1, type: 1 })
ComplianceScheduleSchema.index({ orgId: 1, assignedTo: 1, active: 1 })
ComplianceScheduleSchema.index({ orgId: 1, assignedRole: 1, active: 1 })

export default mongoose.model('ComplianceSchedule', ComplianceScheduleSchema)
