import mongoose from 'mongoose'

// One immutable attendance event — a worker marking in or out. Append-only: a punch is NEVER
// updated or deleted after it is written. Corrections are new rows (source 'supervisor') and the
// derived AttendanceDay is recomputed from the whole set, so raw history survives a later change
// to the payroll rules and a paid month can always be re-derived rather than lost.
//
// Two fields are deliberately server-owned and must never be taken from the request body:
//   `at`       — a phone's clock can be wrong or deliberately changed.
//   `verdict`  — a client-computed "I am inside the fence" is trivially forged.
// The client sends only raw coordinates + the browser's own accuracy estimate.
//
// Location NEVER blocks a punch (design decision 1). It only classifies:
//   inside   — within the org fence. Clean; nobody reviews it.
//   outside  — recorded with `distanceM`; queued for supervisor review.
//   unknown  — no fix, permission denied, fence unconfigured, or accuracy worse than the
//              configured floor. Also queued. A low-confidence fix must read as `unknown`,
//              never as `outside` — "we don't know" is not "this worker wasn't here".
//
// isTest defaults false and attendance is NOT job-tied, so it stays outside the test-data purge
// (services/testData.ts walks test jobs + their operational children). Wiping a worker's punch
// history because someone purged a pilot job would corrupt a payroll month unrecoverably.

const AttendancePunchSchema = new mongoose.Schema({
  orgId: { type: String, required: true, index: true },   // res.locals.orgId — never the body
  userId: { type: String, required: true, index: true },  // firebase uid of the worker the punch is FOR
  userName: { type: String, default: '' },                // snapshotted display name
  type: { type: String, enum: ['in', 'out'], required: true },
  at: { type: Date, required: true },                     // server-stamped
  lat: { type: Number },                                  // null when denied/unavailable
  lng: { type: Number },
  accuracyM: { type: Number },                            // browser's own confidence radius
  distanceM: { type: Number },                            // server-computed, to the fence centre
  verdict: { type: String, enum: ['inside', 'outside', 'unknown'], required: true },
  // 'self'       — the worker punched themselves in the app (the normal case)
  // 'supervisor' — marked on someone's behalf (phone dead, no account yet, forgotten punch)
  // 'system'     — reserved: healing a missing punch from task activity (Phase 2)
  source: { type: String, enum: ['self', 'supervisor', 'system'], default: 'self' },
  onBehalfOf: { type: String },                           // uid of the supervisor, when source='supervisor'
  onBehalfOfName: { type: String, default: '' },
  note: { type: String, default: '' },                    // supervisor's reason for a manual entry
  // A REFUSED attempt (settings.attendance.enforceRadius / requireLocation). Kept deliberately —
  // it is the only record of who tried to punch from where, which is the whole point of turning
  // enforcement on. Excluded from every read path (pairing, day derivation, current in/out state)
  // so a refused attempt can never become worked time.
  rejected: { type: Boolean, default: false, index: true },
  rejectReason: { type: String, default: '' },
  isTest: { type: Boolean, default: false },
  createdBy: { type: String, required: true },            // res.locals.uid
}, { timestamps: true })

// Day derivation and the "am I in or out right now?" check both read a single worker's punches
// in time order; the review queue reads a whole org's window.
AttendancePunchSchema.index({ orgId: 1, userId: 1, at: 1 })
AttendancePunchSchema.index({ orgId: 1, at: -1 })

export default mongoose.model('AttendancePunch', AttendancePunchSchema)
