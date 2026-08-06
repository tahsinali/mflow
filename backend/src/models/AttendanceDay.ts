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
  event: {
    type: String,
    enum: ['resolved', 'corrected', 'marked_absent', 'reopened', 'dispositioned', 'disposition_changed',
           'ot_approved', 'ot_rejected'],
    required: true,
  },
  by: { type: String },
  byName: { type: String, default: '' },
  at: { type: Date, default: Date.now },
  note: { type: String, default: '' },
}, { _id: false })

// The PAY classification of a day. Distinct from `status` on purpose:
//   status      — what the punches say. Derived, and overwritten by every recompute.
//   disposition — what the day is worth. Human-owned, and the only thing payroll reads.
// Most payable-day questions have no punches behind them at all (the worker simply didn't come),
// so payroll cannot read a derived field. See services/attendanceCalendar.ts.
//
// There is deliberately NO half-day (dropped 2026-08-06). A day is worked or it isn't; someone who
// needs part of a day off takes approved leave. Every extra option here is another choice the
// supervisor has to make each morning, and the daily queue only stays a habit while it stays fast.
// Note `status: 'half_day'` still exists on the DERIVED enum above — that is Phase 1's field and is
// unused; it is not a pay classification.
const DISPOSITIONS = ['present', 'weekly_off', 'holiday', 'approved_leave', 'unauthorised_leave']

// Why a worker was absent without clearance. Recorded so patterns are visible (who is absent often,
// and why) and so a future paid-sick-leave policy has history to build on. It is deliberately NOT
// an input to the math: every reason deducts identically. "Unauthorised" means "not cleared in
// advance", not "no good cause".
const UNAUTHORISED_REASONS = ['unwell', 'family_emergency', 'personal_leave', 'no_intimation']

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

  // ── pay disposition (survives recomputes; the only field payroll reads) ───
  // Unset means "nobody has decided what this day is worth" — that is exactly the daily supervisor
  // queue, and it blocks month close.
  disposition: { type: String, enum: DISPOSITIONS, default: null, index: true },
  unauthorisedReason: { type: String, enum: UNAUTHORISED_REASONS, default: null },
  // 'auto'  — set by materialization from the calendar or the punches. Re-derived on every run, so
  //           adding a holiday after the fact corrects days nobody has touched.
  // 'human' — a person decided. NEVER overwritten by materialization or by a recompute.
  dispositionSource: { type: String, enum: ['auto', 'human'], default: 'auto' },
  dispositionNote: { type: String, default: '' },
  dispositionBy: { type: String },
  dispositionByName: { type: String, default: '' },
  dispositionAt: { type: Date },

  // ── overtime decision ────────────────────────────────────────────────────
  // `otMinutes` above is derived — what the punches say was worked beyond the shift. It is NOT what
  // gets paid: only approved overtime reaches a payout. A day with otMinutes > 0 and no decision
  // here is PENDING, and pending overtime blocks month close, so it can never be silently forfeited
  // (the worker loses money) or silently paid (the mill does).
  //
  // `minutes` is stored separately from `otMinutes` because approval is partial-able: a supervisor
  // can approve 60 of 90 recorded minutes. It is never allowed to exceed otMinutes.
  otDecision: {
    action: { type: String, enum: ['approved', 'rejected'] },
    minutes: { type: Number, default: 0, min: 0 },
    note: { type: String, default: '' },
    by: { type: String },
    byName: { type: String, default: '' },
    at: { type: Date },
  },

  isTest: { type: Boolean, default: false },     // not job-tied — stays out of the test-data purge
  createdBy: { type: String, required: true },
}, { timestamps: true })

AttendanceDaySchema.index({ orgId: 1, userId: 1, date: 1 }, { unique: true })
AttendanceDaySchema.index({ orgId: 1, reviewState: 1, date: -1 })
// The daily queue: unresolved days across the org, oldest first.
AttendanceDaySchema.index({ orgId: 1, disposition: 1, date: 1 })

export { DISPOSITIONS, UNAUTHORISED_REASONS }

export default mongoose.model('AttendanceDay', AttendanceDaySchema)
