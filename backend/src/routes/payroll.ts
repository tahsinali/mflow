import { Router, Response } from 'express'
import AttendanceDay, { DISPOSITIONS, UNAUTHORISED_REASONS } from '../models/AttendanceDay'
import PayrollMonth from '../models/PayrollMonth'
import WorkerAdvance from '../models/WorkerAdvance'
import User from '../models/User'
import { requireAuth, hasRole, hasMoneyAccess } from '../middleware/auth'
import { materializeMonth, enrolledWorkers, eachDate, orgToday } from '../services/attendanceCalendar'
import { monthBounds, openItems, hasBlockers, computeMonth, outstandingByWorker, applyRecoveries, reverseRecoveries, employedInRange } from '../services/payroll'

// Payroll: the ops-manager surface over the supervisor's daily work.
//
// Division of labour (design decision 5): the SUPERVISOR clears the daily queue — they know who was
// on the floor. The OPS MANAGER owns the month: reviewing what was dispositioned, approving
// overtime, and closing. Nothing here re-does the daily work; if this screen opens to a wall of
// unresolved cells, the daily loop isn't being run and that is the thing to fix.

const router = Router()

// Two distinct surfaces here, and the split is the whole access model (revised 2026-08-06):
//
//   HOURS  — the month grid: who worked which days. Carries no ₹ at all. Gated on the explicit
//            `attendance_manager` role: gating on ops_manager handed this to six people, most of
//            whom hold that role for unrelated reasons and never look at attendance.
//   MONEY  — the payout sheet, month close, advances. Every one of these either shows or produces a
//            wage figure, so it is the org's standard money surface (`hasMoneyAccess` =
//            plant_manager | accountant) and NOT ops. Closing IS producing the payout, which is why
//            it sits on the money side.
//
// Keep anything that renders a rupee behind `canMoney`. If a new route on the hours side ever needs
// to show an amount, it belongs on the money side instead — do not widen `canHours`.
const HOURS_ROLES = ['attendance_manager']
const canHours = (res: Response) => HOURS_ROLES.some(r => hasRole(res, r))

// Deliberately the shared helper rather than a payroll-specific list: payroll is ₹ like every other
// money surface in the app, and diverging here is how one screen quietly ends up with its own rules.
const canMoney = (res: Response) => hasMoneyAccess(res)

// Reopen is the exception — it deletes a closed month and reverses its advance recoveries, so it
// stays with the plant manager. Reading and producing a payout is bookkeeping; destroying one that
// has been paid against is not.
const canReopen = (res: Response) => hasRole(res, 'plant_manager')

// Overtime is approved by whoever confirms the attendance it came from, so this matches
// REVIEW_ROLES in routes/attendance.ts rather than the money set.
const OT_ROLES = ['attendance_manager']
const canOt = (res: Response) => OT_ROLES.some(r => hasRole(res, r))

const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/

const otStatus = (d: any): 'none' | 'pending' | 'approved' | 'rejected' => {
  if (!(d.otMinutes > 0)) return 'none'
  if (!d.otDecision?.at) return 'pending'
  return d.otDecision.action
}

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
  otStatus: otStatus(d),
  otApprovedMinutes: d.otDecision?.action === 'approved' ? (d.otDecision.minutes ?? 0) : 0,
  reviewState: d.reviewState,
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
    await materializeMonth(orgId, month, res.locals.uid as string)
    const { first, last } = monthBounds(month)
    const [workers, days, today] = await Promise.all([
      enrolledWorkers(orgId),
      AttendanceDay.find({ orgId, date: { $gte: first, $lte: last } })
        .sort({ userName: 1, date: 1 }).lean() as any,
      orgToday(orgId),
    ])

    const byUser = new Map<string, any[]>()
    for (const d of days) byUser.set(d.userId, [...(byUser.get(d.userId) ?? []), d])

    const rows = workers.filter(w => employedInRange(w, first, last)).map(w => {
      const cells = (byUser.get(w.userId) ?? []).map(cell)
      return {
        userId: w.userId,
        userName: w.userName,
        joinedOn: w.joinedOn ?? null,
        leftOn: w.leftOn ?? null,
        cells,
        unresolved: cells.filter(c => c.disposition === null).length,
        pendingOt: cells.filter(c => c.otStatus === 'pending').length,
      }
    })

    res.json({
      month, first, last, today,
      dates: eachDate(first, last),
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
  if (!DISPOSITIONS.includes(disposition)) { res.status(400).json({ error: 'invalid_disposition' }); return }
  if (disposition === 'unauthorised_leave') {
    if (!UNAUTHORISED_REASONS.includes(reason)) { res.status(400).json({ error: 'reason_required' }); return }
  } else if (reason) { res.status(400).json({ error: 'reason_not_allowed' }); return }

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

    const r = await AttendanceDay.updateMany(filter, {
      $set: {
        disposition, unauthorisedReason: disposition === 'unauthorised_leave' ? reason : null,
        dispositionSource: 'human', dispositionNote: note,
        dispositionBy: uid, dispositionByName: byName, dispositionAt: at,
      },
      $push: {
        history: {
          event: 'dispositioned', by: uid, byName, at,
          note: [disposition, reason, note, '(bulk)'].filter(Boolean).join(' · '),
        },
      },
    })
    res.json({ updated: r.modifiedCount })
  } catch (err) {
    console.error('[payroll] bulk disposition failed', err)
    res.status(500).json({ error: 'disposition_failed' })
  }
})

// GET /api/payroll/:month/ot — every day with recorded overtime, pending first.
router.get('/:month/ot', requireAuth, async (req, res) => {
  if (!canOt(res)) { res.status(403).json({ error: 'forbidden' }); return }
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
      days: days.map(d => ({
        _id: String(d._id), userId: d.userId, userName: d.userName, date: d.date,
        otMinutes: d.otMinutes, workedMinutes: d.workedMinutes,
        otStatus: otStatus(d),
        decision: d.otDecision?.at ? {
          action: d.otDecision.action, minutes: d.otDecision.minutes ?? 0,
          note: d.otDecision.note ?? '', byName: d.otDecision.byName ?? '', at: d.otDecision.at,
        } : null,
      })),
    })
  } catch (err) {
    console.error('[payroll] ot list failed', err)
    res.status(500).json({ error: 'payroll_load_failed' })
  }
})

// POST /api/payroll/ot/:id  { action: 'approved'|'rejected', minutes?, note? }
// `minutes` allows partial approval (approve 60 of 90 recorded). Capped at what was actually
// recorded — approving more overtime than the punches show would let the approval screen invent pay.
router.post('/ot/:id', requireAuth, async (req, res) => {
  if (!canOt(res)) { res.status(403).json({ error: 'forbidden' }); return }
  const orgId = res.locals.orgId as string
  const uid = res.locals.uid as string
  const byName = (res.locals.displayName as string) || ''
  const action = req.body?.action
  if (action !== 'approved' && action !== 'rejected') { res.status(400).json({ error: 'invalid_action' }); return }

  try {
    const day = await AttendanceDay.findOne({ _id: req.params.id, orgId }).lean() as any
    if (!day) { res.status(404).json({ error: 'not_found' }); return }
    if (!(day.otMinutes > 0)) { res.status(400).json({ error: 'no_overtime' }); return }

    let minutes = 0
    if (action === 'approved') {
      minutes = req.body?.minutes == null ? day.otMinutes : Number(req.body.minutes)
      if (!Number.isFinite(minutes) || minutes < 0) { res.status(400).json({ error: 'invalid_minutes' }); return }
      if (minutes > day.otMinutes) { res.status(400).json({ error: 'minutes_exceed_recorded' }); return }
    }
    const note = typeof req.body?.note === 'string' ? req.body.note.trim().slice(0, 500) : ''
    const at = new Date()

    await AttendanceDay.updateOne(
      { _id: day._id, orgId },
      {
        $set: { otDecision: { action, minutes, note, by: uid, byName, at } },
        $push: {
          history: {
            event: action === 'approved' ? 'ot_approved' : 'ot_rejected',
            by: uid, byName, at,
            note: [action === 'approved' ? `${minutes} min` : 'rejected', note].filter(Boolean).join(' · '),
          },
        },
      },
    )
    res.json({ ok: true })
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
        blockers: null, outstanding: {},
      })
      return
    }

    await materializeMonth(orgId, month, res.locals.uid as string)
    const [computation, blockers, outstanding] = await Promise.all([
      computeMonth(orgId, month),
      openItems(orgId, month),
      outstandingByWorker(orgId),
    ])
    res.json({
      month, status: 'open',
      lines: computation.lines.map(l => ({ ...l, advanceRecovered: 0 })),
      policy: computation.policy,
      totals: { ...computation.totals, advanceRecovered: 0 },
      blockers,
      canClose: !hasBlockers(blockers),
      outstanding: Object.fromEntries(outstanding),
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

// GET /api/payroll/advances — outstanding first, then recently cleared.
router.get('/advances/list', requireAuth, async (_req, res) => {
  if (!canMoney(res)) { res.status(403).json({ error: 'forbidden' }); return }
  try {
    const advances = await WorkerAdvance.find({ orgId: res.locals.orgId })
      .sort({ status: 1, paidOn: -1 }).limit(300).lean() as any[]
    res.json({
      advances: advances.map(a => ({
        _id: String(a._id), userId: a.userId, userName: a.userName,
        amount: a.amount, outstanding: a.outstanding, status: a.status,
        paidOn: a.paidOn, paidVia: a.paidVia, note: a.note ?? '',
        recoveries: (a.recoveries ?? []).map((r: any) => ({ month: r.month, amount: r.amount, at: r.at })),
      })),
    })
  } catch (err) {
    console.error('[payroll] advances list failed', err)
    res.status(500).json({ error: 'payroll_load_failed' })
  }
})

// POST /api/payroll/advances  { userId, amount, paidOn, paidVia?, note? }
router.post('/advances', requireAuth, async (req, res) => {
  if (!canMoney(res)) { res.status(403).json({ error: 'forbidden' }); return }
  const orgId = res.locals.orgId as string
  try {
    const userId = String(req.body?.userId ?? '')
    const amount = Number(req.body?.amount)
    if (!userId || !Number.isFinite(amount) || amount <= 0) { res.status(400).json({ error: 'advance_invalid' }); return }
    const paidOn = new Date(req.body?.paidOn ?? Date.now())
    if (isNaN(paidOn.getTime())) { res.status(400).json({ error: 'advance_invalid' }); return }
    const paidVia = ['cash', 'bank', 'upi', 'card', 'other'].includes(req.body?.paidVia) ? req.body.paidVia : 'cash'

    const worker = await User.findOne({ orgId, firebaseUid: userId }).select('displayName').lean() as any
    if (!worker) { res.status(400).json({ error: 'unknown_worker' }); return }

    const doc = await WorkerAdvance.create({
      orgId, userId, userName: worker.displayName,
      amount, outstanding: amount, status: 'outstanding',
      paidOn, paidVia,
      note: typeof req.body?.note === 'string' ? req.body.note.trim().slice(0, 500) : '',
      isTest: false, createdBy: res.locals.uid,
    })
    res.status(201).json({ _id: String(doc._id), outstanding: doc.outstanding })
  } catch (err) {
    console.error('[payroll] advance create failed', err)
    res.status(400).json({ error: 'advance_create_failed' })
  }
})

export default router
