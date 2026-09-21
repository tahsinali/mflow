import mongoose from 'mongoose'

// Every movement of a worker's leave balance, append-only. Casual and annual leave for MONTHLY
// employees (a daily wager earns per day present — leave of any kind already pays them nothing, so
// a balance would mean nothing).
//
// A BALANCE IS NEVER STORED. It is the sum of this ledger, always. A stored counter drifts the
// first time a day is re-dispositioned or a month is recomputed, and the drift is invisible: the
// number on screen keeps looking like an answer. Everything else in this app derives the same way
// (AttendanceDay's worked minutes from punches, a rate from the effective wage row) — see
// services/leave.ts balancesFor.
//
// KINDS
//   accrual    — the monthly credit, written once a month has fully elapsed. See services/leave.ts.
//   debit      — a day taken. Written when an AttendanceDay is dispositioned `approved_leave` with a
//                leaveType, deleted if that day is re-dispositioned away.
//   opening    — the balance a worker already had when this feature shipped, typed in by HR. The
//                roster predates the ledger, so without this everyone starts at zero.
//   adjustment — a manual correction by HR, with a note. The escape hatch that means the two rules
//                above never have to grow special cases.
//   lapse      — a year-end forfeit. NOT WRITTEN TODAY: nothing lapses, both types carry forward
//                indefinitely (Shobhit, 2026-08-27). It is in the enum so adding a leave year later
//                is a service change, not a migration.
const KINDS = ['accrual', 'debit', 'opening', 'adjustment', 'lapse']
// Mirrors services/leave.ts LEAVE_TYPES, which is the list. 'sick' added 2026-09-21.
const LEAVE_TYPES = ['casual', 'annual', 'sick']

const LeaveLedgerSchema = new mongoose.Schema({
  orgId: { type: String, required: true, index: true },
  userId: { type: String, required: true, index: true },   // Firebase uid — see User.firebaseUid
  userName: { type: String, default: '' },                  // display snapshot; never matched on
  type: { type: String, enum: LEAVE_TYPES, required: true },
  kind: { type: String, enum: KINDS, required: true },
  // SIGNED: positive credits, negative debits. One field rather than a pair, so a balance is a sum
  // and never a subtraction that can be done in the wrong order.
  days: { type: Number, required: true },
  // The month this movement BELONGS to — an accrual's earning month, a debit's calendar month. Not
  // the month it was written in: an accrual for August written in September is August's.
  month: { type: String, required: true },                  // 'YYYY-MM'
  // Set for a debit (the day taken); unset for everything else.
  date: { type: String },                                   // 'YYYY-MM-DD'
  // The AttendanceDay a debit came from. This is the IDEMPOTENCY KEY: it is what makes "one day
  // taken costs exactly one day of balance" true no matter how many times the day is saved.
  dayId: { type: mongoose.Schema.Types.ObjectId },
  note: { type: String, default: '' },
  isTest: { type: Boolean, default: false },   // not job-tied — stays out of the test-data purge
  createdBy: { type: String, required: true },
}, { timestamps: true })

// One accrual per worker per type per month, EVER. This index is not an optimisation — it is what
// makes accrual safe to drive from a page load (services/leave.ts accrueThrough runs on read, for
// the same reason day materialization does: a Cloud Run instance recycling across a setInterval
// tick would skip a month's credit permanently, with nothing to notice it). A duplicate key here is
// the expected outcome of a second reader and is swallowed, exactly as materializeRange swallows it.
LeaveLedgerSchema.index(
  { orgId: 1, userId: 1, type: 1, month: 1 },
  { unique: true, partialFilterExpression: { kind: 'accrual' } },
)

// One debit per attendance day. Without it a double-submit on the disposition form costs the worker
// two days of balance for one day off.
LeaveLedgerSchema.index(
  { orgId: 1, userId: 1, dayId: 1 },
  { unique: true, partialFilterExpression: { kind: 'debit' } },
)

// The balance query: everything for one worker, and the whole-org roster view.
LeaveLedgerSchema.index({ orgId: 1, userId: 1, type: 1 })

export { KINDS as LEAVE_KINDS, LEAVE_TYPES }

export default mongoose.model('LeaveLedger', LeaveLedgerSchema)
