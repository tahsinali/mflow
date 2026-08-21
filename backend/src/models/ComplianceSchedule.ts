import mongoose from 'mongoose'

// A recurring facility-compliance activity: "what must happen, how often, who owns it". Feeds two
// surfaces — the assignee's "My Compliance" due list, and the daily overdue sweep. One engine covers
// the log types (maintenance / hygiene / pest / general) discriminated by `type`; the handful of
// type-specific fields live on the log entry, not here. Master/config data → isTest defaults false.
const ComplianceScheduleSchema = new mongoose.Schema({
  orgId: { type: String, required: true, index: true },
  type: { type: String, enum: ['maintenance', 'hygiene', 'pest', 'general'], required: true },
  title: { type: String, required: true },              // "Daily sifter cleaning", "Monthly stone-mill service"
  target: { type: String, default: '' },                // free-text zone / station (hygiene, pest)
  equipmentId: { type: mongoose.Schema.Types.ObjectId, ref: 'Equipment' }, // maintenance: the machine
  frequency: { type: String, enum: ['daily', 'weekly', 'biweekly', 'monthly', 'quarterly'], required: true },
  intervalDays: { type: Number },                       // optional override; wins over `frequency` when set
  // Assignment names any number of people AND any number of roles. A role fans the activity out to
  // everyone holding it; every named person and every role member owes their OWN completion each
  // cycle — "daily surface cleaning by each packer". Whenever a schedule lands on more than one
  // person, per-person due is derived from that worker's own logs and `nextDueAt` acts only as the
  // shared first-due anchor. Read assignment via the helpers in services/compliance (assignedUidsOf /
  // assignedRolesOf / fansOut), never off these fields directly.
  assignedUids: { type: [String], default: [] },        // Firebase uids of the responsible people
  assignedNames: { type: [String], default: [] },       // denormalised for display, parallel to assignedUids
  assignedRoles: { type: [String], default: [] },       // roles this fans out to
  // Legacy singular fields. Still written (mirroring the first array entry) and still the only
  // assignment pre-multi-assign documents carry, so reads must fall back to them. Do not add new
  // readers of these — go through the helpers.
  assignedTo: { type: String, default: '' },
  assignedToName: { type: String, default: '' },
  assignedRole: { type: String, default: '' },
  vendorId: { type: mongoose.Schema.Types.ObjectId, ref: 'Vendor' }, // pest contractor / repair vendor
  // Optional per-item attestation list — "hand washed", "jewellery removed", "nails not painted".
  // Rendered as checkboxes on the log form and SNAPSHOTTED onto each log, so editing the wording
  // here never rewrites what a worker actually attested to on a past entry.
  checklist: { type: [String], default: [] },
  // Optional yes/no questions — "Any pest sighting?", "Machine guard in place?". Unlike a checklist
  // item (ticked or not), each carries an explicit recorded answer. Snapshotted onto the log too.
  questions: { type: [String], default: [] },
  // Optional reference-only material/parts list — "what to bring" for this recurring task (grease,
  // cleaning agent, bait). NOT a stock movement — Consumables inventory is never touched. `cost` is
  // optional ₹, for costing only.
  materials: {
    type: [new mongoose.Schema({
      item: { type: String, required: true },
      qty: { type: Number },
      unit: { type: String, default: '' },
      cost: { type: Number },
    }, { _id: false })],
    default: [],
  },
  // Needs a second-person sign-off. Defaults true — every new schedule requires a verifier, since
  // the expiry/grace-extension mechanic (services/complianceExpiry.ts) needs someone positioned to
  // grant it. Existing schedules are brought up to date by hand in the setup UI, not migrated.
  requiresVerify: { type: Boolean, default: true },
  // Named verifiers: specific people who sign off on this schedule's work, OVERRIDING the role
  // ladder (services/complianceVerify) for its logs. Empty = fall back to the ladder (the default).
  // `verifierNames` is denormalised for display, parallel to `verifierUids`. The performer is never
  // asked to verify their own work — if they are the sole named verifier the log falls back to the
  // ladder. A named verifier whose account is later deactivated/deleted is surfaced as a reassign
  // warning on the setup screen (their uid drops out of the active-assignee list).
  verifierUids: { type: [String], default: [] },
  verifierNames: { type: [String], default: [] },
  nextDueAt: { type: Date, required: true },
  lastCompletedAt: { type: Date },
  active: { type: Boolean, default: true },
  isTest: { type: Boolean, default: false },
  createdBy: { type: String, required: true },
}, { timestamps: true })

ComplianceScheduleSchema.index({ orgId: 1, active: 1, type: 1 })
ComplianceScheduleSchema.index({ orgId: 1, assignedTo: 1, active: 1 })
ComplianceScheduleSchema.index({ orgId: 1, assignedRole: 1, active: 1 })
// Multi-assign lookups: "/mine" ORs across all four assignment fields, so the arrays need cover too.
ComplianceScheduleSchema.index({ orgId: 1, assignedUids: 1, active: 1 })
ComplianceScheduleSchema.index({ orgId: 1, assignedRoles: 1, active: 1 })

export default mongoose.model('ComplianceSchedule', ComplianceScheduleSchema)
