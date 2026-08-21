import mongoose from 'mongoose'

// One recorded compliance event — a machine serviced, a zone cleaned, a pest station checked. A
// completion of a scheduled activity (scheduleId set) OR an ad-hoc entry (scheduleId null: a reactive
// breakdown repair, a one-off cleaning, a pest sighting). The only type-specific data lives in
// `details`. Photos are Firebase Storage download URLs (uploaded client-side). Cost fields inside
// `details` are stripped for non-plant_manager readers at the route layer (₹-visibility rule).
const PhotoSchema = new mongoose.Schema({
  url: { type: String, required: true },
  uploadedAt: { type: Date, default: Date.now },
  by: { type: String },                                 // uid of uploader
}, { _id: false })

// Snapshot of the schedule's checklist as it stood when this entry was recorded, with what the
// worker actually ticked. Stored per-log (not looked up through the schedule) so the audit trail
// survives later edits to the schedule wording.
const ChecklistItemSchema = new mongoose.Schema({
  label: { type: String, required: true },
  checked: { type: Boolean, default: false },
}, { _id: false })

// Same snapshot treatment for the schedule's yes/no questions. `answer` is '' when the worker left
// it blank — an unanswered question is recorded as unanswered, never silently defaulted to a No.
const AnswerSchema = new mongoose.Schema({
  label: { type: String, required: true },
  answer: { type: String, enum: ['yes', 'no', ''], default: '' },
}, { _id: false })

const ComplianceLogSchema = new mongoose.Schema({
  orgId: { type: String, required: true, index: true },
  type: { type: String, enum: ['maintenance', 'hygiene', 'pest', 'general'], required: true },
  scheduleId: { type: mongoose.Schema.Types.ObjectId, ref: 'ComplianceSchedule' }, // null = ad-hoc
  target: { type: String, default: '' },                // zone / station / machine name (snapshot)
  equipmentId: { type: mongoose.Schema.Types.ObjectId, ref: 'Equipment' },
  performedAt: { type: Date, required: true },
  performedBy: { type: String, default: '' },           // uid — set for in-house work
  performedByName: { type: String, default: '' },
  externalPerformer: { type: String, default: '' },     // e.g. "PestGuard — R. Kumar", "GrindTech"
  vendorId: { type: mongoose.Schema.Types.ObjectId, ref: 'Vendor' },
  result: { type: String, enum: ['ok', 'fail'], default: 'ok' },
  notes: { type: String, default: '' },
  // Type-specific bag (validated by an allowlist in the route, never spread):
  //   maintenance: { kind, partsReplaced, downtimeMinutes, cost }
  //   hygiene:     { cleaningAgent, method }
  //   pest:        { stationsChecked, activityFound, actionTaken, cost }
  details: { type: mongoose.Schema.Types.Mixed, default: {} },
  checklist: { type: [ChecklistItemSchema], default: [] },
  answers: { type: [AnswerSchema], default: [] },
  photos: { type: [PhotoSchema], default: [] },
  // ── verification ────────────────────────────────────────────────────────────
  // Snapshotted from the schedule at creation so later edits to the schedule never change whether a
  // past entry needed sign-off. `verifyRole` is resolved from the PERFORMER's role via the ladder,
  // which is why incidents (no schedule) route the same way.
  requiresVerify: { type: Boolean, default: false },
  // 'missed' = auto-expired by services/complianceExpiry.ts, either a synthetic entry for an
  // occurrence nobody ever logged, or an in-place transition of a 'failed' entry whose rework
  // window lapsed unredone. A status transition, not an edit to what was attested — same treatment
  // as the existing awaiting → passed/failed transition already gets.
  verifyState: {
    type: String,
    enum: ['not_required', 'awaiting', 'passed', 'failed', 'missed'],
    default: 'not_required',
  },
  expiredAt: { type: Date },   // set when verifyState becomes 'missed'
  verifyRole: { type: String, default: '' },
  // Named verifiers snapshotted from the schedule at creation (excluding the performer). When set,
  // ANY of these uids may sign off and the role ladder does NOT apply. Empty = ladder via verifyRole.
  // `verifyNames` is parallel, denormalised for display on the worker's "awaiting" card.
  verifyUids: { type: [String], default: [] },
  verifyNames: { type: [String], default: [] },
  failReason: { type: String, default: '' },
  // A rework entry points back at the log it is redoing. The failed log is never edited or deleted —
  // it stays in the register as the audit trail. `attempt` is 1 for an original, 2+ for rework.
  reworkOfLogId: { type: mongoose.Schema.Types.ObjectId, ref: 'ComplianceLog' },
  attempt: { type: Number, default: 1 },
  verifiedBy: { type: String },
  verifiedByName: { type: String },
  verifiedAt: { type: Date },
  // ── incidents ───────────────────────────────────────────────────────────────
  // A report, not a work request: something a worker noticed outside their scheduled work. No
  // assignee and no due date by design — a manager turns it into a PO or a schedule if it needs
  // doing. Reuses `type` (maintenance = needs repair, hygiene = spill, pest = sighting) and `notes`.
  isIncident: { type: Boolean, default: false },
  incident: {
    urgency: { type: String, enum: ['note', 'attention', 'stop_work', ''], default: '' },
    location: { type: String, default: '' },
  },
  isTest: { type: Boolean, default: false },
  createdBy: { type: String, required: true },
}, { timestamps: true })

ComplianceLogSchema.index({ orgId: 1, type: 1, performedAt: -1 })
ComplianceLogSchema.index({ orgId: 1, verifyState: 1, verifyRole: 1 })
ComplianceLogSchema.index({ orgId: 1, verifyState: 1, verifyUids: 1 })   // named-verifier queue lookups
ComplianceLogSchema.index({ orgId: 1, performedBy: 1, verifyState: 1 })
// A failed log is never mutated, so `verifyState: 'failed'` alone can't tell whether it has already
// been redone. Unique+sparse makes "at most one successor per failed log" a DB-level guarantee, not
// just a pre-check race window.
ComplianceLogSchema.index({ reworkOfLogId: 1 }, { unique: true, sparse: true })

export default mongoose.model('ComplianceLog', ComplianceLogSchema)
