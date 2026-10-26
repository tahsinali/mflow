import mongoose from 'mongoose'
import AttendanceDay from '../models/AttendanceDay'
import WorkerAdvance from '../models/WorkerAdvance'
import PayrollMonth from '../models/PayrollMonth'
import { attendanceSettings } from './attendance'
import {
  enrolledWorkers, employedInRange, employedOn, EnrolledWorker, monthBounds,
  calendarSettings, workingDaysForWorker, workingDaysInWindow,
} from './attendanceCalendar'
import { isNonWorkingDay } from './calendarDay'
import { OT_UNSETTLED_OR, approvedOtMinutes } from './otApproval'
import { wageForMonth, employmentBoundedWagePool, WageType } from './wages'
import { hasAnyRate, leavePolicy, negativeBalances } from './leave'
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
  /** The payout's Days DENOMINATOR: how many days this worker was expected for this month.
   *
   *  NOT the same thing as `workingDays` above, and the difference is deliberate (spec 2026-09-12
   *  section 2): a MONTHLY employee's planned days are the org's `absenceDivisor` - a salaried
   *  month is a fixed length whatever the calendar holds - while a DAILY wager's are their real
   *  per-worker working days. Both are clipped to the employment window on a part-month line.
   *
   *  Undefined only when the line is unpriceable (`missingOffDay`). */
  plannedDays?: number
  /** The payout's Days NUMERATOR: `plannedDays - unauthorisedDays`.
   *
   *  Days PAID, not days attended - approved leave and work-from-home are inside it, because they
   *  are paid. The gap between this and `plannedDays` is therefore always exactly the unpaid
   *  absences the Deductions column charged for, which is the property that makes the payout row
   *  readable left to right. */
  paidDays?: number
  /** Unauthorised days absorbed before docking (monthly only). */
  absenceGraceDays: number
  /** Unauthorised days actually charged: `max(0, unauthorisedDays − absenceGraceDays)`. */
  chargeableAbsenceDays: number
  /** Days CREDITED this month, counted only over the worker's own working days. A date that is
   *  their weekly off or a holiday is never in here even when they turned up and it was
   *  dispositioned `present` — that day is not a working day, and it pays as overtime instead
   *  (see offDayWorkedDays). The numerator of the payout grid's `worked / workingDays`. */
  payableDays: number
  /** Days actually attended - `present` or `wfh` - over this worker's working days only.
   *
   *  Populated for BOTH wage types since 2026-09-12, and no longer what drives the money: pay is
   *  `plannedDays - unauthorisedDays` now (see paidDays). This is reporting only - the payout's
   *  Days tooltip, the payslip and the CSV - so a payslip can say why somebody was paid for a day
   *  they were not at the mill. */
  presentDays?: number
  /** Working days approved as PAID leave. Populated for BOTH wage types since 2026-09-12 - it was
   *  hardcoded 0 for a monthly employee, which left the payout's Days tooltip unable to explain the
   *  gap between their paid days and their planned days. Reporting only; a paid-leave day pays
   *  because it is not unauthorised, not because it is counted here. */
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
  /** The payout's SALARY column: the full monthly figure, pro-rated only for a part month.
   *  `earned` currently holds the same number - `salary` exists as the name the UI reads, so that
   *  `earned`'s meaning to MIS ("before deductions") is not overloaded with a presentation job. */
  salary: number
  earned: number
  deduction: number
  otPay: number
  netPayable: number
  partialMonth: boolean
  missingWage: boolean
  /** DAILY WAGERS ONLY (since 2026-09-12). No `weeklyOffDay` on the wage row, so their day rate -
   *  `monthlyWage / their working days` - cannot be computed at all: every money field on this line
   *  is 0 and means "unknown", not "nothing owed", and openItems blocks the close until it is set.
   *
   *  A MONTHLY employee is never flagged here any more. Their divisor is the org's `absenceDivisor`,
   *  so a missing off day cannot stop them being priced - it still drives their attendance
   *  auto-marking, which is a separate job and a separate surface. */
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
  totals: { salary: number; earned: number; deduction: number; otPay: number; netPayable: number }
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
  /** Leave applications nobody has decided yet. BLOCKS close on the same argument as a pending WFH
   *  claim: a day left waiting is either taken as absence the worker never agreed to or paid as
   *  leave nobody granted. See AttendanceDay.leaveRequest. */
  pendingLeave: number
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

  const [unresolvedDays, pendingOt, openIrregularities, wages, policy, pendingWfh, pendingLeave] = await Promise.all([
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
    AttendanceDay.countDocuments({ ...range, 'leaveRequest.state': 'pending' }),
  ])

  const employed = workers.filter(w => employedInRange(w, first, last))
  const negativeLeave = await negativeBalances(orgId, employed.map(w => w.userId))
  const nameOf = new Map(employed.map(w => [w.userId, w.userName || w.userId]))

  return {
    unresolvedDays,
    pendingOt,
    openIrregularities,
    pendingWfh,
    pendingLeave,
    // A worker materialized into the month with no effective wage would silently compute to ₹0.
    // BOTH types are checked on `monthlyWage` now — a daily worker's pay is monthlyWage/workingDays
    // × daysPresent, so a legacy row carrying only the retired `dailyRate` genuinely has no usable
    // rate and correctly blocks until someone enters a salary for them.
    workersWithoutWage: employed
      .filter(w => !wages.get(w.userId)?.monthlyWage)
      .map(w => w.userName || w.userId),
    // DAILY WAGERS ONLY (2026-09-12). A daily wager's entire payslip is priced off their own
    // working-day count, so with no off day set there is no rate and the line is unpriceable - that
    // must still block. A monthly employee is now priced off the org's `absenceDivisor` and is paid
    // correctly without one, so blocking the close on theirs would hold a whole month's payout for
    // a field that no longer prices anything on their line.
    workersWithoutOffDay: employed
      .filter(w => {
        const wg = wages.get(w.userId)
        return wg?.type === 'daily' && wg?.weeklyOffDay == null
      })
      .map(w => w.userName || w.userId),
    negativeLeaveBalances: negativeLeave.map(uid => nameOf.get(uid) ?? uid),
    // Only worth saying when somebody actually meant to run leave: rates at zero and no floor is
    // simply an org that hasn't adopted the feature, not a misconfiguration to nag about.
    leaveAccrualUnconfigured: !policy.accrualFrom && hasAnyRate(policy),
  }
}

// The new leave warnings are deliberately NOT here: a negative balance is allowed by design, and an
// unconfigured accrual start month is a setup gap, not a hole in this month's payout. Neither may
// make a month unclosable.
export const hasBlockers = (o: OpenItems): boolean =>
  o.unresolvedDays > 0 || o.pendingOt > 0 || o.openIrregularities > 0 || o.pendingWfh > 0 ||
  o.pendingLeave > 0 ||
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
    // `!offDayRow` for the same reason every other count here carries it: a date that is not one of
    // this worker's working days is not in `plannedDays`, so docking for it would charge an absence
    // that the denominator never expected them to fill.
    const unauthorisedDays = rows.filter(
      (r: any) => r.disposition === 'unauthorised_leave' && !offDayRow(r)).length

    // ONLY approved minutes reach a payout (design §4). pending / sent_back / rejected all pay
    // nothing — and a pre-workflow row carrying only `action: 'approved'` still pays, which is what
    // the state helper's migration fallback is for.
    const otApproved = rows.reduce((sum: number, r: any) => sum + approvedOtMinutes(r), 0)

    // -- THE DAY RATE, and why the two wage types no longer share a denominator --------------
    //
    // Redesigned 2026-09-12 (docs/superpowers/specs/2026-09-12-payout-page-readable-flow.md, §2).
    // This SUPERSEDES the 2026-09-07 "one day rate everywhere" note: it now means one rate per WAGE
    // TYPE, not one rate across both.
    //
    //   MONTHLY - the month IS `absenceDivisor` days (26), whatever the calendar says. A salaried
    //   person is paid for the month; the divisor only ever prices an absence, and a fixed one is
    //   the ordinary convention. `absenceDivisor` is therefore NOT retired - it is this line.
    //
    //   DAILY - the real per-worker calendar, exactly as shipped 2026-08-20. Their whole payslip is
    //   rate x days, so their divisor has to track the calendar they actually work or the month's
    //   total is simply wrong.
    //
    // Consequence, stated out loud because it looks like a bug otherwise: in a month whose real
    // working-day count differs from the divisor (Feb 2026 holds 24 for a Sunday-off worker), a
    // monthly employee's absence costs `wage/26` while a daily colleague's costs `wage/24`.
    //
    // The daily divisor is always the FULL month's working days even for a part-month joiner - what
    // one day is worth does not depend on when somebody joined. Only `plannedDays` below is clipped.
    const rateDivisor = type === 'daily' ? workingDays : policy.absenceDivisor
    // Unpriceable ONLY for a daily worker now. A monthly employee no longer needs an off day to be
    // paid (their divisor is the org's), so a missing one must not zero their salary or block the
    // close - it still drives their attendance auto-marking, which is a different job.
    const missingOffDay = type === 'daily' && workingDays == null
    const dayRate = rateDivisor && rateDivisor > 0 ? monthlyWage / rateDivisor : 0

    // -- PLANNED DAYS: the denominator of the payout's `paid / planned` column ---------------
    //
    // A part-month joiner or leaver is clipped to their employment window. Without this, Option A
    // (spec section 1) would show somebody who joined on the 15th a half-salary "deduction" for the
    // fortnight they were not employed - the deduction is derived from planned days, so an
    // unclipped denominator invents an absence.
    const winFrom = w.joinedOn && w.joinedOn > first ? w.joinedOn : first
    const winTo = w.leftOn && w.leftOn < last ? w.leftOn : last
    const partialMonth = winFrom !== first || winTo !== last
    const windowWorkingDays = partialMonth
      ? workingDaysInWindow(cal, winFrom, winTo, weeklyOffDay, observesHolidays)
      : workingDays
    const plannedDays: number | null = type === 'daily'
      ? windowWorkingDays
      // Full month -> the divisor. Part month -> count their window on the real calendar; and if
      // they have no off day set (so the window cannot be counted) fall back to the days actually
      // dispositioned, which can never over-state what they were employed for.
      : partialMonth ? (windowWorkingDays ?? payableDays) : policy.absenceDivisor

    // -- WHAT IS PAID, AND WHAT IS DOCKED ----------------------------------------------------
    //
    // ONE RULE, both wage types (spec sections 1 and 3): a working day is paid unless it is
    // recorded as unauthorised leave. `present`, `wfh` and `approved_leave` all pay. This is
    // already exactly how a monthly employee has always been treated - full salary, dock only
    // unauthorised days - so it extends the existing rule to daily wagers rather than inventing one.
    //
    // It also FIXES the WFH bug (spec section 8) structurally: the daily branch used to count
    // `disposition === 'present'` alone, so an approved work-from-home day earned a daily wager
    // nothing at all. Nothing here special-cases `wfh`; it is simply not unauthorised.
    //
    // A day nobody has dispositioned yet counts as PAID here, which is the same assumption the
    // monthly side has always made. It is safe because an undecided day is a close blocker
    // (openItems.unresolvedDays), so a frozen month can never contain one - but it does mean a
    // mid-month preview reads as though the rest of the month will be worked.
    //
    // Off-day rows are excluded throughout - a day worked on a weekly off or holiday is not a
    // working day, and pays as overtime (see offDayWorkedDays above).
    const paidDays = plannedDays != null ? Math.max(0, plannedDays - unauthorisedDays) : undefined

    // Reported for the payslip, the CSV and the Days tooltip - NOT what drives the money any more.
    // Both are now populated for both wage types: `paidLeaveDays` used to be hardcoded 0 for a
    // monthly employee, which left the tooltip unable to explain why their paid and planned days
    // differed. `wfh` counts as present here for the same reason it pays.
    const presentDays = rows.filter(
      (r: any) => (r.disposition === 'present' || r.disposition === 'wfh') && !offDayRow(r)).length
    const paidLeaveDays = rows.filter(
      (r: any) => r.disposition === 'approved_leave' && !offDayRow(r)).length

    // Grace is MONTHLY-ONLY and stays that way - a daily wager has no allowance, an absent day is
    // simply an unpaid day. Nobody asked to give them one, so this does not quietly grant it.
    let chargeableAbsenceDays = type === 'daily'
      ? unauthorisedDays
      : Math.max(0, unauthorisedDays - absenceGraceDays)

    // `salary` is the payout's first money column: the full monthly figure, pro-rated only for a
    // part month. `earned` is set to the SAME number and keeps its existing meaning of "before
    // deductions" - MIS reads `earned - deduction + otPay` off a frozen line (labourCostForMonth /
    // labourByRole), and for a daily wager that expression is UNCHANGED by this redesign:
    // salary - unpaid x rate === paidDays x rate, which is what `earned` used to hold on its own.
    // The money did not move; the presentation did.
    let salary = type === 'monthly' && !partialMonth
      // Taken directly rather than as `dayRate x divisor` so a full month pays the stated figure
      // exactly, with no rounding drift through the division.
      ? paise(monthlyWage)
      : paise(dayRate * (plannedDays ?? 0))
    let deduction = paise(chargeableAbsenceDays * dayRate)
    const missingWage = !wage?.monthlyWage

    // An unpriceable worker (daily, no off day) must not emit a confident zero payslip - zero
    // everything and let `missingOffDay` say why. openItems blocks the close, so this can never
    // reach a frozen month.
    if (missingOffDay) { salary = 0; deduction = 0; chargeableAbsenceDays = 0 }
    const earned = salary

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
      // The payout's Days column, and the basis of every money figure on this line.
      plannedDays: missingOffDay ? undefined : (plannedDays ?? undefined),
      paidDays: missingOffDay ? undefined : paidDays,
      absenceGraceDays, chargeableAbsenceDays,
      payableDays, presentDays, paidLeaveDays, offDayWorkedDays, offDayOtMinutes,
      unauthorisedDays, approvedOtMinutes: otApproved,
      salary, earned, deduction, otPay,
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
      salary: sum(l => l.salary),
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

// ── recovery plans ────────────────────────────────────────────────────────────

const addMonths = (ym: string, n: number) => {
  const [y, m] = ym.split('-').map(Number)
  const d = new Date(Date.UTC(y, m - 1 + n, 1))
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`
}

export interface PlanMonth { month: string; planned: number; recovered: number }
export interface AdvanceLike { amount: number; outstanding?: number; status?: string; installments?: number | null; startMonth?: string | null; recoveries?: { month: string; amount: number }[] }

/** Equal parts over `installments` salary months from `startMonth`, in rupees (the last part takes the
 *  rounding), beside what each month actually recovered. Months with a recovery outside the plan are
 *  listed too. Empty for an advance with no plan. Pure. */
export function advanceSchedule(a: AdvanceLike): PlanMonth[] {
  const recByMonth = new Map<string, number>()
  for (const r of a.recoveries ?? []) recByMonth.set(r.month, paise((recByMonth.get(r.month) ?? 0) + (Number(r.amount) || 0)))
  if (!a.startMonth) return [...recByMonth].sort().map(([month, recovered]) => ({ month, planned: 0, recovered }))
  const n = Math.max(1, Math.min(24, Math.round(Number(a.installments) || 1)))
  const part = Math.floor(a.amount / n)
  const plan = new Map<string, number>()
  for (let i = 0; i < n; i++) plan.set(addMonths(a.startMonth, i), i === n - 1 ? paise(a.amount - part * (n - 1)) : part)
  const months = [...new Set([...plan.keys(), ...recByMonth.keys()])].sort()
  return months.map(month => ({ month, planned: plan.get(month) ?? 0, recovered: recByMonth.get(month) ?? 0 }))
}

/** What the plan says to recover in `month`: everything planned up to and including it, less what has
 *  been recovered so far — so a month that took less than planned is caught up next time — never more
 *  than is still owed. 0 for an advance with no plan (recovered by hand, as before plans existed). */
export function advanceDueIn(a: AdvanceLike, month: string): number {
  if (!a.startMonth || a.status !== 'outstanding') return 0
  const sched = advanceSchedule(a)
  const plannedThrough = sched.filter(p => p.month <= month).reduce((s, p) => s + p.planned, 0)
  const recovered = (a.recoveries ?? []).reduce((s, r) => s + (Number(r.amount) || 0), 0)
  return paise(Math.max(0, Math.min(Number(a.outstanding) || 0, plannedThrough - recovered)))
}

/** Per worker, what the advance plans say to recover in `month` (summed over their advances). */
export async function dueByWorker(orgId: string, month: string): Promise<Map<string, number>> {
  const rows = await WorkerAdvance.find({ orgId, status: 'outstanding' })
    .select('userId amount outstanding status installments startMonth recoveries').lean() as any[]
  const m = new Map<string, number>()
  for (const r of rows) {
    const due = advanceDueIn(r, month)
    if (due > 0) m.set(r.userId, paise((m.get(r.userId) ?? 0) + due))
  }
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
