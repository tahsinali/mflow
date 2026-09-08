import mongoose from 'mongoose'
import AttendanceDay from '../models/AttendanceDay'
import WorkerAdvance from '../models/WorkerAdvance'
import PayrollMonth from '../models/PayrollMonth'
import { attendanceSettings } from './attendance'
import {
  enrolledWorkers, employedInRange, employedOn, EnrolledWorker, monthBounds,
  calendarSettings, workingDaysForWorker,
} from './attendanceCalendar'
import { isNonWorkingDay } from './calendarDay'
import { OT_UNSETTLED_OR, approvedOtMinutes } from './otApproval'
import { wageForMonth, employmentBoundedWagePool, WageType } from './wages'
import { leavePolicy, negativeBalances } from './leave'
import User from '../models/User'
import { bucketForRoles } from './pnlLines'
import { monthElapsed } from './misMonth'

// `monthBounds` now lives in attendanceCalendar.ts (the single definition — see its docstring) and
// is re-exported here so every existing `import { monthBounds } from './services/payroll'` /
// `'../services/payroll'` caller (routes/payroll.ts, services/payrollNudge.ts, test-payroll.ts) keeps
// working unchanged.
export { monthBounds }

// Payroll computation. Turns a month of dispositioned attendance days into what each worker is owed.
//
// The governing rule: attendance never computes pay from scratch. Pay is a known per-worker number
// (WorkerWage.monthlyWage) and this produces DELTAS against it — a deduction for every unauthorised
// absence, an addition for every approved overtime hour.
//
// Every policy number is org config, never a constant here: absenceDivisor, otMultiplier and each
// worker's dailyHours. A closed month freezes the ones it used, so tuning a rate in October cannot
// silently rewrite what was paid in August.

// Money is rounded to paise per component, and the net to the rupee — Indian payrolls pay whole
// rupees. Components are rounded BEFORE the net is summed so a payslip's lines always add up to its
// total; deriving the net from unrounded values would leave slips that look like arithmetic errors.
const paise = (n: number) => Math.round(n * 100) / 100
const rupee = (n: number) => Math.round(n)

export interface PayrollLine {
  userId: string
  userName: string
  // Which model this line was priced under, and the rate the OTHER field type never carries — see
  // services/wages.ts ResolvedWage. `monthlyWage` stays a required number (0 for a daily worker,
  // same shape as before this field existed) so every existing monthlyWage consumer keeps working
  // unchanged; `dailyRate` is the stored per-day rate, only meaningful when wageType === 'daily'.
  wageType: WageType
  monthlyWage: number
  // The DERIVED value of one day in this month (`monthlyWage / workingDays`), frozen because it is
  // what actually priced this payslip. Under the old model this was a stored field read straight off
  // the wage row; it is now computed per month, which is strictly more useful — it records what a day
  // was worth in THIS month, and a month with more off days makes a day worth more.
  dailyRate?: number
  dailyHours: number
  /** This worker's weekly off day (0=Sun) — unset only when `missingOffDay`. */
  weeklyOffDay?: number
  /** Working days this month FOR THIS WORKER: the month minus their off day minus holidays. The
   *  denominator behind `dailyRate`, the absence deduction and the overtime rate. */
  workingDays?: number
  /** Unauthorised days absorbed before docking (monthly only). */
  absenceGraceDays: number
  /** Unauthorised days actually charged: `max(0, unauthorisedDays − absenceGraceDays)`. */
  chargeableAbsenceDays: number
  /** Days CREDITED this month, counted only over the worker's own working days. A date that is
   *  their weekly off or a holiday is never in here even when they turned up and it was
   *  dispositioned `present` — that day is not a working day, and it pays as overtime instead
   *  (see offDayWorkedDays). The numerator of the payout grid's `worked / workingDays`. */
  payableDays: number
  // Only meaningful for a daily worker: the count of `present` days that actually produced `earned`
  // (earned = dailyRate × presentDays). Unset for a monthly worker — `payableDays` is what explains
  // their `earned` there, and presentDays has no distinct meaning for that model.
  // Working days ONLY, on the same rule as payableDays above.
  presentDays?: number
  /** Working days approved as PAID leave. Only meaningful for a daily worker, where such a day
   *  earns a full day's wage exactly as a worked day does — a monthly salary already covers it, so
   *  this stays 0 there. Reported apart from `presentDays` so a payslip can say why somebody was
   *  paid for a day they were not at the mill. */
  paidLeaveDays: number
  /** Days they were present on a NON-working day — their weekly off, or (monthly only) a holiday.
   *  Never counted in payableDays/presentDays and never priced as a day; the minutes are overtime
   *  and are already inside `approvedOtMinutes`/`otPay`. Carried so the payslip can say WHY the
   *  overtime exists. */
  offDayWorkedDays: number
  /** The approved slice of `approvedOtMinutes` that came from those non-working days. */
  offDayOtMinutes: number
  unauthorisedDays: number
  approvedOtMinutes: number
  earned: number
  deduction: number
  otPay: number
  netPayable: number
  partialMonth: boolean
  missingWage: boolean
  /** No `weeklyOffDay` on the wage row, so this worker CANNOT be priced — every money field on this
   *  line is 0 and means "unknown", not "nothing owed". There is no org-level off day to fall back
   *  on by design; openItems blocks the close until it is set. */
  missingOffDay: boolean
}

export interface PolicySnapshot {
  absenceDivisor: number
  otMultiplier: number
  otThresholdMinutes: number
}

export interface PayrollComputation {
  month: string
  lines: PayrollLine[]
  policy: PolicySnapshot
  totals: { earned: number; deduction: number; otPay: number; netPayable: number }
}

/** What is still unfinished in a month. Every one of these blocks close — see closeMonth. */
export interface OpenItems {
  unresolvedDays: number
  pendingOt: number
  openIrregularities: number
  /** Work-from-home claims nobody has decided yet. BLOCKS close, for exactly the reason pending
   *  overtime does: left unsettled the day is either silently forfeited (the worker loses a day's
   *  pay) or silently paid (the mill does). See AttendanceDay.wfhRequest. */
  pendingWfh: number
  workersWithoutWage: string[]
  /** Employed workers with no `weeklyOffDay`. They cannot be priced at all (see PayrollLine
   *  .missingOffDay), so this blocks close exactly like a missing wage does. Named, not counted —
   *  the fix is per person, on the Employees grid. */
  workersWithoutOffDay: string[]
  /** Employed workers whose casual or annual balance has gone below zero.
   *
   *  A WARNING, never a blocker — leave is granted on the approver's judgement and the balance is
   *  allowed to go negative by design (services/leave.ts debitLeaveDay). A month must not become
   *  unclosable because somebody was given leave they hadn't accrued yet; it must only be visible
   *  that they were. Named, not counted: the fix is per person, on the Leave tab. */
  negativeLeaveBalances: string[]
  /** True when leave accrual has no start month configured, so nothing is being credited at all.
   *  Also a warning: an org that hasn't set a leave policy is not in a broken state, but an org
   *  that set the RATES and forgot the floor would otherwise silently accrue nothing forever. */
  leaveAccrualUnconfigured: boolean
}

/**
 * A Mongo filter matching only day-rows that fall inside their own worker's employment window,
 * clamped to [first, last].
 *
 * Materialization already respects the window, but rows OUTLIVE it: a worker who departs mid-month
 * has their `leftOn` set after their days were materialized, and those orphaned post-departure rows
 * would otherwise keep blocking close and counting toward pay for a month they were not employed in.
 * The payout path (computeMonth) filters them the same way, off the same `employedOn` helper, so a
 * blocker and a payslip can never disagree about who was employed on a date.
 *
 * An empty roster yields a filter that matches nothing — never one that matches everything.
 */
function employedRowsFilter(workers: EnrolledWorker[], first: string, last: string): Record<string, any> {
  const clauses = workers
    .filter(w => employedInRange(w, first, last))
    .map(w => ({
      userId: w.userId,
      date: {
        $gte: w.joinedOn > first ? w.joinedOn : first,
        $lte: w.leftOn && w.leftOn < last ? w.leftOn : last,
      },
    }))
  return clauses.length ? { $or: clauses } : { userId: { $in: [] } }
}

export async function openItems(orgId: string, month: string): Promise<OpenItems> {
  const { first, last } = monthBounds(month)
  const workers = await enrolledWorkers(orgId)
  // Deliberately not a plain date range: see employedRowsFilter. A row for somebody who is not on
  // the roster at all no longer blocks either — the payout does not include them, so a blocker
  // nobody could ever clear (they have no grid row to act on) is a deadlock, not a safeguard.
  const range = { orgId, ...employedRowsFilter(workers, first, last) }

  const [unresolvedDays, pendingOt, openIrregularities, wages, policy, pendingWfh] = await Promise.all([
    AttendanceDay.countDocuments({ ...range, disposition: null }),
    // Overtime nobody has settled — `pending` or `sent_back`. Left alone it is either silently
    // forfeited (the worker loses money) or silently paid (the mill does), so it blocks. `approved`
    // and `rejected` are settled, INCLUDING a pre-workflow row that carries only an `action`.
    // $and because `range` already spends the top-level `$or` on the employment windows.
    AttendanceDay.countDocuments({
      orgId, otMinutes: { $gt: 0 },
      $and: [employedRowsFilter(workers, first, last), { $or: OT_UNSETTLED_OR }],
    }),
    AttendanceDay.countDocuments({ ...range, reviewState: 'open' }),
    wageForMonth(orgId, month),
    leavePolicy(orgId),
    AttendanceDay.countDocuments({ ...range, 'wfhRequest.state': 'pending' }),
  ])

  const employed = workers.filter(w => employedInRange(w, first, last))
  const negativeLeave = await negativeBalances(orgId, employed.map(w => w.userId))
  const nameOf = new Map(employed.map(w => [w.userId, w.userName || w.userId]))

  return {
    unresolvedDays,
    pendingOt,
    openIrregularities,
    pendingWfh,
    // A worker materialized into the month with no effective wage would silently compute to ₹0.
    // BOTH types are checked on `monthlyWage` now — a daily worker's pay is monthlyWage/workingDays
    // × daysPresent, so a legacy row carrying only the retired `dailyRate` genuinely has no usable
    // rate and correctly blocks until someone enters a salary for them.
    workersWithoutWage: employed
      .filter(w => !wages.get(w.userId)?.monthlyWage)
      .map(w => w.userName || w.userId),
    workersWithoutOffDay: employed
      .filter(w => wages.get(w.userId)?.weeklyOffDay == null)
      .map(w => w.userName || w.userId),
    negativeLeaveBalances: negativeLeave.map(uid => nameOf.get(uid) ?? uid),
    // Only worth saying when somebody actually meant to run leave: rates at zero and no floor is
    // simply an org that hasn't adopted the feature, not a misconfiguration to nag about.
    leaveAccrualUnconfigured:
      !policy.accrualFrom && (policy.casualPerMonth > 0 || policy.annualPerMonth > 0),
  }
}

// The new leave warnings are deliberately NOT here: a negative balance is allowed by design, and an
// unconfigured accrual start month is a setup gap, not a hole in this month's payout. Neither may
// make a month unclosable.
export const hasBlockers = (o: OpenItems): boolean =>
  o.unresolvedDays > 0 || o.pendingOt > 0 || o.openIrregularities > 0 || o.pendingWfh > 0 ||
  o.workersWithoutWage.length > 0 || o.workersWithoutOffDay.length > 0

/**
 * Compute the month for every enrolled worker. Pure read — writes nothing, so it can back both the
 * live payout preview and the frozen close.
 */
export async function computeMonth(orgId: string, month: string): Promise<PayrollComputation> {
  const { first, last } = monthBounds(month)
  const [s, cal, workers, wages, days] = await Promise.all([
    attendanceSettings(orgId),
    calendarSettings(orgId),
    enrolledWorkers(orgId),
    wageForMonth(orgId, month),
    AttendanceDay.find({ orgId, date: { $gte: first, $lte: last } })
      .select('userId date disposition otMinutes otDecision otSource').lean() as any,
  ])

  const policy: PolicySnapshot = {
    absenceDivisor: s.absenceDivisor,
    otMultiplier: s.otMultiplier,
    otThresholdMinutes: s.otThresholdMinutes,
  }

  const byUser = new Map<string, any[]>()
  for (const d of days) byUser.set(d.userId, [...(byUser.get(d.userId) ?? []), d])

  const lines: PayrollLine[] = []
  for (const w of workers) {
    // Someone who joined after this month, or left before it, is simply not on this payroll.
    if (!employedInRange(w, first, last)) continue
    const wage = wages.get(w.userId)
    // No WorkerWage row at all falls back to the monthly path with a zero rate — exactly the
    // existing behaviour, since `type` only ever comes off a resolved row.
    const type: WageType = wage?.type ?? 'monthly'
    const monthlyWage = wage?.monthlyWage ?? 0
    const dailyHours = wage?.dailyHours ?? 8
    const absenceGraceDays = wage?.absenceGraceDays ?? 0
    const weeklyOffDay = wage?.weeklyOffDay
    // THE denominator. Null when this worker has no off day set, and it is never substituted for —
    // see attendanceCalendar.ts workingDaysForWorker. A worker with no off day is not priced at 0,
    // they are priced at "unknown" and flagged; openItems blocks the close until it is filled in.
    // Daily workers do not observe holidays (Shobhit, 2026-09-07): a holiday is an ordinary working
    // day for them, so it stays IN the denominator, and both this and `offDayRow` below must agree
    // about that or the numerator and denominator of the Days column drift apart.
    const observesHolidays = type !== 'daily'
    const workingDays = workingDaysForWorker(cal, month, weeklyOffDay, observesHolidays)
    // Re-filtered by the employment window PER DATE, not just per month. Materialization respects
    // the window, but a row outlives it: set someone's `leftOn` mid-month and their already-created
    // post-departure days would still count as payable (or as absences) for a stretch they were not
    // employed. openItems applies the same filter, so pay and blockers agree.
    const rows = (byUser.get(w.userId) ?? []).filter((r: any) => employedOn(w, r.date))

    // Is this DATE one of the worker's working days? Asked of the calendar, never of the
    // disposition — and that distinction is the whole bug HR reported in August 2026.
    //
    // A punch beats the calendar during materialization (attendanceCalendar.ts autoDisposition), so
    // a worker who turns up on their weekly off has that day dispositioned `present`, not
    // `weekly_off`. Counting dispositions therefore counted it as an ordinary working day: a worker
    // showed 27 days in a 26-working-day August, which read as a broken day count and was in fact a
    // day being counted in the wrong bucket. The date is what decides, and the same
    // `isNonWorkingDay` that `workingDaysForWorker` filters the denominator with decides it, so the
    // numerator and denominator of `payableDays / workingDays` can never disagree.
    const offDayRow = (r: any) => isNonWorkingDay(r.date, weeklyOffDay, cal.holidays, observesHolidays)

    // A day off is not a payable day — the denominator already excludes it (workingDaysForWorker).
    // (Monthly-only concept: a daily worker's `earned` is driven by `presentDays` below instead.)
    const payableDays = rows.filter(r =>
      r.disposition && r.disposition !== 'weekly_off' && r.disposition !== 'holiday' && !offDayRow(r)).length

    // Turning up on a rest day. Not a payable DAY at any point — it pays entirely as overtime, at
    // 1× pro-rated by hours worked (Shobhit, 2026-09-07), which services/attendance.ts books by
    // submitting the whole shift as OT minutes.
    const offDayRows = rows.filter(r => r.disposition === 'present' && offDayRow(r))
    const offDayWorkedDays = offDayRows.length
    const offDayOtMinutes = offDayRows.reduce((sum: number, r: any) => sum + approvedOtMinutes(r), 0)

    // Whole days only — there is no half-day disposition (see AttendanceDay). Part of a day off is
    // recorded as approved leave, which costs nothing, or as a full unauthorised absence.
    const unauthorisedDays = rows.filter(r => r.disposition === 'unauthorised_leave').length

    // ONLY approved minutes reach a payout (design §4). pending / sent_back / rejected all pay
    // nothing — and a pre-workflow row carrying only `action: 'approved'` still pays, which is what
    // the state helper's migration fallback is for.
    const otApproved = rows.reduce((sum: number, r: any) => sum + approvedOtMinutes(r), 0)

    // `dayRate` is "what one day is worth" — `monthlyWage / workingDays` for BOTH models now, where
    // workingDays is THIS worker's month minus THEIR off day minus holidays. It prices the daily
    // worker's whole payslip, the monthly worker's absence deduction, and everybody's overtime hour,
    // so one number explains every line. The retired `absenceDivisor` (a flat 26) is deliberately
    // not used: a fixed divisor misprices a day in every month whose real working-day count differs,
    // and it cannot express a staggered roster at all.
    const missingOffDay = workingDays == null
    const dayRate = workingDays && workingDays > 0 ? monthlyWage / workingDays : 0

    let earned: number, deduction: number, partialMonth: boolean, missingWage: boolean
    let presentDays: number | undefined
    let paidLeaveDays = 0
    let chargeableAbsenceDays = 0

    if (type === 'daily') {
      // Daily: you earn for days you actually worked, PLUS days approved as paid leave.
      //
      // "For a daily wage worker there are only 2 concepts — paid leave and unpaid leave."
      // (Shobhit, 2026-09-07.) `approved_leave` IS paid leave and now earns a day; only
      // `unauthorised_leave`, an unmarked absence and their weekly off pay nothing. Before this,
      // approved leave paid a daily worker exactly as much as absconding did, which made "approved"
      // a purely cosmetic decision for them.
      //
      // This matters most now that holidays are working days for daily workers: somebody who was
      // never asked to come in on a public holiday would otherwise simply lose the day. Marking it
      // approved leave is what makes them whole, which is precisely the escape hatch the rule was
      // stated with.
      //
      // Still no absence math and no proration (a daily worker's `AttendanceDay` rows only exist
      // inside [joinedOn, leftOn], so a mid-month join/leave falls out for free).
      //
      // WORKING days only. A day they were present on their own weekly off or on a holiday is not
      // a day's wage — it is overtime, priced by hours (see offDayWorkedDays above and otPay
      // below). This SUPERSEDES the 2026-08-20 rule that such a day was paid as a plain extra day
      // at 1× the day rate.
      //
      // A daily worker who covers their own off day STILL earns more than `monthlyWage` over the
      // month — the monthly figure remains a rate basis, not a ceiling, and a total above the
      // stated salary is still correct and must not be "fixed". Only the pricing basis changed:
      // an off day is now paid pro-rata for the hours actually worked instead of as a whole day
      // regardless of them. For a FULL off-day shift the two are arithmetically identical, so this
      // moves no money in the common case; a short shift pays less and a long one more.
      presentDays = rows.filter(r => r.disposition === 'present' && !offDayRow(r)).length
      // Paid leave on a WORKING day. On their weekly off it would be meaningless — that day is not
      // in the denominator and was never owed — so the same `offDayRow` filter applies.
      paidLeaveDays = rows.filter(r => r.disposition === 'approved_leave' && !offDayRow(r)).length
      earned = paise(dayRate * (presentDays + paidLeaveDays))
      deduction = 0
      partialMonth = false
    } else {
      // Monthly: a salaried employee draws the full salary. Unauthorised leave is docked only PAST
      // their own grace allowance (Shobhit, 2026-08-20) — the days inside it are recorded, reported
      // and cost nothing. `absenceGraceDays` defaults to 0, which reproduces the previous
      // deduct-from-day-one behaviour for anyone nobody has set an allowance for.
      //
      // A worker employed for only part of the month earns per payable day at the same rate that
      // governs absence, so one rate explains the whole payslip and no pre-joining day is an absence.
      partialMonth = Boolean((w.joinedOn && w.joinedOn > first) || (w.leftOn && w.leftOn < last))
      earned = paise(partialMonth ? dayRate * payableDays : monthlyWage)
      chargeableAbsenceDays = Math.max(0, unauthorisedDays - absenceGraceDays)
      deduction = paise(chargeableAbsenceDays * dayRate)
    }
    // Same field for both models now: a daily worker's row no longer carries the retired `dailyRate`,
    // so "has a usable rate" is the same question for everyone.
    missingWage = !wage?.monthlyWage

    // An unpriceable worker (no off day) must not emit a confident ₹0 payslip — zero everything and
    // let `missingOffDay` say why. openItems blocks the close, so this can never reach a frozen month.
    if (missingOffDay) { earned = 0; deduction = 0; chargeableAbsenceDays = 0 }

    const otHourlyRate = dailyHours > 0 ? dayRate / dailyHours : 0
    const otPay = missingOffDay ? 0 : paise((otApproved / 60) * otHourlyRate * policy.otMultiplier)

    lines.push({
      userId: w.userId,
      userName: w.userName,
      wageType: type,
      // Frozen strictly by `type`, not by "whatever fields happen to exist on the row" — a row can
      // (rarely, via a wageType flip + a since-loosened PATCH) carry a stale opposite-type rate;
      // the freeze must never let that leak into a payslip it doesn't belong to.
      // Freeze the DERIVED day rate, not a stored field — it is what actually priced this line, and
      // it is only reconstructible from monthlyWage + workingDays, both frozen alongside it.
      monthlyWage, dailyRate: missingOffDay ? undefined : paise(dayRate), dailyHours,
      weeklyOffDay, workingDays: workingDays ?? undefined,
      absenceGraceDays, chargeableAbsenceDays,
      payableDays, presentDays, paidLeaveDays, offDayWorkedDays, offDayOtMinutes,
      unauthorisedDays, approvedOtMinutes: otApproved,
      earned, deduction, otPay,
      netPayable: rupee(earned - deduction + otPay),
      partialMonth,
      missingWage,
      missingOffDay,
    })
  }

  lines.sort((a, b) => (a.userName || '').localeCompare(b.userName || ''))
  const sum = (f: (l: PayrollLine) => number) => paise(lines.reduce((s2, l) => s2 + f(l), 0))

  return {
    month, lines, policy,
    totals: {
      earned: sum(l => l.earned),
      deduction: sum(l => l.deduction),
      otPay: sum(l => l.otPay),
      netPayable: rupee(lines.reduce((s2, l) => s2 + l.netPayable, 0)),
    },
  }
}

// ── labour cost for MIS ──────────────────────────────────────────────────────

export interface LabourCost {
  amount: number
  /** 'actual' — from a closed month's frozen lines. 'estimate' — the wage register, month still open. */
  source: 'actual' | 'estimate'
}

/**
 * The month's labour cost for the MIS report.
 *
 * Once a month is CLOSED this is what was actually payable, computed from attendance; while it is
 * still open it falls back to `employmentBoundedWagePool` (services/wages.ts) — every EMPLOYED
 * worker's monthly-equivalent wage, weighted by their OWN employed-elapsed-days fraction of the
 * month (not a flat org-wide fraction — a mid-month joiner/leaver would otherwise be materially
 * overstated, design doc §5 / Task 6 review) — the best estimate available before anyone knows who
 * turned up.
 *
 * TWO THINGS THAT ARE DELIBERATELY NOT IN THIS NUMBER:
 *
 *   - Advance recovery. An advance is the same wage money paid early, so recovering it is a cash
 *     settlement, not a reduction in what the labour cost. Using `netPayable` here would understate
 *     the wage bill by exactly the amount recovered.
 *   - Any Expense posting. MIS reads this function, so payroll must NOT also write the wage bill as
 *     an Expense — that is the double-count this design has been guarding against throughout. If
 *     payroll ever posts to the books, it posts a payable (AccountEntry) for settlement only.
 */
export async function labourCostForMonth(orgId: string, month: string, now: Date = new Date()): Promise<LabourCost> {
  const closed = await PayrollMonth.findOne({ orgId, month }).select('totals').lean() as any
  if (closed?.totals) {
    const t = closed.totals
    return {
      amount: paise((t.earned ?? 0) - (t.deduction ?? 0) + (t.otPay ?? 0)),
      source: 'actual',
    }
  }
  // Open month: employmentBoundedWagePool already weights each worker (and the unmigrated total) by
  // elapsed-of-month — no further multiply here, that would double-apply the weighting.
  const { perWorker, unmigratedTotal } = await employmentBoundedWagePool(orgId, month, now)
  let total = unmigratedTotal
  for (const v of perWorker.values()) total += v
  return { amount: paise(total), source: 'estimate' }
}

// ── labour split by role, for the detailed P&L ───────────────────────────────

export interface LabourByRole {
  /** Floor/task workers → COGS "Contract Wages". */
  contract: number
  /** supervisor + quality_manager → OpEx "Supervisor / QA Salary". */
  supervisor_qa: number
  /** ops/plant manager + accountant/analyst → SG&A "Salary (incl. directors)". */
  management: number
  source: 'actual' | 'estimate'
  /** When source==='estimate' and the month is still in progress, the register wage is pro-rated to
   *  `day` of `days` (fraction<1). Full month / closed month → fraction 1. For MIS disclosure. */
  proRata: { day: number; days: number; fraction: number }
}

/**
 * The month's wage bill split into three P&L buckets by each worker's ROLE (services/pnlLines.ts
 * bucketForRoles). Same money as labourCostForMonth — a closed month uses the frozen per-line
 * earned − deduction + otPay (advance recovery excluded, exactly as the aggregate does); an open
 * month uses `employmentBoundedWagePool` (services/wages.ts) — the SAME employment-bounded,
 * per-worker-elapsed-weighted pool `labourCostForMonth` reads, so the CM MIS and this detailed P&L
 * can never disagree about who is in the labour pool or how much of their wage counts as
 * month-to-date (design doc §5). A userId with no User doc falls to 'contract'. This is why today's
 * single "Direct labour" COGS line is wrong: it lumps manager/QA pay into COGS.
 */
export async function labourByRole(orgId: string, month: string, now: Date = new Date()): Promise<LabourByRole> {
  const users = await User.find({ orgId }).select('firebaseUid roles').lean() as any[]
  const rolesByUid = new Map<string, string[]>(users.map(u => [u.firebaseUid, u.roles || []]))
  const elapsed = monthElapsed(month, now)
  const out: LabourByRole = { contract: 0, supervisor_qa: 0, management: 0, source: 'estimate', proRata: { day: elapsed.days, days: elapsed.days, fraction: 1 } }
  const add = (uid: string, amount: number) => { out[bucketForRoles(rolesByUid.get(uid))] += amount }

  const closed = await PayrollMonth.findOne({ orgId, month }).select('lines').lean() as any
  if (closed?.lines) {
    out.source = 'actual'   // closed month = the real full-month payable; never pro-rated
    for (const l of closed.lines) add(l.userId, (l.earned ?? 0) - (l.deduction ?? 0) + (l.otPay ?? 0))
  } else {
    // Open month: every EMPLOYED worker's monthly-equivalent wage, already weighted per-worker by
    // employmentBoundedWagePool (their OWN employed-elapsed-days fraction, not a flat org-wide one —
    // no further multiply here). `proRata` still reports the org-wide elapsed figure for MIS
    // disclosure (what most already-employed workers are scaled by), even though a mid-month
    // joiner/leaver's own actual weighting can differ from it. A wage row with no userId (unmigrated)
    // has no role to bucket into and is correctly excluded here — same gap `wageForMonth` already
    // had; only `sumWagePool`'s aggregate cost view counts it. Ad-hoc contract labour paid via
    // EXPENSES is not here (it's the expense-fed `contract_labour` line, already naturally MTD by
    // expenseDate) so it's untouched.
    out.proRata = elapsed
    const { perWorker } = await employmentBoundedWagePool(orgId, month, now)
    for (const [uid, amount] of perWorker) add(uid, amount)
  }
  out.contract = paise(out.contract); out.supervisor_qa = paise(out.supervisor_qa); out.management = paise(out.management)
  return out
}

// ── advances ─────────────────────────────────────────────────────────────────

/** What each worker still owes, keyed by userId. */
export async function outstandingByWorker(orgId: string): Promise<Map<string, number>> {
  const rows = await WorkerAdvance.find({ orgId, status: 'outstanding' })
    .select('userId outstanding').lean() as any[]
  const m = new Map<string, number>()
  for (const r of rows) m.set(r.userId, paise((m.get(r.userId) ?? 0) + (Number(r.outstanding) || 0)))
  return m
}

export interface RecoveryRequest { userId: string; amount: number }

/**
 * Draw recoveries down against a worker's outstanding advances, oldest advance first.
 *
 * Two caps, both load-bearing and both enforced by the CALLER before this runs:
 *   - never more than the worker still owes (checked here too — this is the last line of defence);
 *   - never more than their net pay, so a recovery can't produce a negative payslip.
 * Returns what was actually recovered per worker.
 */
export async function applyRecoveries(
  orgId: string,
  month: string,
  payrollMonthId: mongoose.Types.ObjectId,
  requests: RecoveryRequest[],
  actor: { uid: string; name: string },
): Promise<Map<string, number>> {
  const applied = new Map<string, number>()
  for (const req of requests) {
    let remaining = paise(req.amount)
    if (!(remaining > 0)) continue
    // FIFO: the oldest advance clears first, so "what is still outstanding" always refers to the
    // most recent money lent rather than an arbitrary slice of several.
    const advances = await WorkerAdvance.find({ orgId, userId: req.userId, status: 'outstanding' })
      .sort({ paidOn: 1, _id: 1 }) as any[]

    for (const adv of advances) {
      if (remaining <= 0) break
      const take = Math.min(remaining, Number(adv.outstanding) || 0)
      if (take <= 0) continue
      adv.outstanding = paise(adv.outstanding - take)
      adv.recoveries.push({ month, amount: take, payrollMonthId, by: actor.uid, byName: actor.name, at: new Date() })
      if (adv.outstanding <= 0) adv.status = 'cleared'
      await adv.save()
      remaining = paise(remaining - take)
      applied.set(req.userId, paise((applied.get(req.userId) ?? 0) + take))
    }
  }
  return applied
}

/** Undo every recovery a payroll month applied. Without this a reopen would leave the money
 *  permanently recovered while the payslip that recovered it no longer exists. */
export async function reverseRecoveries(orgId: string, payrollMonthId: mongoose.Types.ObjectId): Promise<number> {
  const advances = await WorkerAdvance.find({ orgId, 'recoveries.payrollMonthId': payrollMonthId }) as any[]
  let reversed = 0
  for (const adv of advances) {
    const keep = adv.recoveries.filter((r: any) => String(r.payrollMonthId) !== String(payrollMonthId))
    const undo = adv.recoveries.filter((r: any) => String(r.payrollMonthId) === String(payrollMonthId))
    if (!undo.length) continue
    const amount = undo.reduce((s: number, r: any) => s + (Number(r.amount) || 0), 0)
    adv.recoveries = keep
    adv.outstanding = paise(adv.outstanding + amount)
    if (adv.outstanding > 0 && adv.status === 'cleared') adv.status = 'outstanding'
    await adv.save()
    reversed = paise(reversed + amount)
  }
  return reversed
}
