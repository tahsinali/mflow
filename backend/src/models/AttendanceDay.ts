import mongoose from 'mongoose'

// One row per worker per local date, DERIVED from AttendancePunch and recomputed on every write
// (services/attendance.ts recomputeDay). Two things live here that punches can't hold:
//   1. the paired-up shape of the day — first in, last out, minutes worked, overtime;
//   2. the human resolution of anything irregular, with an append-only history.
//
// Derived fields are always overwritten by a recompute. Review fields (`resolution`, `history`)
// are never touched by one — a recompute must not erase a supervisor's decision.
//
// Day boundary: a shift is keyed to the date of its PUNCH-IN, not calendar midnight. A mill
// running past midnight would otherwise split one shift across two days and pay neither
// correctly. Local dates come from Organization.settings.timezone (Asia/Kolkata).
//
// Phase 1 records and flags. It never docks pay — `status` and `exceptions` are inputs to the
// Phase 2 payout math, which applies the org's configurable absence/OT policy.

const ExceptionSchema = new mongoose.Schema({
  // missing_out    — a punch-in was never closed
  // out_without_in — a punch-out with no open session
  // geo_outside    — at least one punch landed outside the fence
  // geo_unknown    — at least one punch had no usable location
  // late_in        — first punch-in later than shift start + grace
  code: { type: String, required: true },
  detail: { type: String, default: '' },   // plain-language, shown to the reviewer as-is
}, { _id: false })

const HistorySchema = new mongoose.Schema({
  event: { type: String, enum: ['resolved', 'corrected', 'marked_absent', 'reopened'], required: true },
  by: { type: String },
  byName: { type: String, default: '' },
  at: { type: Date, default: Date.now },
  note: { type: String, default: '' },
}, { _id: false })

const AttendanceDaySchema = new mongoose.Schema({
  orgId: { type: String, required: true, index: true },
  userId: { type: String, required: true, index: true },
  userName: { type: String, default: '' },
  date: { type: String, required: true },        // local 'YYYY-MM-DD'

  // ── derived (recomputed; never hand-edited) ──────────────────────────────
  firstInAt: { type: Date },
  lastOutAt: { type: Date },
  workedMinutes: { type: Number, default: 0 },
  otMinutes: { type: Number, default: 0 },
  status: { type: String, enum: ['present', 'absent', 'half_day', 'irregular'], default: 'present' },
  exceptions: { type: [ExceptionSchema], default: [] },

  // ── review state (survives recomputes) ───────────────────────────────────
  // clean    — nothing to look at
  // open     — has exceptions, nobody has decided yet  → the review queue
  // resolved — a reviewer has acted
  reviewState: { type: String, enum: ['clean', 'open', 'resolved'], default: 'clean', index: true },
  resolution: {
    action: { type: String, enum: ['accepted', 'corrected', 'marked_absent'] },
    note: { type: String, default: '' },
    by: { type: String },
    byName: { type: String, default: '' },
    at: { type: Date },
  },
  history: { type: [HistorySchema], default: [] },

  isTest: { type: Boolean, default: false },     // not job-tied — stays out of the test-data purge
  createdBy: { type: String, required: true },
}, { timestamps: true })

AttendanceDaySchema.index({ orgId: 1, userId: 1, date: 1 }, { unique: true })
AttendanceDaySchema.index({ orgId: 1, reviewState: 1, date: -1 })

export default mongoose.model('AttendanceDay', AttendanceDaySchema)
