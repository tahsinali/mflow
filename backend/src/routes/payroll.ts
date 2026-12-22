import { Router, Response } from 'express'
import AttendanceDay, { DISPOSITIONS, UNAUTHORISED_REASONS } from '../models/AttendanceDay'
import PayrollMonth from '../models/PayrollMonth'
import WorkerAdvance from '../models/WorkerAdvance'
import User from '../models/User'
import { requireAuth, hasRole } from '../middleware/auth'
import { materializeMonth, enrolledWorkers, employedInRange, eachDate, orgToday, calendarSettings, weekdayOf, shiftDate } from '../services/attendanceCalendar'
import { isNonWorkingDay } from '../services/calendarDay'
import { monthBounds, openItems, hasBlockers, computeMonth, outstandingByWorker, applyRecoveries, reverseRecoveries, dueByWorker, advanceSchedule, advanceDueIn } from '../services/payroll'
import { otState, approvedOtMinutes, OT_UNSETTLED_OR } from '../services/otApproval'
import { wageTypesForWorkers } from '../services/wages'
import { accrueThrough, debitLeaveDay, leaveTrackingEnabled, LEAVE_TYPES, type LeaveType } from '../services/leave'
import { notifyOtEvent } from '../services/otApprovalNotify'
import { ATTENDANCE_MANAGEMENT_ROLES, HR_WAGES_ROLES, MONTH_GRID_ROLES, OT_APPROVE_ROLES, WFH_MARK_ROLES } from '../services/roles'

// Payroll: the ops-manager surface over the supervisor's daily work.
//
// Division of labour (design decision 5): the SUPERVISOR clears the daily queue — they know who was
// on the floor. The OPS MANAGER owns the month: reviewing what was dispositioned, approving
// overtime, and closing. Nothing here re-does the daily work; if this screen opens to a wall of
// unresolved cells, the daily loop isn't being run and that is the thing to fix.

const router = Router()

// Two distinct surfaces here, and the split is the whole HR-Ops access model (revised 2026-08-18,
// Tahsin's explicit design call — see services/roles.ts for the shared lists):
//
//   HOURS  — the month grid: who worked which days. Carries no ₹ at all. Open to the managers in
//            MONTH_GRID_ROLES — supervisor and inventory_manager confirm the daily attendance but
//            no longer get the whole month (2026-12-11).
//   MONEY  — the payout sheet, month close, advances. Every one of these either shows or produces a
//            wage figure, so it is gated on HR_WAGES_ROLES (plant_manager + hr) — deliberately
//            NARROWER than the app's general money surface (`hasMoneyAccess` = plant_manager |
//            accountant): accountant does not get HR-Ops's wage/bank surfaces, a stricter,
//            HR-Ops-specific gate, not the shared app-wide default.
//
// Keep anything that renders a rupee behind `canMoney`. If a new route on the hours side ever needs
// to show an amount, it belongs on the money side instead — do not widen `canHours`.
const canHours = (res: Response) => MONTH_GRID_ROLES.some(r => hasRole(res, r))
const canMoney = (res: Response) => HR_WAGES_ROLES.some(r => hasRole(res, r))

// Reopen is the exception — it deletes a closed month and reverses its advance recoveries, so it
// stays with the plant manager. Reading and producing a payout is bookkeeping; destroying one that
// has been paid against is not.
const canReopen = (res: Response) => hasRole(res, 'plant_manager')

// Overtime splits the same way HOURS/MONEY does above, and for the same reason: whoever RECORDS
// the hours is not whoever AUTHORISES paying for them (design §4).
//
//   MARK    — record or adjust the minutes, and see the queue. Same audience as confirming
//             attendance (ATTENDANCE_MANAGEMENT_ROLES). No ₹.
//   APPROVE — approve (partially), send back, or reject. OT_APPROVE_ROLES: plant_manager + hr, and
//             supervisor since 2026-12-17. ops_manager can mark OT but doesn't sign off on paying it
//             (Tahsin, 2026-08-18). A supervisor who isn't also plant_manager/hr can't decide a day
//             they marked; nobody but the plant manager decides their own — otDecideBlock.
const canMarkOt = (res: Response) => ATTENDANCE_MANAGEMENT_ROLES.some(r => hasRole(res, r))
const canApproveOt = (res: Response) => OT_APPROVE_ROLES.some(r => hasRole(res, r))
// Why this caller may not decide this particular day, or null. Own OT: everyone but the plant manager. Own
// submission: only a supervisor-only approver is held to it — the marker and the approver stay two people.
const otDecideBlock = (res: Response, day: { userId?: string; otDecision?: { submittedBy?: string } | null }): string | null => {
  const uid = res.locals.uid as string
  if (day.userId === uid && !hasRole(res, 'plant_manager')) return 'own_ot'   // HR included: only the plant manager signs off their own
  if (HR_WAGES_ROLES.some(r => hasRole(res, r))) return null
  if (day.otDecision?.submittedBy === uid) return 'own_submission'
  return null
}

const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/

const cell = (d: any) => ({
  _id: String(d._id),
  date: d.date,
  disposition: d.disposition ?? null,
  unauthorisedReason: d.unauthorisedReason ?? null,
  dispositionSource: d.dispositionSource ?? 'auto',
  dispositionByName: d.dispositionByName ?? '',
  status: d.status,
  workedMinutes: d.workedMinutes ?? 0,
  otMinutes: d.otMinutes ?? 0,
  otSource: d.otSource ?? 'auto',
  otStatus: otState(d),
  otApprovedMinutes: approvedOtMinutes(d),
  reviewState: d.reviewState,
})

/** Unsettled overtime — pending or sent back. Both block month close. */
const otOpen = (s: string) => s === 'pending' || s === 'sent_back'

// ── my wage (the worker's own view) ──────────────────────────────────────────

// Floor roles only. This is the one surface here that shows a wage to the person who earns it
// rather than to someone managing them, so it is gated on doing the work, not on seniority.
// Managers are on the wage register for unrelated reasons and have Payout for the same numbers.
const FLOOR_ROLES = ['miller', 'siever', 'packer', 'housekeeping']

// TEMPORARILY OFF (Shobhit, 2026-08-12). Floor logins are known to be shared — one worker can sign
// in as another — so a self-only wage screen still shows somebody their colleague's pay. Role
// gating cannot fix that: the request IS authenticated, as the wrong person. Until login identity
// is trustworthy, the honest answer is that this screen must not exist.
//
// Enforced HERE and not only by hiding the nav entry, because a hidden link is not access control —
// the URL and the endpoint would both still answer.
//
// To re-enable: flip this to true AND flip MY_WAGE_ENABLED in frontend/src/nav/navItems.ts (which
// also restores the route in App.tsx). Both, or the page ships unreachable or broken.
export const MY_WAGE_ENABLED = false

const canSeeOwnWage = (res: Response) => MY_WAGE_ENABLED && FLOOR_ROLES.some(r => hasRole(res, r))

const round2 = (n: number) => Math.round(n * 100) / 100

// GET /api/payroll/me/wage — the caller's OWN pay: last 3 closed months, plus this month projected.
//
// SELF-ONLY BY CONSTRUCTION. There is no userId parameter anywhere in this handler — every read is
// keyed on res.locals.uid. Adding a parameter here would turn a worker's payslip into a directory
// of everyone's pay, so the absence of one is the access control.
//
// The projection reuses computeMonth rather than re-deriving. Two different numbers for the same
// month — one on the worker's screen, one on the payout sheet — is the worst outcome available
// here, so both come from the same function even though this caller wants one line of it.
router.get('/me/wage', requireAuth, async (_req, res) => {
  if (!canSeeOwnWage(res)) { res.status(403).json({ error: 'forbidden' }); return }
  const orgId = res.locals.orgId as string
  const uid = res.locals.uid as string

  try {
    // The org's local month, not the server's — a payslip must not roll over at UTC midnight.
    const today = await orgToday(orgId)
    const month = today.slice(0, 7)

    // History: the last 3 FROZEN months. Deliberately PayrollMonth and not a recompute — this is
    // what was actually paid, under the policy in force at the time, and recomputing it today
    // under a changed divisor would quietly rewrite the worker's own record of their pay.
    const closedMonths = await PayrollMonth.find({ orgId, month: { $lt: month } })
      .sort({ month: -1 }).limit(3).lean() as any[]
    const history = closedMonths.flatMap(m => {
      const line = (m.lines ?? []).find((l: any) => l.userId === uid)
      if (!line) return []          // not employed that month, or no wage row — simply absent
      return [{
        month: m.month,
        earned: line.earned ?? 0,
        deduction: line.deduction ?? 0,
        otPay: line.otPay ?? 0,
        otMinutes: line.approvedOtMinutes ?? 0,
        advanceRecovered: line.advanceRecovered ?? 0,
        netPayable: line.netPayable ?? 0,
        payableDays: line.payableDays ?? 0,
        unauthorisedDays: line.unauthorisedDays ?? 0,
        paidOn: m.closedAt ?? null,
      }]
    })

    // If this month is already closed there is nothing to project — show the frozen figure and say so.
    const closedThis = await PayrollMonth.findOne({ orgId, month }).lean() as any
    if (closedThis) {
      const line = (closedThis.lines ?? []).find((l: any) => l.userId === uid) ?? null
      res.json({
        month, status: 'closed', history,
        current: line && {
          // Frozen at close, like every other figure on this line — a worker's pay model can change
          // later, and the labels on a closed month must keep describing what was actually paid.
          wageType: line.wageType ?? 'monthly',
          monthlyWage: line.monthlyWage ?? 0,
          earned: line.earned ?? 0,
          deduction: line.deduction ?? 0,
          approvedOtPay: line.otPay ?? 0,
          approvedOtMinutes: line.approvedOtMinutes ?? 0,
          pendingOtMinutes: 0, pendingOtPay: 0,
          advanceOutstanding: line.advanceRecovered ?? 0,
          projectedEarned: line.earned ?? 0,
          projectedTakeHome: line.netPayable ?? 0,
          payableDays: line.payableDays ?? 0,
          unauthorisedDays: line.unauthorisedDays ?? 0,
          remainingWorkingDays: 0,
          partialMonth: line.partialMonth ?? false,
        },
      })
      return
    }

    await materializeMonth(orgId, month, uid)
    const [computation, outstanding, cal] = await Promise.all([
      computeMonth(orgId, month),
      outstandingByWorker(orgId),
      calendarSettings(orgId),
    ])
    const line = computation.lines.find(l => l.userId === uid)
    // No wage row on file: they are not enrolled, so there is nothing honest to show. Say that
    // rather than rendering ₹0, which reads as "you earned nothing".
    if (!line) { res.json({ month, status: 'open', history, current: null }); return }

    const policy = computation.policy
    // THE day rate — read off the computed line, never recomputed here (Shobhit, 2026-09-07:
    // "it's inconsistent to show different information on different pages").
    //
    // This used to be `monthlyWage / policy.absenceDivisor`, the retired flat 26, while the payout
    // grid priced the same worker at `monthlyWage / workingDaysForWorker`. In a 27-working-day
    // month that is a ~4% disagreement between what a worker is told a day is worth and what they
    // are actually paid for one. `absenceDivisor` has priced nothing since the 2026-08-20 wage
    // model; this was its last remaining reader.
    const dailyRate = line.dailyRate ?? 0

    // "Assume the remaining days are worked." For a full-month worker computeMonth already says
    // exactly that — `earned` is the whole monthly wage and only RECORDED absences deduct — so
    // there is nothing to extend. A partial month is the real case: `earned` there is
    // dailyRate × payable-days-SO-FAR, which under-projects a mid-month joiner badly.
    const { last } = monthBounds(month)
    // THIS worker's own off day, not the org-wide list. `settings.weeklyOffDays` is `[]` in prod and
    // `calendarSettings` reads it as `?? [0]` — which does not fire on `[]` — so this counted every
    // remaining Sunday as a working day for everyone, and counted the real off day of every
    // non-Sunday-off worker as one too. Same `isNonWorkingDay` the denominator and the payout use.
    const remainingWorkingDays = eachDate(shiftDate(today, 1), last)
      // A daily worker observes no holidays — a holiday is a working day they are expected on, so
      // it stays in this projection. Same rule the payout denominator uses.
      .filter(d => !isNonWorkingDay(d, line.weeklyOffDay, cal.holidays, line.wageType !== 'daily'))
      .length
    const projectedEarned = line.partialMonth
      // Capped at the full wage: a month with more working days than the divisor must not project
      // more than a month's pay.
      ? Math.min(line.monthlyWage, round2(dailyRate * (line.payableDays + remainingWorkingDays)))
      : line.earned

    // Overtime, split. Approved OT is inside the headline — it is signed off and will be paid.
    // Pending OT is called out separately so the headline can never FALL after the worker reads
    // it; unapproved hours are a maybe, and showing them as money would make a rejection feel
    // like a deduction.
    const { first } = monthBounds(month)
    const days = await AttendanceDay.find({ orgId, userId: uid, date: { $gte: first, $lte: last } })
      .select('otMinutes otDecision').lean() as any[]
    const pendingOtMinutes = days.reduce(
      (sum, d) => sum + (otOpen(otState(d)) ? d.otMinutes : 0), 0)
    const otHourlyRate = line.dailyHours > 0 ? dailyRate / line.dailyHours : 0
    const pendingOtPay = round2((pendingOtMinutes / 60) * otHourlyRate * policy.otMultiplier)

    // Take-home net of everything, including advance recovery (decided 2026-08-11). An advance with a
    // recovery plan projects what the plan takes this month; one without a plan (recorded before plans,
    // recovered by hand) still assumes FULL recovery, which under-projects when recovery is partial.
    const advanceOutstanding = outstanding.get(uid) ?? 0
    const mine = await WorkerAdvance.find({ orgId, userId: uid, status: 'outstanding' })
      .select('amount outstanding status installments startMonth recoveries').lean() as any[]
    const advanceProjected = mine.reduce((sum, a) => sum + (a.startMonth ? advanceDueIn(a, month) : (Number(a.outstanding) || 0)), 0)

    res.json({
      month, status: 'open', history,
      current: {
        wageType: line.wageType,
        monthlyWage: line.monthlyWage,
        earned: line.earned,
        deduction: line.deduction,
        approvedOtPay: line.otPay,
        approvedOtMinutes: line.approvedOtMinutes,
        pendingOtMinutes,
        pendingOtPay,
        advanceOutstanding,
        projectedEarned,
        advanceDue: advanceProjected,
        projectedTakeHome: Math.round(projectedEarned - line.deduction + line.otPay - advanceProjected),
        payableDays: line.payableDays,
        // The same denominator and the same day rate the payout grid prices this worker on — sent
        // so the worker's page can show `worked / possible` and cannot drift from what HR sees.
        workingDays: line.workingDays,
        dailyRate: line.dailyRate,
        offDayWorkedDays: line.offDayWorkedDays,
        unauthorisedDays: line.unauthorisedDays,
        remainingWorkingDays,
        partialMonth: line.partialMonth,
      },
    })
  } catch (err) {
    console.error('[payroll] my wage load failed', err)
    res.status(500).json({ error: 'my_wage_load_failed' })
  }
})

// GET /api/payroll/:month/grid — workers × days for the month.
// Materializes the month first, so a month nobody opened during the daily loop still assembles
// correctly rather than showing holes that look like attendance.
router.get('/:month/grid', requireAuth, async (req, res) => {
  if (!canHours(res)) { res.status(403).json({ error: 'forbidden' }); return }
  const orgId = res.locals.orgId as string
  const month = String(req.params.month)
  if (!MONTH_RE.test(month)) { res.status(400).json({ error: 'invalid_month' }); return }

  try {
    // Both catch-ups are driven on READ, for the same reason (see attendanceCalendar.ts and
    // leave.ts): a setInterval on Cloud Run loses a tick to an instance recycle, and neither a
    // missing attendance day nor a missing month's leave credit announces itself.
    await materializeMonth(orgId, month, res.locals.uid as string)
    await accrueThrough(orgId, res.locals.uid as string)
    const { first, last } = monthBounds(month)
    const workers = await enrolledWorkers(orgId)
    const [days, today, wageTypes, leaveTracking] = await Promise.all([
      AttendanceDay.find({ orgId, date: { $gte: first, $lte: last } })
        .sort({ userName: 1, date: 1 }).lean() as any,
      orgToday(orgId),
      // What a leave day is CALLED depends on how the worker is paid — a daily wager's leave of
      // either kind pays nothing, so it must never render as "Paid leave" (frontend
      // attendance/api.ts dispositionLabel). The grid holds a whole roster of mixed wage types, so
      // the label cannot be decided per-screen; it travels with the row.
      wageTypesForWorkers(orgId, workers.map(w => w.userId)),
      // Whether paid leave draws on a balance at all in this org. The grid has to know BEFORE the
      // user picks, so it can ask which balance — discovering it from a rejected save would mean
      // the supervisor picks twice.
      leaveTrackingEnabled(orgId),
    ])

    const byUser = new Map<string, any[]>()
    for (const d of days) byUser.set(d.userId, [...(byUser.get(d.userId) ?? []), d])

    const rows = workers.filter(w => employedInRange(w, first, last)).map(w => {
      const cells = (byUser.get(w.userId) ?? []).map(cell)
      return {
        userId: w.userId,
        userName: w.userName,
        wageType: wageTypes.get(w.userId) ?? 'monthly',
        joinedOn: w.joinedOn ?? null,
        leftOn: w.leftOn ?? null,
        cells,
        unresolved: cells.filter(c => c.disposition === null).length,
        pendingOt: cells.filter(c => otOpen(c.otStatus)).length,
      }
    })

    res.json({
      month, first, last, today,
      dates: eachDate(first, last),
      leaveTracking,
      rows,
      blockers: await openItems(orgId, month),
    })
  } catch (err) {
    console.error('[payroll] grid failed', err)
    res.status(500).json({ error: 'payroll_load_failed' })
  }
})

// POST /api/payroll/:month/bulk-disposition
//   { dates: ['YYYY-MM-DD'], userIds?: [uid], disposition, unauthorisedReason?, note? }
// Applies one disposition across a row (a worker's stretch of days) or a column (a day off for
// everyone). Only ever touches cells that are still UNSET — a bulk action must not silently
// overwrite a decision a supervisor already made, which would be invisible and unrecoverable at
// scale. Re-deciding an individual day stays a per-cell action.
router.post('/:month/bulk-disposition', requireAuth, async (req, res) => {
  if (!canHours(res)) { res.status(403).json({ error: 'forbidden' }); return }
  const orgId = res.locals.orgId as string
  const uid = res.locals.uid as string
  const byName = (res.locals.displayName as string) || ''
  const month = String(req.params.month)
  if (!MONTH_RE.test(month)) { res.status(400).json({ error: 'invalid_month' }); return }

  const disposition = req.body?.disposition
  const reason = req.body?.unauthorisedReason ?? null
  const leaveType = req.body?.leaveType ?? null
  if (!DISPOSITIONS.includes(disposition)) { res.status(400).json({ error: 'invalid_disposition' }); return }
  // Same rule as the single-day route (routes/attendance.ts): WFH is marked directly by plant manager / HR only.
  if (disposition === 'wfh' && !WFH_MARK_ROLES.some(r => hasRole(res, r))) {
    res.status(403).json({ error: 'wfh_mark_forbidden' }); return
  }
  if (disposition === 'unauthorised_leave') {
    if (!UNAUTHORISED_REASONS.includes(reason)) { res.status(400).json({ error: 'reason_required' }); return }
  } else if (reason) { res.status(400).json({ error: 'reason_not_allowed' }); return }
  if (leaveType !== null && !LEAVE_TYPES.includes(leaveType)) {
    res.status(400).json({ error: 'invalid_leave_type' }); return
  }
  if (leaveType && disposition !== 'approved_leave') {
    res.status(400).json({ error: 'leave_type_not_allowed' }); return
  }

  const dates = Array.isArray(req.body?.dates) ? req.body.dates.map(String) : []
  const userIds = Array.isArray(req.body?.userIds) ? req.body.userIds.map(String) : null
  if (!dates.length) { res.status(400).json({ error: 'dates_required' }); return }

  const { first, last } = monthBounds(month)
  if (dates.some((d: string) => d < first || d > last)) { res.status(400).json({ error: 'date_out_of_month' }); return }

  try {
    const note = typeof req.body?.note === 'string' ? req.body.note.trim().slice(0, 500) : ''
    const at = new Date()
    const filter: any = { orgId, date: { $in: dates }, disposition: null }
    if (userIds?.length) filter.userId = { $in: userIds }
    // Never the caller's own days, unless they are the plant manager (the same rule as routes/attendance.ts ownDay).
    // A column (a day off for everyone) still applies to everybody else.
    if (!hasRole(res, 'plant_manager')) {
      if (userIds?.length && userIds.every((u: string) => u === uid)) { res.status(403).json({ error: 'own_attendance' }); return }
      filter.userId = userIds?.length ? { $in: userIds.filter((u: string) => u !== uid) } : { $ne: uid }
    }

    // The days this will actually touch, read BEFORE the write. Paid leave debits a balance per
    // day (services/leave.ts) and updateMany does not say which rows it hit, so the set has to be
    // known first. Only ever days that are still undecided, so none of them can already carry a
    // debit to undo.
    const targets = await AttendanceDay.find(filter)
      .select('userId userName date').lean() as any[]

    const [wageTypes, tracking] = await Promise.all([
      wageTypesForWorkers(orgId, targets.map(d => d.userId)),
      leaveTrackingEnabled(orgId),
    ])

    // A DAILY worker has no holidays — a holiday is an ordinary working day for them (Shobhit,
    // 2026-09-07). Recording one would be a silent ZERO-PAY day: `holiday` is neither `present` nor
    // `approved_leave`, so it earns nothing, while the date still counts in their working-day
    // denominator. The picker no longer offers it, but a stale tab or a direct call still can, and
    // a state the pay model cannot express must not be reachable through the API either.
    if (disposition === 'holiday') {
      const dailyNames = [...new Set(targets
        .filter(d => (wageTypes.get(d.userId) ?? 'monthly') === 'daily')
        .map(d => d.userName || d.userId))]
      if (dailyNames.length) {
        res.status(400).json({ error: 'holiday_not_applicable_to_daily', workers: dailyNames.slice(0, 10) })
        return
      }
    }
    // WFH is a monthly-employee day: refused outright if the selection reaches a daily wager.
    if (disposition === 'wfh') {
      const dailyNames = [...new Set(targets
        .filter(d => (wageTypes.get(d.userId) ?? 'monthly') === 'daily')
        .map(d => d.userName || d.userId))]
      if (dailyNames.length) {
        res.status(400).json({ error: 'wfh_monthly_only', workers: dailyNames.slice(0, 10) })
        return
      }
    }

    // Leave BALANCES are a monthly-employee concept: a daily wager's paid leave earns them a day
    // (services/payroll.ts) but draws on no accrued balance.
    const monthlyTargets = tracking
      ? targets.filter(d => (wageTypes.get(d.userId) ?? 'monthly') !== 'daily')
      : []

    // Same rule as the single-day route: a monthly employee's paid leave has to say which balance
    // it comes from. Refused up front rather than silently recording untyped leave across a roster.
    if (disposition === 'approved_leave' && monthlyTargets.length && !leaveType) {
      res.status(400).json({ error: 'leave_type_required' }); return
    }
    const effectiveLeaveType: LeaveType | null =
      disposition === 'approved_leave' && monthlyTargets.length ? (leaveType as LeaveType | null) : null

    const r = await AttendanceDay.updateMany(filter, {
      $set: {
        disposition, unauthorisedReason: disposition === 'unauthorised_leave' ? reason : null,
        dispositionSource: 'human', dispositionNote: note,
        dispositionBy: uid, dispositionByName: byName, dispositionAt: at,
      },
      $push: {
        history: {
          event: 'dispositioned', by: uid, byName, at,
          note: [disposition, reason, effectiveLeaveType, note, '(bulk)'].filter(Boolean).join(' · '),
        },
      },
    })

    // A pending WFH claim on a day just marked WFH is granted by that mark, as on the single-day route — left
    // pending it would block month close with nothing on screen to clear it.
    if (disposition === 'wfh' && targets.length) {
      await AttendanceDay.updateMany(
        { _id: { $in: targets.map(d => d._id) }, 'wfhRequest.state': 'pending' },
        {
          $set: {
            'wfhRequest.state': 'approved', 'wfhRequest.by': uid, 'wfhRequest.byName': byName, 'wfhRequest.at': at,
            'wfhRequest.note': 'settled by marking the day wfh',
          },
          $push: { history: { event: 'wfh_approved', by: uid, byName, at, note: 'day marked wfh (bulk)' } },
        },
      )
    }

    // The leave type is stamped, and the balances moved, only for the monthly workers — a daily
    // wager's day stays untyped, which is what "leave draws on nothing for them" looks like in the
    // data.
    if (effectiveLeaveType && monthlyTargets.length) {
      await AttendanceDay.updateMany(
        { _id: { $in: monthlyTargets.map(d => d._id) } },
        { $set: { leaveType: effectiveLeaveType } },
      )
      for (const d of monthlyTargets) {
        await debitLeaveDay({ ...d, orgId }, effectiveLeaveType, uid)
      }
    }

    res.json({ updated: r.modifiedCount })
  } catch (err) {
    console.error('[payroll] bulk disposition failed', err)
    res.status(500).json({ error: 'disposition_failed' })
  }
})

// GET /api/payroll/:month/ot — every day with recorded overtime, unsettled first.
// Open to the MARKING roles, not just the approvers: the person who records overtime has to be able
// to see what happened to it (and a send-back is addressed to them). Carries no ₹.
router.get('/:month/ot', requireAuth, async (req, res) => {
  if (!canMarkOt(res)) { res.status(403).json({ error: 'forbidden' }); return }
  const orgId = res.locals.orgId as string
  const month = String(req.params.month)
  if (!MONTH_RE.test(month)) { res.status(400).json({ error: 'invalid_month' }); return }

  try {
    const { first, last } = monthBounds(month)
    const days = await AttendanceDay.find({
      orgId, date: { $gte: first, $lte: last }, otMinutes: { $gt: 0 },
    }).sort({ date: 1, userName: 1 }).lean() as any[]

    res.json({
      month,
      // Whether THIS caller may decide, so the screen shows the approve/send-back/reject controls to
      // an approver and a read-only queue to a marker. The server gate below is the real one.
      canApprove: canApproveOt(res),
      days: days.map(d => ({
        _id: String(d._id), userId: d.userId, userName: d.userName, date: d.date,
        // Per day: an approver may still be barred from THIS one (they marked it, or it's theirs).
        decideBlock: canApproveOt(res) ? otDecideBlock(res, d) : null,
        otMinutes: d.otMinutes, workedMinutes: d.workedMinutes,
        // The day's first punch-in and last punch-out, so an approver can see the shift behind the
        // minutes without opening the month grid. Absent on a typed-in day with no punches.
        firstInAt: d.firstInAt ?? null, lastOutAt: d.lastOutAt ?? null,
        otSource: d.otSource ?? 'auto',
        otStatus: otState(d),
        sendBackReason: d.otDecision?.sendBackReason ?? '',
        submittedByName: d.otDecision?.submittedByName ?? '',
        decision: d.otDecision?.at ? {
          action: d.otDecision.action ?? '', minutes: d.otDecision.minutes ?? 0,
          note: d.otDecision.note ?? '', byName: d.otDecision.byName ?? '', at: d.otDecision.at,
        } : null,
      })),
    })
  } catch (err) {
    console.error('[payroll] ot list failed', err)
    res.status(500).json({ error: 'payroll_load_failed' })
  }
})

// POST /api/payroll/ot/:id  { action: 'approve'|'send_back'|'reject', minutes?, note?, reason? }
//
// The decision half of the workflow, and the ONLY route that can settle overtime. Gated on
// OT_APPROVER_ROLES — a marker can put minutes in the queue (POST /attendance/day/:id/ot) but cannot
// sign them off, which is the separation the workflow exists for (a supervisor is both, so
// otDecideBlock stops them deciding what they marked).
//
//   approve   — terminal, paid. Partial-able: approve 60 of 90 recorded. Never more than recorded,
//               so this screen cannot invent pay.
//   send_back — NOT terminal. Returns the day to whoever marked it, with a required reason, and
//               keeps blocking close: it is neither paid nor dismissed.
//   reject    — terminal, pays nothing.
//
// Legacy `'approved'`/`'rejected'` action names are still accepted so a stale browser tab keeps
// working across the deploy.
router.post('/ot/:id', requireAuth, async (req, res) => {
  if (!canApproveOt(res)) { res.status(403).json({ error: 'forbidden' }); return }
  const orgId = res.locals.orgId as string
  const uid = res.locals.uid as string
  const byName = (res.locals.displayName as string) || ''

  const raw = String(req.body?.action ?? '')
  const action = raw === 'approved' ? 'approve' : raw === 'rejected' ? 'reject' : raw
  if (!['approve', 'send_back', 'reject'].includes(action)) { res.status(400).json({ error: 'invalid_action' }); return }

  try {
    const day = await AttendanceDay.findOne({ _id: req.params.id, orgId }).lean() as any
    if (!day) { res.status(404).json({ error: 'not_found' }); return }
    if (!(day.otMinutes > 0)) { res.status(400).json({ error: 'no_overtime' }); return }
    const block = otDecideBlock(res, day)
    if (block) { res.status(403).json({ error: block }); return }

    let minutes = 0
    if (action === 'approve') {
      minutes = req.body?.minutes == null ? day.otMinutes : Number(req.body.minutes)
      if (!Number.isFinite(minutes) || minutes < 0) { res.status(400).json({ error: 'invalid_minutes' }); return }
      if (minutes > day.otMinutes) { res.status(400).json({ error: 'minutes_exceed_recorded' }); return }
    }
    // A send-back with no reason is just a rejection the marker can't act on.
    const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim().slice(0, 500) : ''
    if (action === 'send_back' && !reason) { res.status(400).json({ error: 'reason_required' }); return }

    const note = typeof req.body?.note === 'string' ? req.body.note.trim().slice(0, 500) : ''
    const at = new Date()
    const state = action === 'approve' ? 'approved' : action === 'reject' ? 'rejected' : 'sent_back'

    // Atomic, condition-filtered on the day still being UNSETTLED (OT_UNSETTLED_OR) — the repo's own
    // rule ("Task state transitions use atomic findOneAndUpdate with condition filter", CLAUDE.md)
    // and the exact template routes/reimbursements.ts uses for its approve/reject/send-back routes.
    // The prior version was a blind `updateOne({_id, orgId}, ...)` with nothing pinning the prior
    // state: two approvers deciding at once (or a retried request landing after the day already
    // settled) could both "succeed" last-write-wins, firing BOTH outcome emails for the same day.
    // Now only the request that finds the day still unsettled can match; the loser gets 409 instead
    // of silently overwriting a decision someone already made.
    const updated = await AttendanceDay.findOneAndUpdate(
      { _id: day._id, orgId, otMinutes: { $gt: 0 }, $or: OT_UNSETTLED_OR },
      {
        $set: {
          otDecision: {
            state,
            // `action` is only ever set for the two TERMINAL outcomes. A sent-back day must not
            // carry one: `action` is what a pre-workflow row is read through (services/otApproval
            // otState), so leaving a stale 'approved' on a sent-back day would read as settled and
            // let the month close over it.
            action: state === 'sent_back' ? undefined : state,
            minutes, note,
            sendBackReason: state === 'sent_back' ? reason : '',
            // Carried forward so a send-back still knows who to return the day to after the
            // decision overwrites the subdocument.
            submittedBy: day.otDecision?.submittedBy,
            submittedByName: day.otDecision?.submittedByName ?? '',
            submittedAt: day.otDecision?.submittedAt,
            by: uid, byName, at,
          },
        },
        $push: {
          history: {
            event: state === 'approved' ? 'ot_approved' : state === 'rejected' ? 'ot_rejected' : 'ot_sent_back',
            by: uid, byName, at,
            note: [state === 'approved' ? `${minutes} min` : state, reason, note].filter(Boolean).join(' · '),
          },
        },
      },
      { new: true },
    ).lean() as any
    if (!updated) { res.status(409).json({ error: 'not_decidable' }); return }

    void notifyOtEvent(orgId, updated, state === 'approved' ? 'approved' : state === 'rejected' ? 'rejected' : 'sent_back')
    res.json({ ok: true, otStatus: state })
  } catch (err) {
    console.error('[payroll] ot decision failed', err)
    res.status(500).json({ error: 'ot_decision_failed' })
  }
})

// ── payout: preview, close, reopen ───────────────────────────────────────────

// GET /api/payroll/:month — the payout sheet.
// Returns the FROZEN month if it has been closed, otherwise a live preview plus what still blocks
// closing. The two are deliberately the same shape so the sheet renders identically either way.
router.get('/:month', requireAuth, async (req, res) => {
  if (!canMoney(res)) { res.status(403).json({ error: 'forbidden' }); return }
  const orgId = res.locals.orgId as string
  const month = String(req.params.month)
  if (!MONTH_RE.test(month)) { res.status(400).json({ error: 'invalid_month' }); return }

  try {
    const closed = await PayrollMonth.findOne({ orgId, month }).lean() as any
    if (closed) {
      res.json({
        month, status: 'closed',
        lines: closed.lines, policy: closed.policySnapshot, totals: closed.totals,
        closedByName: closed.closedByName ?? '', closedAt: closed.closedAt,
        blockers: null, outstanding: {}, due: {},
      })
      return
    }

    await materializeMonth(orgId, month, res.locals.uid as string)
    const [computation, blockers, outstanding, due] = await Promise.all([
      computeMonth(orgId, month),
      openItems(orgId, month),
      outstandingByWorker(orgId),
      dueByWorker(orgId, month),
    ])
    res.json({
      month, status: 'open',
      lines: computation.lines.map(l => ({ ...l, advanceRecovered: 0 })),
      policy: computation.policy,
      totals: { ...computation.totals, advanceRecovered: 0 },
      blockers,
      canClose: !hasBlockers(blockers),
      outstanding: Object.fromEntries(outstanding),
      // What each worker's advance plans say to recover this month — pre-filled on the sheet, still editable.
      due: Object.fromEntries(due),
    })
  } catch (err) {
    console.error('[payroll] payout load failed', err)
    res.status(500).json({ error: 'payroll_load_failed' })
  }
})

// POST /api/payroll/:month/close  { recoveries?: [{ userId, amount }] }
// Freezes the month: computes the lines, applies advance recoveries, snapshots the policy, locks.
//
// Refuses while ANYTHING is outstanding. That strictness is the point — a month closed over
// unresolved days is a month where somebody's absence silently became a paid day, and the freeze
// makes it permanent.
router.post('/:month/close', requireAuth, async (req, res) => {
  if (!canMoney(res)) { res.status(403).json({ error: 'forbidden' }); return }
  const orgId = res.locals.orgId as string
  const uid = res.locals.uid as string
  const byName = (res.locals.displayName as string) || ''
  const month = String(req.params.month)
  if (!MONTH_RE.test(month)) { res.status(400).json({ error: 'invalid_month' }); return }

  try {
    if (await PayrollMonth.findOne({ orgId, month }).select('_id').lean()) {
      res.status(409).json({ error: 'already_closed' }); return
    }
    // A month cannot be closed before it is over — half a month of missing days would freeze as
    // absences nobody had the chance to explain.
    const today = await orgToday(orgId)
    if (month >= today.slice(0, 7)) { res.status(400).json({ error: 'month_not_over' }); return }

    await materializeMonth(orgId, month, uid)
    const blockers = await openItems(orgId, month)
    if (hasBlockers(blockers)) { res.status(409).json({ error: 'month_has_blockers', blockers }); return }

    const computation = await computeMonth(orgId, month)
    const outstanding = await outstandingByWorker(orgId)

    // Validate every requested recovery BEFORE writing anything: against what the worker still owes,
    // and against their net pay. A recovery that produced a negative payslip would mean the mill
    // taking back money the worker never received this month.
    const raw = Array.isArray(req.body?.recoveries) ? req.body.recoveries : []
    const requests: { userId: string; amount: number }[] = []
    for (const r of raw) {
      const userId = String(r?.userId ?? '')
      const amount = Number(r?.amount)
      if (!userId || !Number.isFinite(amount) || amount <= 0) continue
      const line = computation.lines.find(l => l.userId === userId)
      if (!line) { res.status(400).json({ error: 'recovery_unknown_worker', userId }); return }
      if (amount > (outstanding.get(userId) ?? 0)) {
        res.status(400).json({ error: 'recovery_exceeds_outstanding', userId }); return
      }
      if (amount > line.netPayable) {
        res.status(400).json({ error: 'recovery_exceeds_net_pay', userId }); return
      }
      requests.push({ userId, amount })
    }

    const doc = await PayrollMonth.create({
      orgId, month, status: 'closed',
      lines: computation.lines.map(l => ({ ...l, advanceRecovered: 0 })),
      policySnapshot: computation.policy,
      totals: { ...computation.totals, advanceRecovered: 0 },
      closedBy: uid, closedByName: byName, closedAt: new Date(),
      history: [{ event: 'closed', by: uid, byName, at: new Date(), note: '' }],
      isTest: false, createdBy: uid,
    })

    const applied = await applyRecoveries(orgId, month, doc._id, requests, { uid, name: byName })
    if (applied.size) {
      // Fold the recoveries into the frozen lines so the stored sheet is what was actually paid.
      const lines = doc.lines.map((l: any) => {
        const rec = applied.get(l.userId) ?? 0
        return { ...l.toObject(), advanceRecovered: rec, netPayable: Math.round(l.netPayable - rec) }
      })
      doc.set('lines', lines)
      doc.set('totals', {
        ...computation.totals,
        advanceRecovered: [...applied.values()].reduce((s, v) => s + v, 0),
        netPayable: lines.reduce((s: number, l: any) => s + l.netPayable, 0),
      })
      await doc.save()
    }

    res.status(201).json({ month, status: 'closed', lines: doc.lines, totals: doc.totals, policy: doc.policySnapshot })
  } catch (err: any) {
    // The unique index on (orgId, month) is what makes a double-clicked close safe.
    if (err?.code === 11000) { res.status(409).json({ error: 'already_closed' }); return }
    console.error('[payroll] close failed', err)
    res.status(500).json({ error: 'close_failed' })
  }
})

// POST /api/payroll/:month/reopen  { note }
// plant_manager only, and audited. Reverses the advance recoveries the close applied — without that
// the money stays recovered while the payslip that recovered it no longer exists.
router.post('/:month/reopen', requireAuth, async (req, res) => {
  if (!canReopen(res)) { res.status(403).json({ error: 'forbidden' }); return }
  const orgId = res.locals.orgId as string
  const month = String(req.params.month)
  if (!MONTH_RE.test(month)) { res.status(400).json({ error: 'invalid_month' }); return }

  try {
    const doc = await PayrollMonth.findOne({ orgId, month })
    if (!doc) { res.status(404).json({ error: 'not_found' }); return }
    if (doc.postedEntryIds?.length) {
      // Posting isn't switched on yet; when it is, this must reverse the ledger entries too rather
      // than leave a closed month's postings behind a month that no longer exists.
      res.status(409).json({ error: 'reopen_blocked_posted' }); return
    }
    const note = typeof req.body?.note === 'string' ? req.body.note.trim().slice(0, 500) : ''
    const reversed = await reverseRecoveries(orgId, doc._id)
    await PayrollMonth.deleteOne({ _id: doc._id })
    console.log(`[payroll] ${orgId} ${month} reopened by ${res.locals.uid}; ₹${reversed} of advance recovery reversed`)
    res.json({ ok: true, advanceRecoveryReversed: reversed, note })
  } catch (err) {
    console.error('[payroll] reopen failed', err)
    res.status(500).json({ error: 'reopen_failed' })
  }
})

// ── advances ─────────────────────────────────────────────────────────────────

// GET /api/payroll/advances — outstanding first, then recently cleared. Voided ones are left out.
router.get('/advances/list', requireAuth, async (_req, res) => {
  if (!canMoney(res)) { res.status(403).json({ error: 'forbidden' }); return }
  try {
    const orgId = res.locals.orgId as string
    const today = await orgToday(orgId)
    const advances = await WorkerAdvance.find({ orgId, status: { $ne: 'void' } })
      .sort({ status: 1, paidOn: -1 }).limit(300).lean() as any[]
    res.json({
      advances: advances.map(a => ({
        _id: String(a._id), userId: a.userId, userName: a.userName,
        amount: a.amount, outstanding: a.outstanding, status: a.status,
        paidOn: a.paidOn, paidVia: a.paidVia, note: a.note ?? '',
        installments: a.installments ?? 1, startMonth: a.startMonth ?? null,
        schedule: advanceSchedule(a),
        dueThisMonth: advanceDueIn(a, today.slice(0, 7)),
        recoveries: (a.recoveries ?? []).map((r: any) => ({ month: r.month, amount: r.amount, at: r.at })),
        history: (a.history ?? []).map((h: any) => ({ action: h.action, changes: h.changes, byName: h.byName, at: h.at })),
      })),
    })
  } catch (err) {
    console.error('[payroll] advances list failed', err)
    res.status(500).json({ error: 'payroll_load_failed' })
  }
})

const PAID_VIA = ['cash', 'bank', 'upi', 'card', 'other']
const istMonthOf = (d: Date) => new Date(d.getTime() + 5.5 * 3600 * 1000).toISOString().slice(0, 7)
// Recovery plan from a request body: 1–24 equal parts from a 'YYYY-MM'. Returns null on a bad value.
function planFrom(body: any, fallbackStart: string): { installments: number; startMonth: string } | null {
  const installments = body?.installments == null || body.installments === '' ? 1 : Number(body.installments)
  if (!Number.isInteger(installments) || installments < 1 || installments > 24) return null
  const startMonth = body?.startMonth ? String(body.startMonth) : fallbackStart
  if (!MONTH_RE.test(startMonth)) return null
  return { installments, startMonth }
}
const inr = (n: number) => `₹${Math.round(n).toLocaleString('en-IN')}`

// POST /api/payroll/advances  { userId, amount, paidOn, paidVia?, note?, installments?, startMonth? }
// The plan defaults to one part, recovered from the salary of the month it was paid in.
router.post('/advances', requireAuth, async (req, res) => {
  if (!canMoney(res)) { res.status(403).json({ error: 'forbidden' }); return }
  const orgId = res.locals.orgId as string
  try {
    const userId = String(req.body?.userId ?? '')
    const amount = Number(req.body?.amount)
    if (!userId || !Number.isFinite(amount) || amount <= 0) { res.status(400).json({ error: 'advance_invalid' }); return }
    const paidOn = new Date(req.body?.paidOn ?? Date.now())
    if (isNaN(paidOn.getTime())) { res.status(400).json({ error: 'advance_invalid' }); return }
    const paidVia = PAID_VIA.includes(req.body?.paidVia) ? req.body.paidVia : 'cash'
    const plan = planFrom(req.body, istMonthOf(paidOn))
    if (!plan) { res.status(400).json({ error: 'advance_plan_invalid' }); return }

    const worker = await User.findOne({ orgId, firebaseUid: userId }).select('displayName').lean() as any
    if (!worker) { res.status(400).json({ error: 'unknown_worker' }); return }

    const doc = await WorkerAdvance.create({
      orgId, userId, userName: worker.displayName,
      amount, outstanding: amount, status: 'outstanding',
      paidOn, paidVia, ...plan,
      note: typeof req.body?.note === 'string' ? req.body.note.trim().slice(0, 500) : '',
      isTest: false, createdBy: res.locals.uid,
    })
    res.status(201).json({ _id: String(doc._id), outstanding: doc.outstanding })
  } catch (err) {
    console.error('[payroll] advance create failed', err)
    res.status(400).json({ error: 'advance_create_failed' })
  }
})

// PATCH /api/payroll/advances/:id  { amount?, paidOn?, paidVia?, note?, installments?, startMonth?, userId? }
// Correct an advance recorded wrongly. What has already been recovered stands: the amount can't drop
// below it, and the worker can only change while nothing has been recovered (that money came out of
// someone's closed payslip). Every change is written to the advance's history.
router.patch('/advances/:id', requireAuth, async (req, res) => {
  if (!canMoney(res)) { res.status(403).json({ error: 'forbidden' }); return }
  const orgId = res.locals.orgId as string
  if (!/^[0-9a-f]{24}$/i.test(String(req.params.id))) { res.status(404).json({ error: 'not_found' }); return }
  try {
    const adv = await WorkerAdvance.findOne({ _id: req.params.id, orgId }) as any
    if (!adv || adv.status === 'void') { res.status(404).json({ error: 'not_found' }); return }
    const b = req.body ?? {}
    const recovered = (adv.recoveries ?? []).reduce((s: number, r: any) => s + (Number(r.amount) || 0), 0)
    const changes: string[] = []

    if (b.userId != null && String(b.userId) !== adv.userId) {
      if (recovered > 0) { res.status(409).json({ error: 'advance_has_recoveries' }); return }
      const w = await User.findOne({ orgId, firebaseUid: String(b.userId) }).select('displayName').lean() as any
      if (!w) { res.status(400).json({ error: 'unknown_worker' }); return }
      changes.push(`worker ${adv.userName} → ${w.displayName}`)
      adv.userId = String(b.userId); adv.userName = w.displayName
    }
    if (b.amount != null) {
      const amount = Number(b.amount)
      if (!Number.isFinite(amount) || amount <= 0) { res.status(400).json({ error: 'advance_invalid' }); return }
      if (amount < recovered) { res.status(409).json({ error: 'amount_below_recovered', recovered }); return }
      if (amount !== adv.amount) changes.push(`amount ${inr(adv.amount)} → ${inr(amount)}`)
      adv.amount = amount
    }
    if (b.paidOn != null) {
      const d = new Date(b.paidOn)
      if (isNaN(d.getTime())) { res.status(400).json({ error: 'advance_invalid' }); return }
      const was = new Date(adv.paidOn).toISOString().slice(0, 10), now = d.toISOString().slice(0, 10)
      if (was !== now) changes.push(`paid on ${was} → ${now}`)
      adv.paidOn = d
    }
    if (b.paidVia != null) {
      if (!PAID_VIA.includes(b.paidVia)) { res.status(400).json({ error: 'advance_invalid' }); return }
      if (b.paidVia !== adv.paidVia) changes.push(`via ${adv.paidVia} → ${b.paidVia}`)
      adv.paidVia = b.paidVia
    }
    if (typeof b.note === 'string') {
      const note = b.note.trim().slice(0, 500)
      if (note !== (adv.note ?? '')) changes.push('note changed')
      adv.note = note
    }
    if (b.installments != null || b.startMonth != null) {
      const plan = planFrom({ installments: b.installments ?? adv.installments, startMonth: b.startMonth ?? adv.startMonth }, istMonthOf(adv.paidOn))
      if (!plan) { res.status(400).json({ error: 'advance_plan_invalid' }); return }
      if (plan.installments !== adv.installments || plan.startMonth !== adv.startMonth) {
        changes.push(`plan ${adv.startMonth ? `${adv.installments} month${adv.installments === 1 ? '' : 's'} from ${adv.startMonth}` : 'none'} → ${plan.installments} month${plan.installments === 1 ? '' : 's'} from ${plan.startMonth}`)
      }
      adv.installments = plan.installments; adv.startMonth = plan.startMonth
    }
    if (!changes.length) { res.json({ ok: true, changed: false }); return }

    adv.outstanding = Math.round((adv.amount - recovered) * 100) / 100
    adv.status = adv.outstanding > 0 ? 'outstanding' : 'cleared'
    adv.history.push({ action: 'edited', changes: changes.join('; '), by: res.locals.uid, byName: res.locals.displayName || '', at: new Date() })
    await adv.save()
    res.json({ ok: true, changed: true, outstanding: adv.outstanding })
  } catch (err) {
    console.error('[payroll] advance edit failed', err)
    res.status(400).json({ error: 'advance_edit_failed' })
  }
})

// POST /api/payroll/advances/:id/void  { reason } — remove an advance recorded by mistake. Only while
// nothing has been recovered: a recovery is money taken from a closed payslip, so an advance that has
// one is corrected by editing it (or by reopening that month), never erased.
router.post('/advances/:id/void', requireAuth, async (req, res) => {
  if (!canMoney(res)) { res.status(403).json({ error: 'forbidden' }); return }
  const orgId = res.locals.orgId as string
  const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim().slice(0, 300) : ''
  if (!reason) { res.status(400).json({ error: 'reason_required' }); return }
  if (!/^[0-9a-f]{24}$/i.test(String(req.params.id))) { res.status(404).json({ error: 'not_found' }); return }
  try {
    const byName = res.locals.displayName || ''
    const done = await WorkerAdvance.findOneAndUpdate(
      { _id: req.params.id, orgId, status: { $ne: 'void' }, 'recoveries.0': { $exists: false } },
      { $set: { status: 'void', outstanding: 0, voidReason: reason, voidedBy: res.locals.uid, voidedByName: byName, voidedAt: new Date() },
        $push: { history: { action: 'voided', changes: reason, by: res.locals.uid, byName, at: new Date() } } },
    )
    if (!done) {
      const exists = await WorkerAdvance.exists({ _id: req.params.id, orgId, status: { $ne: 'void' } })
      res.status(exists ? 409 : 404).json({ error: exists ? 'advance_has_recoveries' : 'not_found' }); return
    }
    res.json({ ok: true })
  } catch (err) {
    console.error('[payroll] advance void failed', err)
    res.status(400).json({ error: 'advance_void_failed' })
  }
})

export default router
