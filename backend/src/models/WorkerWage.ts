import mongoose from 'mongoose'

// The per-worker wage register — one row per worker per effective month. This is the BASE that
// payroll works from: attendance never computes pay from scratch, it produces deltas against
// `monthlyWage` (deductions for unauthorised absence, additions for approved overtime).
//
// Keyed on `userId` (a Firebase uid), NOT on a name. It was originally keyed on free-text
// `workerName` with no link to a user, which made it impossible to join a wage to the person whose
// punches earn it — see migrate-worker-wages-to-users.ts. `userName` is a snapshot for display and
// for surviving a rename, exactly as every other model here does it; it is never matched on.
//
// `effectiveMonth` means "this rate applies FROM this month onward", not "this rate applies only
// to this month". Resolution is therefore "the latest row at or before the month being asked
// about" (services/wages.ts wageForMonth) — a raise in June carries into July and every month
// after until a newer row supersedes it. Rows are never edited to change history: a rate change is
// a new row for the month it takes effect.

const WorkerWageSchema = new mongoose.Schema({
  orgId: { type: String, required: true, index: true },
  userId: { type: String, required: true, index: true },   // Firebase uid — see User.firebaseUid
  userName: { type: String, default: '' },                  // display snapshot; never matched on
  // Exactly one of monthlyWage / dailyRate is populated per row, chosen by the worker's
  // User.wageType (unset ⇒ monthly). Neither is `required` at the schema level — which one applies
  // depends on the worker, so that check lives at the route (routes/workerWages.ts), not here; a
  // schema-level `required: true` would also break every pre-existing monthly row that predates
  // this field once Mongoose re-validates it on an unrelated update.
  monthlyWage: { type: Number, min: 0 },
  dailyRate: { type: Number, min: 0 },
  // The worker's standard shift length. This is the denominator that turns a daily rate into an
  // hourly one for overtime (monthlyWage / absenceDivisor / dailyHours), and it is also the
  // baseline `workedMinutes` must clear before anything counts as overtime (services/attendance.ts
  // otBaselineMinutes) — so it is per-worker, not read off the org shift window: shift lengths vary
  // between people, and an org-wide constant would misprice (and mis-trigger OT for) anyone off the
  // standard shift.
  dailyHours: { type: Number, default: 8, min: 1, max: 24 },
  // When this worker's fixed shift starts, in minutes since local midnight (9:00 AM = 540). No
  // default and NOT required: unset means "no fixed shift assigned yet", and falls back to the
  // org-wide `settings.attendance.shiftStartMinutes` for late-arrival detection (services/attendance.ts)
  // — never a schema default, which would silently start marking someone late the day this field
  // shipped, for a decision nobody made about them. `dailyHours` covers shift LENGTH; this is the
  // other half — WHEN it starts. No separate end time: end is always `shiftStart + dailyHours`
  // (correctly wrapping past midnight for a night shift, e.g. 22:00 + 8h = 06:00).
  shiftStart: { type: Number, min: 0, max: 1439 },
  // This worker's weekly off day, 0-6 (Sun=0). THE ONLY SOURCE of an off day — there is deliberately
  // no org-level fallback (Shobhit, 2026-08-20: monthly employees are all Sunday, daily workers vary
  // per person, so an org-wide value is wrong for one group either way).
  //
  // No default, and `undefined` must NEVER be resolved to a number downstream. It is the denominator
  // of every rate this app computes — a worker's day rate is `monthlyWage / workingDays`, and
  // workingDays is the month minus THIS day minus holidays — so guessing it wrong misprices their
  // pay silently. Unset is a BLOCKER, surfaced by openItems and flagged on the payroll line
  // (`missingOffDay`), never a fallback. See services/attendanceCalendar.ts workingDaysForWorker.
  weeklyOffDay: { type: Number, min: 0, max: 6 },
  // Unauthorised-leave days absorbed before pay is docked, per worker per effective month.
  //
  // MONTHLY WORKERS ONLY. A daily worker's absence is already unpaid (they earn per day present), so
  // a grace there would mean paying for a day not worked. Defaults to 0, NOT to some absorbed
  // allowance: 0 reproduces the previous deduct-from-day-one behaviour exactly, so the deploy that
  // adds this field grants nobody a pay rise. The allowance exists only once someone sets it.
  absenceGraceDays: { type: Number, default: 0, min: 0, max: 31 },
  // Per-worker leave accrual, overriding Organization.settings.leave for this person from this
  // effective month onward. MONTHLY WORKERS ONLY, for the same reason absenceGraceDays is: a daily
  // worker's leave already pays nothing, so crediting them a balance would price nothing.
  //
  // Undefined means "use the org default" — NOT zero. The distinction matters: 0 here is an explicit
  // decision that this person accrues nothing, and it must survive somebody later setting an
  // org-wide rate. Resolution is the same "latest row at or before M" rule as every other field on
  // this model, so a policy change is a new row, never an edit to history.
  casualPerMonth: { type: Number, min: 0, max: 31 },
  annualPerMonth: { type: Number, min: 0, max: 31 },
  sickPerMonth: { type: Number, min: 0, max: 31 },
  effectiveMonth: { type: String, required: true },         // 'YYYY-MM' — applies from here onward
  active: { type: Boolean, default: true, index: true },
  isTest: { type: Boolean, default: false },
  createdBy: { type: String, required: true },
  // Who last CHANGED this row. `createdBy` is $setOnInsert only, so before this field an edit to an
  // existing row recorded nobody — untenable once one Save on the Employees grid can move the whole
  // roster's pay. Not required: rows predating the field have no answer, and inventing one is worse.
  updatedBy: { type: String },
}, { timestamps: true })

// One rate per worker per effective month. Without this a double-submit silently creates two rows
// for the same month and `wageForMonth`'s tie-break decides someone's pay.
WorkerWageSchema.index({ orgId: 1, userId: 1, effectiveMonth: 1 }, { unique: true })
WorkerWageSchema.index({ orgId: 1, effectiveMonth: 1, active: 1 })

export default mongoose.model('WorkerWage', WorkerWageSchema)
