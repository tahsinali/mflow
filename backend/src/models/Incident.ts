import mongoose from 'mongoose'

// An Incident is a TICKET for unplanned facility work — a problem someone noticed (a broken
// machine, a spill, a pest sighting) OR a reactive repair already done. Unlike a ComplianceLog
// (an immutable point-in-time attestation of scheduled upkeep), an incident EVOLVES through a
// lifecycle and carries an append-only `timeline`, the same way an Expense does. It reuses the
// three compliance `type`s so a manager triages maintenance / hygiene / pest reports in one place.
//
// Lifecycle (see routes/incidents.ts for the transitions and their authority):
//   reported ─(triage)─► assigned ─(do)─► awaiting_review ─(review)─► approved   [terminal]
//      │                    ▲                                     ├─► rework ─(redo)─┘
//      │(triage dismiss)    └──────────── (rework) ──────────────┘
//      ▼                                                          └─► rejected  [terminal]
//   dismissed [terminal]
//   reactive repair: created directly at `approved` (work already done, logged by a supervisor —
//   no triage, no work-review); its only outstanding step is the MONEY review, which lives on the
//   spawned Expense, never here.

const PhotoSchema = new mongoose.Schema({
  url: { type: String, required: true },              // Firebase Storage download URL (client-uploaded)
  uploadedAt: { type: Date, default: Date.now },
  by: { type: String },                                // uid of uploader
}, { _id: false })

// A reference-only line: what a task needs / used. NOT a stock movement — Consumables inventory is
// never touched. `cost` (optional) is ₹ and, when present across lines, pre-fills the spawned Expense.
const MaterialSchema = new mongoose.Schema({
  item: { type: String, required: true },
  qty: { type: Number },
  unit: { type: String, default: '' },
  cost: { type: Number },                              // ₹ — plant_manager-only, stripped at the route
}, { _id: false })

// One attempt by the assigned doer. Appended (never overwritten) so a reworked incident keeps every
// attempt's detail as an audit trail; the LAST element is the current attempt. `cost` on the accepted
// attempt is what spawns the Expense at approval time.
const ActionSchema = new mongoose.Schema({
  by: { type: String, default: '' },                   // uid
  byName: { type: String, default: '' },
  at: { type: Date, default: Date.now },
  notes: { type: String, default: '' },
  materials: { type: [MaterialSchema], default: [] },  // what was used
  photos: { type: [PhotoSchema], default: [] },
  cost: { type: Number, default: 0 },                  // ₹ — plant_manager-only
  vendorId: { type: mongoose.Schema.Types.ObjectId, ref: 'Vendor' },
  externalPerformer: { type: String, default: '' },
  paymentTiming: { type: String, enum: ['paid', 'due'], default: 'paid' }, // seeds the spawned Expense
}, { _id: false })

// Append-only audit event — same shape/intent as Expense.history. `note` carries dismiss / rework /
// reject reasons so a terminal outcome always explains itself.
const TimelineSchema = new mongoose.Schema({
  event: {
    type: String,
    enum: [
      'reported', 'triaged_assigned', 'triaged_dismissed',
      'action_recorded', 'approved', 'sent_for_rework', 'rejected', 'expense_created',
      'reassigned', 'nudged',
    ],
    required: true,
  },
  by: { type: String },
  byName: { type: String, default: '' },
  at: { type: Date, default: Date.now },
  note: { type: String, default: '' },
}, { _id: false })

const IncidentSchema = new mongoose.Schema({
  orgId: { type: String, required: true, index: true },
  type: { type: String, enum: ['maintenance', 'hygiene', 'pest'], required: true },
  status: {
    type: String,
    enum: ['reported', 'assigned', 'awaiting_review', 'approved', 'rework', 'rejected', 'dismissed'],
    default: 'reported',
    index: true,
  },
  // ── report ────────────────────────────────────────────────────────────────────
  reportedBy: { type: String, required: true },        // uid — who filed it
  reportedByName: { type: String, default: '' },
  reportedAt: { type: Date, required: true },
  location: { type: String, default: '' },
  urgency: { type: String, enum: ['note', 'attention', 'stop_work'], default: 'attention' },
  notes: { type: String, default: '' },                // "what did you see"
  photos: { type: [PhotoSchema], default: [] },        // report photos
  // ── triage ────────────────────────────────────────────────────────────────────
  triagedBy: { type: String, default: '' },
  triagedByName: { type: String, default: '' },
  triagedAt: { type: Date },
  dismissReason: { type: String, default: '' },        // set when status = dismissed
  // Assignment — a doer person OR role. Same multi-assign shape as ComplianceSchedule.
  assignedUids: { type: [String], default: [] },
  assignedNames: { type: [String], default: [] },
  assignedRoles: { type: [String], default: [] },
  materials: { type: [MaterialSchema], default: [] },  // parts plan attached at triage (reference)
  // ── action(s) ─────────────────────────────────────────────────────────────────
  actions: { type: [ActionSchema], default: [] },      // one per attempt; last = current
  attempt: { type: Number, default: 0 },               // number of recorded attempts
  // ── work review ───────────────────────────────────────────────────────────────
  // Who must sign off on the recorded action, resolved from the DOER's role via the compliance
  // ladder (or named reviewers). Empty when nobody is above the doer — then the action needs no
  // review. Reactive repairs never populate this (they are born approved).
  reviewRole: { type: String, default: '' },
  reviewUids: { type: [String], default: [] },
  reviewNames: { type: [String], default: [] },
  reviewedBy: { type: String, default: '' },
  reviewedByName: { type: String, default: '' },
  reviewedAt: { type: Date },
  reviewReason: { type: String, default: '' },         // last rework / reject reason
  // ── money ─────────────────────────────────────────────────────────────────────
  // The Expense spawned from the accepted action's cost. The incident holds the FK so it can show
  // money status inline; the Expense runs its own verify/reject loop. Set once, at approval.
  expenseId: { type: mongoose.Schema.Types.ObjectId, ref: 'Expense' },
  // ── audit ─────────────────────────────────────────────────────────────────────
  timeline: { type: [TimelineSchema], default: [] },
  // Provenance for the one-off migration of legacy ComplianceLog `isIncident` reports. Sparse + unique
  // so re-running the migration is idempotent. Null on all app-created incidents.
  legacyLogId: { type: mongoose.Schema.Types.ObjectId },
  isTest: { type: Boolean, default: false },
  createdBy: { type: String, required: true },
}, { timestamps: true })

// Manager triage queue + register.
IncidentSchema.index({ orgId: 1, status: 1, reportedAt: -1 })
// Work-review queue: entries awaiting a role I hold / a uid naming me.
IncidentSchema.index({ orgId: 1, status: 1, reviewRole: 1 })
IncidentSchema.index({ orgId: 1, status: 1, reviewUids: 1 })
// A doer's "assigned to me" + "reported by me" lookups.
IncidentSchema.index({ orgId: 1, assignedUids: 1, status: 1 })
IncidentSchema.index({ orgId: 1, assignedRoles: 1, status: 1 })
IncidentSchema.index({ orgId: 1, reportedBy: 1, reportedAt: -1 })
IncidentSchema.index({ legacyLogId: 1 }, { unique: true, sparse: true })

export default mongoose.model('Incident', IncidentSchema)
