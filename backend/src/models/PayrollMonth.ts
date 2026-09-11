import mongoose from 'mongoose'

// A closed payroll month — the FREEZE.
//
// Why this exists rather than recomputing on demand: every input to the payout is mutable after the
// fact. `absenceDivisor` and `otMultiplier` are tunable from Setup, a worker's wage can be corrected,
// and a punch can be fixed months later. Without a snapshot, changing the divisor in October would
// silently rewrite what was actually paid in August — and nobody would be able to reconstruct why
// the payslip said what it said.
//
// So a closed month stores the computed lines AND the policy they were computed under. Once closed
// it is immutable; reopening is a deliberate, audited, plant-manager action that reverses its
// advance recoveries rather than a status flip.

const LineSchema = new mongoose.Schema({
  userId: { type: String, required: true },
  userName: { type: String, default: '' },
  // Frozen at close — the wage model, rate(s) and shift length actually used, not whatever
  // WorkerWage/User.wageType say today. `wageType` records which formula computed this line;
  // `dailyRate` is only meaningful when wageType === 'daily' (monthlyWage stays 0 for those rows,
  // same as it always has for a worker with no monthly figure).
  wageType: { type: String, enum: ['daily', 'monthly'], default: 'monthly' },
  monthlyWage: { type: Number, default: 0 },
  dailyRate: { type: Number },
  dailyHours: { type: Number, default: 8 },

  // This worker's weekly off day and the working-day count it produced for this month. FROZEN
  // because `dailyRate` above is `monthlyWage / workingDays` and a payslip that records the rate
  // but not its denominator cannot be re-derived or audited — and, more immediately, the payout
  // grid renders a closed month straight from these lines, so without `workingDays` a closed
  // month's `worked / possible` column has no denominator to show.
  weeklyOffDay: { type: Number },
  workingDays: { type: Number },

  // The payout's `paid / planned` Days column, FROZEN because it is what the money was derived from
  // (2026-09-12 redesign). `plannedDays` is NOT `workingDays` above: a monthly line's planned days
  // are the org's `absenceDivisor` at close, a daily line's are their real working days, and both
  // are clipped to the employment window on a part month. A line frozen before 2026-09 has neither,
  // which is why the payout degrades to a bare count rather than inventing a denominator.
  plannedDays: { type: Number },
  paidDays: { type: Number },

  payableDays: { type: Number, default: 0 },
  // Only set for a wageType==='daily' line — the present-day count that actually produced `earned`
  // (earned = dailyRate × presentDays). Unset for a monthly line; `payableDays` explains that one.
  presentDays: { type: Number },
  // Days worked on a NON-working day (their weekly off, or a holiday). Not in payableDays or
  // presentDays and never priced as a day — the minutes are inside approvedOtMinutes/otPay. Kept so
  // a payslip can explain where the overtime came from.
  // Working days approved as PAID leave. A daily worker earns a full day for these exactly as for a
  // worked day (Shobhit, 2026-09-07: "for a daily wage worker there are only 2 concepts — paid
  // leave and unpaid leave"), so a payslip that omitted them could not explain its own `earned`.
  paidLeaveDays: { type: Number, default: 0 },
  offDayWorkedDays: { type: Number, default: 0 },
  offDayOtMinutes: { type: Number, default: 0 },
  unauthorisedDays: { type: Number, default: 0 },
  // The grace allowance in force, and the days actually charged after it. Without both, a payslip
  // showing 3 unauthorised days and a 1-day deduction looks like an arithmetic error.
  absenceGraceDays: { type: Number, default: 0 },
  chargeableAbsenceDays: { type: Number, default: 0 },
  approvedOtMinutes: { type: Number, default: 0 },

  // The payout's Salary column: the full monthly figure, pro-rated only for a part month. `earned`
  // holds the same number and keeps its pre-existing meaning for MIS, which reads
  // `earned − deduction + otPay` off these frozen lines (services/payroll.ts labourCostForMonth).
  salary: { type: Number, default: 0 },
  earned: { type: Number, default: 0 },        // full wage, or pro-rated for a partial month
  // chargeableAbsenceDays × dailyRate. Since 2026-09-12 this is populated for a DAILY line too —
  // their absences used to be silently absent from `earned` instead of shown as a deduction.
  deduction: { type: Number, default: 0 },
  otPay: { type: Number, default: 0 },
  advanceRecovered: { type: Number, default: 0 },
  netPayable: { type: Number, default: 0 },    // earned − deduction + otPay − advanceRecovered

  partialMonth: { type: Boolean, default: false },
  // Why a line reads zero. Without these a worker who could not be priced freezes as a confident
  // ₹0 payslip, indistinguishable from one who genuinely earned nothing.
  missingWage: { type: Boolean, default: false },
  missingOffDay: { type: Boolean, default: false },
}, { _id: false })

const HistorySchema = new mongoose.Schema({
  event: { type: String, enum: ['closed', 'reopened'], required: true },
  by: { type: String },
  byName: { type: String, default: '' },
  at: { type: Date, default: Date.now },
  note: { type: String, default: '' },
}, { _id: false })

const PayrollMonthSchema = new mongoose.Schema({
  orgId: { type: String, required: true, index: true },
  month: { type: String, required: true },     // 'YYYY-MM'
  status: { type: String, enum: ['closed'], default: 'closed' },

  lines: { type: [LineSchema], default: [] },

  // The rules this month was computed under. Reading a payslip without these is guesswork.
  policySnapshot: {
    absenceDivisor: { type: Number, default: 26 },
    otMultiplier: { type: Number, default: 1 },
    otThresholdMinutes: { type: Number, default: 30 },
  },

  totals: {
    salary: { type: Number, default: 0 },
    earned: { type: Number, default: 0 },
    deduction: { type: Number, default: 0 },
    otPay: { type: Number, default: 0 },
    advanceRecovered: { type: Number, default: 0 },
    netPayable: { type: Number, default: 0 },
  },

  closedBy: { type: String },
  closedByName: { type: String, default: '' },
  closedAt: { type: Date },
  history: { type: [HistorySchema], default: [] },

  // What close wrote to the books, so a reopen can reverse exactly those entries. Empty until
  // posting is switched on — see the design doc's double-count hazard.
  postedEntryIds: { type: [mongoose.Schema.Types.ObjectId], default: [] },

  isTest: { type: Boolean, default: false },   // not job-tied — stays out of the test-data purge
  createdBy: { type: String, required: true },
}, { timestamps: true })

// One closed row per org-month. The unique index is what makes close idempotent under a
// double-click: the second attempt collides rather than paying the month twice.
PayrollMonthSchema.index({ orgId: 1, month: 1 }, { unique: true })

export default mongoose.model('PayrollMonth', PayrollMonthSchema)
