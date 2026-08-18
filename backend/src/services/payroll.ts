import mongoose from 'mongoose'
import AttendanceDay from '../models/AttendanceDay'
import WorkerAdvance from '../models/WorkerAdvance'
import PayrollMonth from '../models/PayrollMonth'
import { attendanceSettings } from './attendance'
import { enrolledWorkers, employedInRange, employedOn, EnrolledWorker, monthBounds } from './attendanceCalendar'
import { OT_UNSETTLED_OR, approvedOtMinutes } from './otApproval'
import { wageForMonth, employmentBoundedWagePool, WageType } from './wages'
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
  dailyRate?: number
  dailyHours: number
  payableDays: number
  // Only meaningful for a daily worker: the count of `present` days that actually produced `earned`
  // (earned = dailyRate × presentDays). Unset for a monthly worker — `payableDays` is what explains
  // their `earned` there, and presentDays has no distinct meaning for that model.
  presentDays?: number
  unauthorisedDays: number
  approvedOtMinutes: number
  earned: number
  deduction: number
  otPay: number
  netPayable: number
  partialMonth: boolean
  missingWage: boolean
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
  workersWithoutWage: string[]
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

  const [unresolvedDays, pendingOt, openIrregularities, wages] = await Promise.all([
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
  ])

  return {
    unresolvedDays,
    pendingOt,
    openIrregularities,
    // A worker materialized into the month with no effective wage would silently compute to ₹0.
    // Which field counts as "has a wage" depends on their type — a daily worker's row correctly
    // has NO monthlyWage, so checking that field alone would flag every daily worker forever.
    workersWithoutWage: workers
      .filter(w => employedInRange(w, first, last))
      .filter(w => {
        const wage = wages.get(w.userId)
        if (!wage) return true
        return wage.type === 'daily' ? !wage.dailyRate : !wage.monthlyWage
      })
      .map(w => w.userName || w.userId),
  }
}

export const hasBlockers = (o: OpenItems): boolean =>
  o.unresolvedDays > 0 || o.pendingOt > 0 || o.openIrregularities > 0 || o.workersWithoutWage.length > 0

/**
 * Compute the month for every enrolled worker. Pure read — writes nothing, so it can back both the
 * live payout preview and the frozen close.
 */
export async function computeMonth(orgId: string, month: string): Promise<PayrollComputation> {
  const { first, last } = monthBounds(month)
  const [s, workers, wages, days] = await Promise.all([
    attendanceSettings(orgId),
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
    // Re-filtered by the employment window PER DATE, not just per month. Materialization respects
    // the window, but a row outlives it: set someone's `leftOn` mid-month and their already-created
    // post-departure days would still count as payable (or as absences) for a stretch they were not
    // employed. openItems applies the same filter, so pay and blockers agree.
    const rows = (byUser.get(w.userId) ?? []).filter((r: any) => employedOn(w, r.date))

    // A day off is not a payable day — the divisor already assumes a month of ~26 working days.
    // (Monthly-only concept: a daily worker's `earned` is driven by `presentDays` below instead.)
    const payableDays = rows.filter(r => r.disposition && r.disposition !== 'weekly_off' && r.disposition !== 'holiday').length

    // Whole days only — there is no half-day disposition (see AttendanceDay). Part of a day off is
    // recorded as approved leave, which costs nothing, or as a full unauthorised absence.
    const unauthorisedDays = rows.filter(r => r.disposition === 'unauthorised_leave').length

    // ONLY approved minutes reach a payout (design §4). pending / sent_back / rejected all pay
    // nothing — and a pre-workflow row carrying only `action: 'approved'` still pays, which is what
    // the state helper's migration fallback is for.
    const otApproved = rows.reduce((sum: number, r: any) => sum + approvedOtMinutes(r), 0)

    // `otRate` is "what one day is worth", the shared input to OT pricing for both models — derived
    // for monthly (monthlyWage / absenceDivisor), the STORED rate for daily. It is NOT the frozen
    // `dailyRate` field below: for a monthly worker there is nothing to freeze there, only a number
    // derivable from monthlyWage + policySnapshot, both already frozen.
    let earned: number, deduction: number, otRate: number, partialMonth: boolean, missingWage: boolean
    let presentDays: number | undefined

    if (type === 'daily') {
      // Daily: you earn for days you actually worked. weekly_off / holiday / approved_leave /
      // unauthorised_leave / unmarked absence are all simply unpaid — no absence math, no
      // proration (a daily worker's `AttendanceDay` rows only exist inside [joinedOn, leftOn] to
      // begin with, so a mid-month join/leave falls out for free — design doc §3).
      otRate = wage?.dailyRate ?? 0
      presentDays = rows.filter(r => r.disposition === 'present').length
      earned = paise(otRate * presentDays)
      deduction = 0
      partialMonth = false
      missingWage = !wage?.dailyRate
    } else {
      // Monthly (unchanged): a worker employed for only part of the month earns per payable day at
      // the same divisor that governs absence, so one rate explains the whole payslip and no
      // pre-joining day is an absence.
      partialMonth = Boolean((w.joinedOn && w.joinedOn > first) || (w.leftOn && w.leftOn < last))
      otRate = policy.absenceDivisor > 0 ? monthlyWage / policy.absenceDivisor : 0
      earned = paise(partialMonth ? otRate * payableDays : monthlyWage)
      deduction = paise(unauthorisedDays * otRate)
      missingWage = !wage?.monthlyWage
    }

    const otHourlyRate = dailyHours > 0 ? otRate / dailyHours : 0
    const otPay = paise((otApproved / 60) * otHourlyRate * policy.otMultiplier)

    lines.push({
      userId: w.userId,
      userName: w.userName,
      wageType: type,
      // Frozen strictly by `type`, not by "whatever fields happen to exist on the row" — a row can
      // (rarely, via a wageType flip + a since-loosened PATCH) carry a stale opposite-type rate;
      // the freeze must never let that leak into a payslip it doesn't belong to.
      monthlyWage, dailyRate: type === 'daily' ? wage?.dailyRate : undefined, dailyHours,
      payableDays, presentDays, unauthorisedDays, approvedOtMinutes: otApproved,
      earned, deduction, otPay,
      netPayable: rupee(earned - deduction + otPay),
      partialMonth,
      missingWage,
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
