import { Router, Response } from 'express'
import mongoose from 'mongoose'
import AttendancePunch from '../models/AttendancePunch'
import AttendanceDay from '../models/AttendanceDay'
import User from '../models/User'
import { requireAuth, hasRole } from '../middleware/auth'
import { attendanceSettings, classifyLocation, punchDecision, localDateKey, recomputeAround, recomputeDay, openSessionStaleAfterMs } from '../services/attendance'
import {
  materializeQueueWindow, orgToday, shiftDate, eachDate, calendarSettings, offDaysForMonth,
  isNonWorkingDay, QUEUE_LOOKBACK_DAYS,
} from '../services/attendanceCalendar'
import { DISPOSITIONS, UNAUTHORISED_REASONS } from '../models/AttendanceDay'
import { otState, otEligible, submitOt } from '../services/otApproval'
import { ATTENDANCE_MANAGEMENT_ROLES, LEAVE_APPROVAL_ROLES, WFH_MARK_ROLES } from '../services/roles'
import { wageTypesForWorkers } from '../services/wages'
import {
  debitLeaveDay, clearLeaveDay, leaveTrackingEnabled, trackingFromPolicy, balancesFor,
  LEAVE_TYPES, type LeaveType, leavePolicy,
} from '../services/leave'
import { notifyLeaveRequest } from '../services/leaveRequestNotify'
import PayrollMonth from '../models/PayrollMonth'
import { enrolledWorkers, employedOn } from '../services/attendanceCalendar'

// Geo-fenced attendance. Punching is open to every authenticated user (everyone on the floor has
// to be able to mark themselves in). Reviewing/confirming attendance is management work, open to
// every manager role + supervisor (services/roles.ts ATTENDANCE_MANAGEMENT_ROLES) — this used to
// be gated on a dedicated `attendance_manager` role (retired 2026-08-18) now that a real `hr` role
// exists and HR-Ops's actual wage/bank surfaces are gated separately and narrower.
//
// The governing rule of this file: a punch is NEVER rejected for where the worker is or isn't.
// Location classifies the punch and anything odd becomes a review item. The only 4xx a punching
// worker can see is a malformed request or an expired token.

const router = Router()

const canReview = (res: Response) => ATTENDANCE_MANAGEMENT_ROLES.some(r => hasRole(res, r))

// Nobody signs off their own attendance except the plant manager (Shobhit 2026-12-22: a supervisor had been marking
// himself present after the fact). Covers every write a reviewer makes to a day — resolving, dispositioning,
// hand-marking punches, recording OT, deciding WFH or leave. A worker's own punches and requests are untouched.
const ownDay = (res: Response, userId: string | undefined) => userId === res.locals.uid && !hasRole(res, 'plant_manager')

// Recording overtime shares the same audience as confirming attendance, and is narrower than
// APPROVING it: "HR, a supervisor, or a manager can also mark or adjust OT" (design §4). It
// carries no ₹ and authorises nothing — the approval gate (HR_WAGES_ROLES, routes/payroll.ts) is
// separate and smaller, which is the entire point of the workflow.
const canMarkOt = (res: Response) => ATTENDANCE_MANAGEMENT_ROLES.some(r => hasRole(res, r))

// A big touch target on a phone gets double-tapped. Two punches of the same type seconds apart are
// one intent, so the second is answered with the first rather than creating a phantom session.
const DEDUPE_WINDOW_MS = 60_000

const serializePunch = (p: any) => ({
  _id: String(p._id),
  type: p.type,
  at: p.at,
  verdict: p.verdict,
  distanceM: p.distanceM ?? null,
  accuracyM: p.accuracyM ?? null,
  source: p.source,
  note: p.note ?? '',
})

const serializeDay = (d: any) => ({
  _id: String(d._id),
  userId: d.userId,
  userName: d.userName,
  date: d.date,
  firstInAt: d.firstInAt ?? null,
  lastOutAt: d.lastOutAt ?? null,
  workedMinutes: d.workedMinutes ?? 0,
  otMinutes: d.otMinutes ?? 0,
  otSource: d.otSource ?? 'auto',
  otStatus: otState(d),
  otApprovedMinutes: otState(d) === 'approved' ? (d.otDecision?.minutes ?? 0) : 0,
  otSendBackReason: d.otDecision?.sendBackReason ?? '',
  status: d.status,
  // The pay classification — null means nobody has decided yet, which is what the daily queue is.
  disposition: d.disposition ?? null,
  unauthorisedReason: d.unauthorisedReason ?? null,
  // Which balance a paid-leave day came out of. Null on a day recorded before leave balances
  // existed, which debits nothing — see AttendanceDay.leaveType.
  leaveType: d.leaveType ?? null,
  dispositionSource: d.dispositionSource ?? 'auto',
  dispositionNote: d.dispositionNote ?? '',
  dispositionByName: d.dispositionByName ?? '',
  dispositionAt: d.dispositionAt ?? null,
  exceptions: (d.exceptions ?? []).map((e: any) => ({ code: e.code, detail: e.detail })),
  reviewState: d.reviewState,
  resolution: d.resolution?.at ? {
    action: d.resolution.action, note: d.resolution.note ?? '',
    byName: d.resolution.byName ?? '', at: d.resolution.at,
  } : null,
  history: (d.history ?? []).map((h: any) => ({ event: h.event, byName: h.byName, at: h.at, note: h.note })),
  // Null when nobody has ever claimed this day as WFH — the overwhelmingly common case, so the
  // whole sub-document is collapsed away rather than shipping four empty fields on every day.
  wfhRequest: d.wfhRequest?.state ? {
    state: d.wfhRequest.state,
    reason: d.wfhRequest.reason ?? '',
    submittedByName: d.wfhRequest.submittedByName ?? '',
    submittedAt: d.wfhRequest.submittedAt ?? null,
    byName: d.wfhRequest.byName ?? '',
    at: d.wfhRequest.at ?? null,
    note: d.wfhRequest.note ?? '',
  } : null,
  // Same collapse-when-absent rule as wfhRequest: null unless somebody has actually applied for
  // this day as leave.
  leaveRequest: d.leaveRequest?.state ? {
    state: d.leaveRequest.state,
    type: d.leaveRequest.type ?? null,
    reason: d.leaveRequest.reason ?? '',
    groupId: d.leaveRequest.groupId ?? '',
    submittedByName: d.leaveRequest.submittedByName ?? '',
    submittedAt: d.leaveRequest.submittedAt ?? null,
    byName: d.leaveRequest.byName ?? '',
    at: d.leaveRequest.at ?? null,
    note: d.leaveRequest.note ?? '',
  } : null,
})

// ── punching ─────────────────────────────────────────────────────────────────

// POST /api/attendance/punch  { type: 'in'|'out', lat?, lng?, accuracyM? }
// `at` and `verdict` are decided here, never accepted from the body.
router.post('/punch', requireAuth, async (req, res) => {
  const orgId = res.locals.orgId as string
  const uid = res.locals.uid as string
  const type = req.body?.type
  if (type !== 'in' && type !== 'out') {
    res.status(400).json({ error: 'invalid_type' })
    return
  }
  try {
    // `rejected: { $ne: true }` matters here — without it a refused attempt inside the window would
    // be replayed as a successful punch, handing the worker exactly what enforcement just denied.
    const recent = await AttendancePunch.findOne({
      orgId, userId: uid, type, rejected: { $ne: true },
      at: { $gte: new Date(Date.now() - DEDUPE_WINDOW_MS) },
    }).sort({ at: -1 }).lean() as any
    if (recent) { res.json({ punch: serializePunch(recent), deduped: true }); return }

    const s = await attendanceSettings(orgId)
    const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null)
    const geo = { lat: num(req.body?.lat), lng: num(req.body?.lng), accuracyM: num(req.body?.accuracyM) }
    const { verdict, distanceM } = classifyLocation(s, geo)
    const at = new Date()

    // Enforcement (settings.attendance.enforceRadius / requireLocation). The attempt is still
    // written — flagged `rejected` and excluded from every read path — because the record of who
    // tried to punch from where is the entire reason for switching enforcement on. `distanceM` goes
    // back to the client so the worker is told how far off they are rather than just "denied".
    const decision = punchDecision(s, { verdict, distanceM })
    if (!decision.allowed) {
      await AttendancePunch.create({
        orgId, userId: uid, userName: res.locals.displayName || '',
        type, at,
        lat: geo.lat ?? undefined, lng: geo.lng ?? undefined,
        accuracyM: geo.accuracyM ?? undefined, distanceM: distanceM ?? undefined,
        verdict, source: 'self',
        rejected: true, rejectReason: decision.reason,
        isTest: false, createdBy: uid,
      })
      res.status(403).json({ error: decision.reason, distanceM: distanceM ?? null, radiusM: s.radiusM })
      return
    }

    const punch = await AttendancePunch.create({
      orgId,
      userId: uid,
      userName: res.locals.displayName || '',
      type, at,
      lat: geo.lat ?? undefined,
      lng: geo.lng ?? undefined,
      accuracyM: geo.accuracyM ?? undefined,
      distanceM: distanceM ?? undefined,
      verdict,
      source: 'self',
      isTest: false,
      createdBy: uid,
    })
    await recomputeAround(orgId, uid, at, uid)
    res.json({ punch: serializePunch(punch) })
  } catch (err) {
    console.error('[attendance] punch failed', err)
    res.status(500).json({ error: 'punch_failed' })
  }
})

// GET /api/attendance/me/today — everything the punch screen needs in one call.
router.get('/me/today', requireAuth, async (_req, res) => {
  const orgId = res.locals.orgId as string
  const uid = res.locals.uid as string
  try {
    const s = await attendanceSettings(orgId)
    const today = localDateKey(new Date(), s.timezone)
    const last = await AttendancePunch.findOne({ orgId, userId: uid, rejected: { $ne: true } }).sort({ at: -1 }).lean() as any
    // A stale open session (punched in yesterday, never out) still reads as 'in' — that is the
    // truth, and the review queue is what flags it. Guessing a punch-out would invent data.
    const from = new Date(Date.now() - 36 * 3600 * 1000)
    const recent = await AttendancePunch.find({ orgId, userId: uid, rejected: { $ne: true }, at: { $gte: from } })
      .sort({ at: 1 }).lean() as any[]
    const day = await AttendanceDay.findOne({ orgId, userId: uid, date: today }).lean() as any

    // A punch-in nobody ever closed. Computed server-side because it needs the worker's stipulated
    // hours AND a trustworthy clock — a phone's is neither (see AttendancePunch). Surfaced so the
    // nudge can still fire: without it, forgetting to punch out silently disables the reminder for
    // that person from then on.
    let staleOpenSession = false
    if (last?.type === 'in') {
      const staleAfterMs = await openSessionStaleAfterMs(orgId, uid, today, s)
      staleOpenSession = Date.now() - new Date(last.at).getTime() > staleAfterMs
    }

    // What the work-from-home affordance needs to know before offering itself. Both come from the
    // server because both are policy: a daily wager has no WFH concept (they are paid for days
    // present, and a day worked from home with no punches is a punch correction for them), and how
    // far back a claim may reach is org config.
    const [wageType, policy] = await Promise.all([
      wageTypesForWorkers(orgId, [uid]).then(m => m.get(uid) ?? 'monthly'),
      leavePolicy(orgId),
    ])

    res.json({
      state: last?.type === 'in' ? 'in' : 'out',
      wageType,
      wfhBackdateDays: policy.wfhBackdateDays,
      // Whether this org runs leave balances at all. The apply-for-leave affordance asks the worker
      // WHICH balance a day comes out of, so it must not be offered where there is no balance to
      // draw on — and discovering that from a rejected submission would mean filling the form twice.
      leaveTracking: trackingFromPolicy(policy),
      staleOpenSession,
      openSince: last?.type === 'in' ? new Date(last.at).toISOString() : null,
      lastPunch: last ? serializePunch(last) : null,
      today,
      todayPunches: recent.filter(p => localDateKey(p.at, s.timezone) === today).map(serializePunch),
      workedMinutes: day?.workedMinutes ?? 0,
      // Whether the org runs attendance at all. The punch-in nudge needs this so it can stay away
      // in an org that hasn't switched attendance on; `fence.configured` is a different question —
      // attendance can be enabled with no geofence set.
      enabled: s.enabled,
      fence: { configured: typeof s.lat === 'number' && typeof s.lng === 'number', radiusM: s.radiusM },
    })
  } catch (err) {
    console.error('[attendance] me/today failed', err)
    res.status(500).json({ error: 'attendance_load_failed' })
  }
})

// ── review ───────────────────────────────────────────────────────────────────

// GET /api/attendance/review?state=open&from=YYYY-MM-DD&to=YYYY-MM-DD&userId=uid
// state=all includes clean days, so with a month and an employee this is that person's punch log.
router.get('/review', requireAuth, async (req, res) => {
  if (!canReview(res)) { res.status(403).json({ error: 'forbidden' }); return }
  const orgId = res.locals.orgId as string
  try {
    const state = typeof req.query.state === 'string' ? req.query.state : 'open'
    const q: any = { orgId }
    if (state !== 'all') q.reviewState = state
    if (typeof req.query.from === 'string') q.date = { ...(q.date ?? {}), $gte: req.query.from }
    if (typeof req.query.to === 'string') q.date = { ...(q.date ?? {}), $lte: req.query.to }
    if (typeof req.query.userId === 'string' && req.query.userId) q.userId = req.query.userId
    // Unfiltered stays capped at the newest 500; a month (or one person) is bounded anyway, so let it all through.
    const narrowed = q.userId || (q.date?.$gte && q.date?.$lte)
    const days = await AttendanceDay.find(q).sort({ date: -1, userName: 1 }).limit(narrowed ? 5000 : 500).lean() as any[]
    res.json({ days: days.map(serializeDay) })
  } catch (err) {
    console.error('[attendance] review list failed', err)
    res.status(500).json({ error: 'attendance_load_failed' })
  }
})

// POST /api/attendance/review/:id/resolve
//   { action: 'accepted'|'corrected'|'marked_absent', note?, correctedInAt?, correctedOutAt? }
// 'corrected' supplies the MISSING half of a session. It appends real supervisor punches rather
// than editing history in place, so the append-only guarantee holds and the day re-derives cleanly.
router.post('/review/:id/resolve', requireAuth, async (req, res) => {
  if (!canReview(res)) { res.status(403).json({ error: 'forbidden' }); return }
  const orgId = res.locals.orgId as string
  const uid = res.locals.uid as string
  const byName = (res.locals.displayName as string) || ''
  const action = req.body?.action
  if (!['accepted', 'corrected', 'marked_absent'].includes(action)) {
    res.status(400).json({ error: 'invalid_action' })
    return
  }
  try {
    const day = await AttendanceDay.findOne({ _id: req.params.id, orgId }).lean() as any
    if (!day) { res.status(404).json({ error: 'not_found' }); return }
    if (ownDay(res, day.userId)) { res.status(403).json({ error: 'own_attendance' }); return }
    const note = typeof req.body?.note === 'string' ? req.body.note.trim().slice(0, 500) : ''

    if (action === 'corrected') {
      const writes: { type: 'in' | 'out'; at: Date }[] = []
      for (const [key, type] of [['correctedInAt', 'in'], ['correctedOutAt', 'out']] as const) {
        if (!req.body?.[key]) continue
        const at = new Date(req.body[key])
        if (isNaN(at.getTime())) { res.status(400).json({ error: 'invalid_date' }); return }
        writes.push({ type, at })
      }
      if (!writes.length) { res.status(400).json({ error: 'correction_required' }); return }
      for (const w of writes) {
        await AttendancePunch.create({
          orgId, userId: day.userId, userName: day.userName,
          type: w.type, at: w.at,
          verdict: 'unknown',            // a desk correction has no location, and must not claim one
          source: 'supervisor', onBehalfOf: uid, onBehalfOfName: byName,
          note: note || 'Supervisor correction', isTest: false, createdBy: uid,
        })
      }
    }

    await AttendanceDay.updateOne(
      { _id: day._id, orgId },
      {
        $set: { reviewState: 'resolved', resolution: { action, note, by: uid, byName, at: new Date() } },
        $push: { history: { event: action === 'corrected' ? 'corrected' : action === 'marked_absent' ? 'marked_absent' : 'resolved', by: uid, byName, at: new Date(), note } },
      },
    )
    // Re-derive AFTER the resolution is stored so recomputeDay sees it and keeps the day resolved
    // (and honours a 'marked_absent' decision) instead of reopening it.
    await recomputeDay(orgId, day.userId, day.date, uid)
    const fresh = await AttendanceDay.findOne({ _id: day._id }).lean() as any
    res.json({ day: serializeDay(fresh) })
  } catch (err) {
    console.error('[attendance] resolve failed', err)
    res.status(500).json({ error: 'resolve_failed' })
  }
})

// ── daily pay-disposition queue ──────────────────────────────────────────────

// GET /api/attendance/queue
// The supervisor's daily work: every day nobody has explained yet, oldest first.
//
// Materializing on read is deliberate. The alternative — hanging it off the daily setInterval sweep
// in index.ts — silently loses a day whenever Cloud Run recycles the instance across the tick, and
// a payroll month is missing an absence with nothing to indicate it. Opening the queue reconstructs
// whatever is missing; the sweep only sends the nudge.
router.get('/queue', requireAuth, async (_req, res) => {
  if (!canReview(res)) { res.status(403).json({ error: 'forbidden' }); return }
  const orgId = res.locals.orgId as string
  try {
    await materializeQueueWindow(orgId, res.locals.uid as string)
    const today = await orgToday(orgId)
    const from = shiftDate(today, -QUEUE_LOOKBACK_DAYS)

    // Today is excluded by materialization (a worker who hasn't punched by 11am isn't absent), so
    // the queue only ever shows days that are actually over.
    const days = await AttendanceDay.find({
      orgId, disposition: null, date: { $gte: from, $lt: today },
    }).sort({ date: 1, userName: 1 }).limit(500).lean() as any[]

    // How the worker is paid decides what their leave options are CALLED: a daily wager's leave of
    // either kind pays nothing, so neither may be offered as "Paid leave" (frontend
    // attendance/api.ts dispositionLabel). The queue mixes wage types within one list, so it rides
    // along per day rather than being a property of the response. Not part of serializeDay: that
    // function is per-document and this needs a roster lookup the document can't do.
    const [wageTypes, leaveTracking] = await Promise.all([
      wageTypesForWorkers(orgId, days.map(d => d.userId)),
      // Whether paid leave draws on a balance in this org — the card has to know before the
      // supervisor taps, so it can ask which balance rather than being rejected after the fact.
      leaveTrackingEnabled(orgId),
    ])

    res.json({
      days: days.map(d => ({ ...serializeDay(d), wageType: wageTypes.get(d.userId) ?? 'monthly' })),
      today,
      leaveTracking,
      oldest: days[0]?.date ?? null,
    })
  } catch (err) {
    console.error('[attendance] queue failed', err)
    res.status(500).json({ error: 'attendance_load_failed' })
  }
})

// POST /api/attendance/day/:id/disposition
//   { disposition, unauthorisedReason?, leaveType?, note? }
// Records what a day is WORTH. Distinct from /review/:id/resolve, which settles what the punches
// mean; a day can need both (an irregular day still has to be classified for pay).
//
// Paid leave for a MONTHLY employee also moves a balance — see services/leave.ts. That is the only
// side-effect here, and it is undone whenever the day stops being leave.
router.post('/day/:id/disposition', requireAuth, async (req, res) => {
  if (!canReview(res)) { res.status(403).json({ error: 'forbidden' }); return }
  const orgId = res.locals.orgId as string
  const uid = res.locals.uid as string
  const byName = (res.locals.displayName as string) || ''
  const disposition = req.body?.disposition
  const reason = req.body?.unauthorisedReason ?? null
  const leaveType = req.body?.leaveType ?? null

  if (!DISPOSITIONS.includes(disposition)) { res.status(400).json({ error: 'invalid_disposition' }); return }
  // Marking WFH directly is plant manager / HR only — it makes a paid day. A pending claim on the day doesn't widen
  // that: the other roles approve claims from the WFH list (/wfh/:id/decide), which is the employee's own ask.
  if (disposition === 'wfh' && !WFH_MARK_ROLES.some(r => hasRole(res, r))) {
    res.status(403).json({ error: 'wfh_mark_forbidden' }); return
  }
  if (leaveType !== null && !LEAVE_TYPES.includes(leaveType)) {
    res.status(400).json({ error: 'invalid_leave_type' }); return
  }
  // A leave type on anything other than paid leave is a mis-click carried over from a previous
  // selection, and it would debit a balance for a day that isn't leave.
  if (leaveType && disposition !== 'approved_leave') {
    res.status(400).json({ error: 'leave_type_not_allowed' }); return
  }
  // The reason is required for an unauthorised absence and refused otherwise — a reason left over
  // from a mis-click, sitting on a day later reclassified as approved leave, would corrupt exactly
  // the absence-pattern reporting the field exists to support.
  if (disposition === 'unauthorised_leave') {
    if (!UNAUTHORISED_REASONS.includes(reason)) { res.status(400).json({ error: 'reason_required' }); return }
  } else if (reason) {
    res.status(400).json({ error: 'reason_not_allowed' }); return
  }

  try {
    const day = await AttendanceDay.findOne({ _id: req.params.id, orgId }).lean() as any
    if (!day) { res.status(404).json({ error: 'not_found' }); return }
    if (ownDay(res, day.userId)) { res.status(403).json({ error: 'own_attendance' }); return }
    const note = typeof req.body?.note === 'string' ? req.body.note.trim().slice(0, 500) : ''
    const changing = day.dispositionSource === 'human' && day.disposition !== disposition
    const at = new Date()

    // Which balance paid leave comes out of. Monthly employees only: a daily wager earns per day
    // present, so their leave already pays nothing and draws on nothing.
    //
    // Required for a monthly employee's paid leave, and only for NEW completions — a day recorded
    // before balances existed carries no type, debits nothing and still costs nothing. That is the
    // gate-on-a-field-the-new-form-sends rule, so no legacy day is touched by this deploy.
    const tracking = await leaveTrackingEnabled(orgId)
    const isMonthly = (await wageTypesForWorkers(orgId, [day.userId])).get(day.userId) !== 'daily'
    // WFH is a monthly-employee day; a daily wager is paid for days present on the floor.
    if (disposition === 'wfh' && !isMonthly) { res.status(400).json({ error: 'wfh_monthly_only' }); return }
    const drawsOnBalance = disposition === 'approved_leave' && isMonthly && tracking
    if (drawsOnBalance && !leaveType) {
      res.status(400).json({ error: 'leave_type_required' }); return
    }
    const effectiveLeaveType: LeaveType | null = drawsOnBalance ? (leaveType as LeaveType | null) : null

    await AttendanceDay.updateOne(
      { _id: day._id, orgId },
      {
        $set: {
          disposition, unauthorisedReason: disposition === 'unauthorised_leave' ? reason : null,
          leaveType: effectiveLeaveType,
          dispositionSource: 'human', dispositionNote: note,
          dispositionBy: uid, dispositionByName: byName, dispositionAt: at,
        },
        $push: {
          history: {
            event: changing ? 'disposition_changed' : 'dispositioned',
            by: uid, byName, at,
            note: [disposition, reason, effectiveLeaveType, note].filter(Boolean).join(' · '),
          },
        },
      },
    )

    // The balance moves only AFTER the day is safely recorded, and it is always brought into line
    // with what the day now says — including being cleared when the day stops being leave. A day
    // re-dispositioned from paid leave to present must give the balance back, or a correction costs
    // the worker a day they never took.
    if (effectiveLeaveType) await debitLeaveDay(day, effectiveLeaveType, uid)
    else await clearLeaveDay(orgId, day._id)

    // A day awaiting a work-from-home decision is ALSO an undecided day, so it shows up in both the
    // WFH list and the ordinary confirm queue. Settling it here has to settle the claim too —
    // otherwise a supervisor who marks the day from the ordinary queue leaves a pending request
    // behind, and a pending request blocks month close with nothing left on screen to clear it.
    //
    // Deciding the day IS deciding the claim: 'wfh' grants it, anything else declines it. Recorded
    // as a real decision by this person, not silently dropped.
    if (day.wfhRequest?.state === 'pending') {
      const granted = disposition === 'wfh'
      await AttendanceDay.updateOne({ _id: day._id, orgId, 'wfhRequest.state': 'pending' }, {
        $set: {
          'wfhRequest.state': granted ? 'approved' : 'rejected',
          'wfhRequest.by': uid, 'wfhRequest.byName': byName, 'wfhRequest.at': at,
          'wfhRequest.note': `settled by marking the day ${disposition}`,
        },
        $push: {
          history: {
            event: granted ? 'wfh_approved' : 'wfh_rejected',
            by: uid, byName, at, note: `day marked ${disposition}`,
          },
        },
      })
    }

    const fresh = await AttendanceDay.findOne({ _id: day._id }).lean() as any
    res.json({ day: serializeDay(fresh) })
  } catch (err) {
    console.error('[attendance] disposition failed', err)
    res.status(500).json({ error: 'disposition_failed' })
  }
})

// POST /api/attendance/day/:id/ot   { minutes, note? }
// Record or adjust a day's overtime BY HAND — including on a day with no punches at all, where the
// minutes are simply typed in. This is the human half of the pair described in AttendanceDay:
// `otSource: 'human'` pins the number so no later recompute can overwrite it, exactly as
// `dispositionSource: 'human'` pins the disposition.
//
// Marking is not approving. Anything recorded here lands in `pending` and mails the APPROVERS — a
// different, smaller set of people (routes/payroll.ts). Marking your own approval is not reachable
// from this endpoint at all.
router.post('/day/:id/ot', requireAuth, async (req, res) => {
  if (!canMarkOt(res)) { res.status(403).json({ error: 'forbidden' }); return }
  const orgId = res.locals.orgId as string
  const uid = res.locals.uid as string
  const byName = (res.locals.displayName as string) || ''

  const minutes = Number(req.body?.minutes)
  // 24h is not a shift, it is a typo — and an un-capped number here feeds a payout.
  if (!Number.isFinite(minutes) || minutes < 0 || minutes > 24 * 60 || !Number.isInteger(minutes)) {
    res.status(400).json({ error: 'invalid_minutes' }); return
  }

  try {
    const day = await AttendanceDay.findOne({ _id: req.params.id, orgId }).lean() as any
    if (!day) { res.status(404).json({ error: 'not_found' }); return }
    if (ownDay(res, day.userId)) { res.status(403).json({ error: 'own_attendance' }); return }

    // Overtime is daily-wage only (services/otApproval.ts otEligible), and this is the hand-marked
    // half of that rule — without it the auto-derivation gate is only a suggestion, since a marker
    // could type a salaried employee's overtime straight back into the queue.
    //
    // Guarded on `minutes > 0` only. Clearing to 0 stays open on purpose: the gate is not
    // retroactive, so a monthly worker can still be carrying overtime recorded before it shipped,
    // and the person cleaning that up must not be locked out of the one endpoint that removes it.
    if (minutes > 0 && !(await otEligible(orgId, day.userId))) {
      res.status(400).json({ error: 'ot_not_eligible' }); return
    }
    const note = typeof req.body?.note === 'string' ? req.body.note.trim().slice(0, 500) : ''
    const at = new Date()
    const state = otState(day)

    // An approved decision is money that has been signed off. Re-typing the minutes underneath it
    // would silently change what gets paid without anyone approving the new figure, so it is
    // refused — the approver's screen is where an approved day is revisited.
    if (state === 'approved') { res.status(409).json({ error: 'ot_already_approved' }); return }

    // CAS on exactly the fields the decision below is computed from — `otMinutes` and the decision
    // `state`/`action` pair. This is what stops a race between two concurrent marks (a double-click
    // on Save, or a retried request): each request's write only matches if the day is STILL in the
    // shape it read. A request that lands after another one already changed the day (e.g. the other
    // request's `submitOt` already installed a fresh `pending`) finds its filter no longer matches
    // and 409s, instead of blindly `$unset`-ing whatever the winner just installed and reinstalling
    // its own — which is what used to let two concurrent marks each clear the other's just-submitted
    // decision and each fire an approver email for what was really one submission.
    const stateFilter = {
      _id: day._id, orgId,
      otMinutes: day.otMinutes ?? 0,
      'otDecision.state': day.otDecision?.state ?? { $exists: false },
      'otDecision.action': day.otDecision?.action ?? { $exists: false },
    }

    if (minutes === 0) {
      const updated = await AttendanceDay.findOneAndUpdate(
        stateFilter,
        {
          $set: { otMinutes: 0, otSource: 'human' },
          $unset: { otDecision: '' },
          $push: { history: { event: 'ot_cleared', by: uid, byName, at, note } },
        },
        { new: true },
      ).lean() as any
      if (!updated) { res.status(409).json({ error: 'ot_mark_conflict' }); return }
      res.json({ day: serializeDay(updated) })
      return
    }

    // Re-marking the same pending figure is a no-op decision-wise: it must not re-mail the
    // approvers. Any real change — a new number, or a day that was sent back or rejected — is a
    // fresh submission and does notify, because that is a deliberate human act, not a punch storm.
    const unchanged = state === 'pending' && (day.otMinutes ?? 0) === minutes
    const updated = await AttendanceDay.findOneAndUpdate(
      stateFilter,
      {
        $set: { otMinutes: minutes, otSource: 'human' },
        ...(unchanged ? {} : { $unset: { otDecision: '' } }),
      },
      { new: true },
    ).lean() as any
    if (!updated) { res.status(409).json({ error: 'ot_mark_conflict' }); return }
    // `submitOt` is itself atomic (services/otApproval): it only installs a fresh `pending` when no
    // decision exists yet, so a losing concurrent call here would no-op there too rather than
    // double-submitting even if it somehow reached this point.
    if (!unchanged) await submitOt(orgId, day.userId, day.date, minutes, { uid, name: byName }, 'human')

    const fresh = unchanged ? updated : await AttendanceDay.findOne({ _id: day._id }).lean() as any
    res.json({ day: serializeDay(fresh) })
  } catch (err) {
    console.error('[attendance] ot mark failed', err)
    res.status(500).json({ error: 'ot_mark_failed' })
  }
})

// ── supervisor-marked attendance ─────────────────────────────────────────────

// GET /api/attendance/workers — the pick-list for marking someone else in.
router.get('/workers', requireAuth, async (_req, res) => {
  if (!canReview(res)) { res.status(403).json({ error: 'forbidden' }); return }
  try {
    const users = await User.find({ orgId: res.locals.orgId, isActive: true })
      .select('firebaseUid displayName roles').sort({ displayName: 1 }).lean() as any[]
    res.json({ workers: users.map(u => ({ userId: u.firebaseUid, name: u.displayName, roles: u.roles })) })
  } catch (err) {
    console.error('[attendance] workers failed', err)
    res.status(500).json({ error: 'attendance_load_failed' })
  }
})

// POST /api/attendance/mark  { userId, inAt, outAt?, note? }
// Covers the dead phone, the forgotten punch, and the worker whose MFlow account does not exist
// yet. Writes the same punch rows as a self-punch so payroll has exactly one input path.
router.post('/mark', requireAuth, async (req, res) => {
  if (!canReview(res)) { res.status(403).json({ error: 'forbidden' }); return }
  const orgId = res.locals.orgId as string
  const uid = res.locals.uid as string
  const byName = (res.locals.displayName as string) || ''
  try {
    const worker = await User.findOne({ orgId, firebaseUid: String(req.body?.userId ?? '') }).lean() as any
    if (!worker) { res.status(400).json({ error: 'unknown_worker' }); return }
    if (ownDay(res, worker.firebaseUid)) { res.status(403).json({ error: 'own_attendance' }); return }
    const inAt = new Date(req.body?.inAt)
    if (isNaN(inAt.getTime())) { res.status(400).json({ error: 'invalid_date' }); return }
    const outAt = req.body?.outAt ? new Date(req.body.outAt) : null
    if (outAt && isNaN(outAt.getTime())) { res.status(400).json({ error: 'invalid_date' }); return }
    if (outAt && outAt <= inAt) { res.status(400).json({ error: 'out_before_in' }); return }
    const note = typeof req.body?.note === 'string' ? req.body.note.trim().slice(0, 500) : ''

    const common = {
      orgId, userId: worker.firebaseUid, userName: worker.displayName,
      verdict: 'unknown' as const,      // marked at a desk — no location was observed
      source: 'supervisor' as const, onBehalfOf: uid, onBehalfOfName: byName,
      note, isTest: false, createdBy: uid,
    }
    await AttendancePunch.create({ ...common, type: 'in', at: inAt })
    if (outAt) await AttendancePunch.create({ ...common, type: 'out', at: outAt })
    await recomputeAround(orgId, worker.firebaseUid, inAt, uid)
    if (outAt) await recomputeAround(orgId, worker.firebaseUid, outAt, uid)
    res.json({ ok: true })
  } catch (err) {
    console.error('[attendance] mark failed', err)
    res.status(500).json({ error: 'mark_failed' })
  }
})

// ── work from home ───────────────────────────────────────────────────────────
//
// A monthly employee claiming a payable day on which no attendance was captured. The worker asks; a
// supervisor or HR decides. See AttendanceDay.wfhRequest for why it is shaped like the overtime
// approval rather than being a disposition anyone can simply set.

const WFH_DATE_RE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/

// POST /api/attendance/wfh  { date, reason? }
// The worker requests for THEMSELVES. There is deliberately no userId in the body: a WFH claim is a
// statement about your own day, and accepting one for somebody else would let anyone manufacture a
// payable day for anyone.
router.post('/wfh', requireAuth, async (req, res) => {
  const orgId = res.locals.orgId as string
  const uid = res.locals.uid as string
  const byName = (res.locals.displayName as string) || ''
  const date = String(req.body?.date ?? '')
  const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim().slice(0, 300) : ''

  if (!WFH_DATE_RE.test(date)) { res.status(400).json({ error: 'invalid_date' }); return }

  try {
    const [policy, today, workers] = await Promise.all([
      leavePolicy(orgId), orgToday(orgId), enrolledWorkers(orgId),
    ])

    // Not on the payroll roster ⇒ there is no day here to make payable. Same enrolment rule
    // materialization uses, so a WFH claim can never invent attendance for somebody payroll does
    // not account for.
    const worker = workers.find(w => w.userId === uid)
    if (!worker || !employedOn(worker, date)) { res.status(403).json({ error: 'not_enrolled' }); return }

    // Monthly only. A daily wager is paid for days PRESENT, and a day worked from home is a day
    // present that happens to have no punches — for them that is a punch correction (Attendance
    // Review), not a separate payable category.
    if ((await wageTypesForWorkers(orgId, [uid])).get(uid) === 'daily') {
      res.status(400).json({ error: 'monthly_only' }); return
    }

    if (date > today) { res.status(400).json({ error: 'future_date' }); return }
    if (date < shiftDate(today, -policy.wfhBackdateDays)) {
      res.status(400).json({ error: 'too_old', backdateDays: policy.wfhBackdateDays }); return
    }
    // A closed month's payout is frozen. Adding a payable day to it would make the attendance
    // record and the payslip disagree with no way to tell which is true.
    if (await PayrollMonth.exists({ orgId, month: date.slice(0, 7) })) {
      res.status(409).json({ error: 'month_closed' }); return
    }

    // The day may not exist yet — materialization deliberately stops at yesterday, so a worker
    // claiming today has no row. Create it in the same shape materialization would.
    const day = await AttendanceDay.findOneAndUpdate(
      { orgId, userId: uid, date },
      {
        $setOnInsert: {
          orgId, userId: uid, userName: byName, date,
          status: 'absent', workedMinutes: 0, otMinutes: 0, exceptions: [],
          reviewState: 'clean', disposition: null, dispositionSource: 'auto',
          history: [], isTest: false, createdBy: uid,
        },
      },
      { upsert: true, returnDocument: 'after' },
    ).lean() as any

    // The whole point of the feature is a day attendance did NOT capture. A day with punches is
    // already attendance, and claiming it as WFH would be claiming it twice.
    if (day.firstInAt || (day.workedMinutes ?? 0) > 0) {
      res.status(409).json({ error: 'day_has_punches' }); return
    }
    // Somebody already decided what this day is worth. Re-opening that is a disposition change, and
    // it belongs to the person who made the decision — not to a request.
    if (day.dispositionSource === 'human') {
      res.status(409).json({ error: 'already_decided' }); return
    }
    if (day.wfhRequest?.state === 'pending') { res.status(409).json({ error: 'already_requested' }); return }
    if (day.wfhRequest?.state === 'approved') { res.status(409).json({ error: 'already_approved' }); return }

    const at = new Date()
    await AttendanceDay.updateOne({ _id: day._id }, {
      $set: {
        wfhRequest: {
          state: 'pending', reason,
          submittedBy: uid, submittedByName: byName, submittedAt: at,
        },
      },
      $push: { history: { event: 'wfh_requested', by: uid, byName, at, note: reason } },
    })
    const fresh = await AttendanceDay.findOne({ _id: day._id }).lean() as any
    res.json({ day: serializeDay(fresh) })
  } catch (err) {
    console.error('[attendance] wfh request failed', err)
    res.status(500).json({ error: 'wfh_request_failed' })
  }
})

// GET /api/attendance/wfh/mine — the worker's own recent requests and where each got to.
// Declared BEFORE '/wfh/:id/...' style routes and distinct from the queue below; Express matches in
// order, so a literal path must not sit behind a parameterised one.
router.get('/wfh/mine', requireAuth, async (_req, res) => {
  const orgId = res.locals.orgId as string
  try {
    const days = await AttendanceDay.find({
      orgId, userId: res.locals.uid, 'wfhRequest.state': { $ne: null },
    }).sort({ date: -1 }).limit(30).lean() as any[]
    res.json({ days: days.map(serializeDay) })
  } catch (err) {
    console.error('[attendance] wfh mine failed', err)
    res.status(500).json({ error: 'attendance_load_failed' })
  }
})

// GET /api/attendance/wfh — everything waiting on a decision, oldest first.
router.get('/wfh', requireAuth, async (_req, res) => {
  if (!canReview(res)) { res.status(403).json({ error: 'forbidden' }); return }
  const orgId = res.locals.orgId as string
  try {
    const days = await AttendanceDay.find({ orgId, 'wfhRequest.state': 'pending' })
      .sort({ date: 1, userName: 1 }).limit(500).lean() as any[]
    res.json({ days: days.map(serializeDay) })
  } catch (err) {
    console.error('[attendance] wfh queue failed', err)
    res.status(500).json({ error: 'attendance_load_failed' })
  }
})

// POST /api/attendance/wfh/:id/decide  { action: 'approved'|'rejected', note? }
// Approval is what makes the day payable. Nothing else does.
router.post('/wfh/:id/decide', requireAuth, async (req, res) => {
  if (!canReview(res)) { res.status(403).json({ error: 'forbidden' }); return }
  const orgId = res.locals.orgId as string
  const uid = res.locals.uid as string
  const byName = (res.locals.displayName as string) || ''
  const action = req.body?.action
  const note = typeof req.body?.note === 'string' ? req.body.note.trim().slice(0, 300) : ''
  if (action !== 'approved' && action !== 'rejected') { res.status(400).json({ error: 'invalid_action' }); return }

  try {
    const day = await AttendanceDay.findOne({ _id: req.params.id, orgId }).lean() as any
    if (!day) { res.status(404).json({ error: 'not_found' }); return }
    if (ownDay(res, day.userId)) { res.status(403).json({ error: 'own_attendance' }); return }
    if (day.wfhRequest?.state !== 'pending') { res.status(409).json({ error: 'not_pending' }); return }
    if (await PayrollMonth.exists({ orgId, month: String(day.date).slice(0, 7) })) {
      res.status(409).json({ error: 'month_closed' }); return
    }

    const at = new Date()
    // Approval writes the disposition as a HUMAN one, so no recompute and no materialization can
    // undo it. Rejection deliberately writes NO disposition: the day goes back to being undecided,
    // which is exactly where the ordinary confirm queue picks it up.
    const set: Record<string, unknown> = {
      'wfhRequest.state': action, 'wfhRequest.by': uid, 'wfhRequest.byName': byName,
      'wfhRequest.at': at, 'wfhRequest.note': note,
    }
    if (action === 'approved') {
      set.disposition = 'wfh'
      set.dispositionSource = 'human'
      set.dispositionBy = uid
      set.dispositionByName = byName
      set.dispositionAt = at
      // A WFH day is WORKED, not leave: it draws on no balance and carries no absence reason.
      set.leaveType = null
      set.unauthorisedReason = null
    }

    // Conditioned on still being pending — two approvers acting at once must not both apply.
    await AttendanceDay.updateOne({ _id: day._id, orgId, 'wfhRequest.state': 'pending' }, {
      $set: set,
      $push: {
        history: {
          event: action === 'approved' ? 'wfh_approved' : 'wfh_rejected',
          by: uid, byName, at, note,
        },
      },
    })
    // The day just stopped being leave, if it ever was — so it must stop costing a balance.
    if (action === 'approved') await clearLeaveDay(orgId, day._id)

    const fresh = await AttendanceDay.findOne({ _id: day._id }).lean() as any
    res.json({ day: serializeDay(fresh) })
  } catch (err) {
    console.error('[attendance] wfh decide failed', err)
    res.status(500).json({ error: 'wfh_decide_failed' })
  }
})

// ── leave applications ───────────────────────────────────────────────────────
//
// The worker asks for days off and says WHICH balance they come out of; the plant manager (or HR)
// decides. Shaped like the work-from-home block above — a request is not a decision, so a pending
// one writes no disposition and the day stays in the confirm queue — with the two differences
// AttendanceDay.leaveRequest explains: the worker chooses the leave type, and an application can
// span several days and is decided as one thing.
//
// Before this existed (2026-09-21) leave was only ever recorded BACKWARDS, by a supervisor
// dispositioning a day somebody had already missed. That works for an absence discovered after the
// fact; it is the wrong shape for leave somebody is planning, and it left the worker with no say
// in which balance their day came out of.

const DATE_RE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/
// How far ahead leave may be applied for. Long enough for a wedding or a trip home booked months
// out; short enough that a fat-fingered year cannot park a pending request in 2031 where nothing
// will ever surface it.
const LEAVE_MAX_AHEAD_DAYS = 180
// One application, not a year off. Anything longer is a conversation with HR, not a form.
const LEAVE_MAX_SPAN_DAYS = 31

const canApproveLeave = (res: Response) => LEAVE_APPROVAL_ROLES.some(r => hasRole(res, r))

/** Every pending day of one application, oldest first. */
const groupDays = (orgId: string, groupId: string) =>
  AttendanceDay.find({ orgId, 'leaveRequest.groupId': groupId }).sort({ date: 1 }).lean() as Promise<any[]>

// POST /api/attendance/leave-request  { from, to?, leaveType, reason? }
// The worker applies for THEIR OWN days. No userId in the body, for the same reason the WFH route
// has none: an application is a statement about your own time, and accepting one for somebody else
// would let anyone spend anyone's balance.
router.post('/leave-request', requireAuth, async (req, res) => {
  const orgId = res.locals.orgId as string
  const uid = res.locals.uid as string
  const byName = (res.locals.displayName as string) || ''
  const from = String(req.body?.from ?? '')
  const to = String(req.body?.to ?? from)
  const leaveType = req.body?.leaveType
  const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim().slice(0, 300) : ''

  if (!DATE_RE.test(from) || !DATE_RE.test(to)) { res.status(400).json({ error: 'invalid_date' }); return }
  if (to < from) { res.status(400).json({ error: 'invalid_range' }); return }
  if (!LEAVE_TYPES.includes(leaveType)) { res.status(400).json({ error: 'invalid_leave_type' }); return }

  try {
    const [tracking, today, workers, wageType] = await Promise.all([
      leaveTrackingEnabled(orgId),
      orgToday(orgId),
      enrolledWorkers(orgId),
      wageTypesForWorkers(orgId, [uid]).then(m => m.get(uid) ?? 'monthly'),
    ])

    // No balance to draw on ⇒ the worker's choice of type would mean nothing, and approval would
    // debit nothing. The whole affordance is hidden client-side in this case; this is the gate.
    if (!tracking) { res.status(400).json({ error: 'leave_tracking_off' }); return }
    // Monthly only, the same rule the ledger itself is built on: a daily wager earns per day
    // present, so leave of either kind already pays them nothing and draws on nothing. Their day
    // off is a disposition their supervisor records, not a balance they spend.
    if (wageType === 'daily') { res.status(400).json({ error: 'monthly_only' }); return }

    const worker = workers.find(w => w.userId === uid)
    if (!worker) { res.status(403).json({ error: 'not_enrolled' }); return }

    if (eachDate(from, to).length > LEAVE_MAX_SPAN_DAYS) { res.status(400).json({ error: 'range_too_long' }); return }
    // Backdating is bounded at the start of the CURRENT month, not by the WFH backdate window:
    // those are different questions. A WFH claim says "I worked, you just didn't see it", which
    // decays with memory; a late leave application is really an absence that already happened, and
    // that belongs to whoever confirms attendance. Applying for a day earlier this month is still
    // allowed — people do ask the morning after.
    if (from < `${today.slice(0, 7)}-01`) { res.status(400).json({ error: 'too_old' }); return }
    if (to > shiftDate(today, LEAVE_MAX_AHEAD_DAYS)) { res.status(400).json({ error: 'too_far_ahead' }); return }

    // A closed month's payout is frozen. Turning one of its days into paid leave now would make the
    // attendance record and the payslip disagree with no way to tell which is true.
    const months = [...new Set(eachDate(from, to).map(d => d.slice(0, 7)))]
    if (await PayrollMonth.exists({ orgId, month: { $in: months } })) {
      res.status(409).json({ error: 'month_closed' }); return
    }

    // Days this worker does not work anyway. Silently left out rather than refused: somebody asking
    // for Monday to Wednesday over a Sunday means the three working days, and charging them a day
    // of balance for a day they already had off would be taking money for nothing. Reported back
    // so the screen can say which days were not counted.
    const cal = await calendarSettings(orgId)
    const offDay = (await offDaysForMonth(orgId, from.slice(0, 7))).get(uid)
    const offDayLater = (await offDaysForMonth(orgId, to.slice(0, 7))).get(uid)
    const skipped: string[] = []
    const wanted: string[] = []
    for (const date of eachDate(from, to)) {
      if (!employedOn(worker, date)) { skipped.push(date); continue }
      const own = date.slice(0, 7) === from.slice(0, 7) ? offDay : offDayLater
      if (isNonWorkingDay(date, own, cal.holidays, true)) { skipped.push(date); continue }
      wanted.push(date)
    }
    if (!wanted.length) { res.status(400).json({ error: 'no_working_days', skipped }); return }

    // Every day of the application has to be available before any of it is written. A partly
    // granted stretch is worse than a refused one: the worker plans around days they were never
    // given, and nothing on either screen says which half is real.
    const existing = await AttendanceDay.find({ orgId, userId: uid, date: { $in: wanted } }).lean() as any[]
    for (const d of existing) {
      if (d.firstInAt || (d.workedMinutes ?? 0) > 0) {
        res.status(409).json({ error: 'day_has_punches', date: d.date }); return
      }
      if (d.dispositionSource === 'human') {
        res.status(409).json({ error: 'already_decided', date: d.date }); return
      }
      if (d.leaveRequest?.state === 'pending') { res.status(409).json({ error: 'already_requested', date: d.date }); return }
      if (d.wfhRequest?.state === 'pending') { res.status(409).json({ error: 'wfh_pending', date: d.date }); return }
    }

    const at = new Date()
    const groupId = new mongoose.Types.ObjectId().toString()
    const request = {
      state: 'pending', type: leaveType, reason, groupId,
      submittedBy: uid, submittedByName: byName, submittedAt: at,
    }
    // Upsert, because materialization deliberately stops at yesterday — leave applied for next
    // Tuesday has no row yet. Created in the same shape materialization would, so when that date
    // arrives nothing about the day looks hand-made.
    //
    // `any[]`, as materializeRange's own bulk ops are: the generated model type demands every
    // default-ed subdocument field on a $set, which would mean writing empty `note`/`byName` here
    // and claiming a decision exists before anyone has made one.
    const ops: any[] = wanted.map(date => ({
      updateOne: {
        filter: { orgId, userId: uid, date },
        update: {
          $setOnInsert: {
            orgId, userId: uid, userName: worker.userName || byName, date,
            status: 'absent', workedMinutes: 0, otMinutes: 0, exceptions: [],
            reviewState: 'clean', disposition: null, dispositionSource: 'auto',
            isTest: false, createdBy: uid,
          },
          $set: { leaveRequest: request },
          $push: { history: { event: 'leave_requested', by: uid, byName, at, note: [leaveType, reason].filter(Boolean).join(' · ') } },
        },
        upsert: true,
      },
    }))
    await AttendanceDay.bulkWrite(ops, { ordered: false })

    const days = await groupDays(orgId, groupId)
    void notifyLeaveRequest(orgId, days, 'submitted')
    res.json({ groupId, days: days.map(serializeDay), skipped })
  } catch (err) {
    console.error('[attendance] leave request failed', err)
    res.status(500).json({ error: 'leave_request_failed' })
  }
})

// GET /api/attendance/leave-request/mine — the worker's own applications, newest first.
// Declared BEFORE the parameterised decide/withdraw routes: Express matches in order.
router.get('/leave-request/mine', requireAuth, async (_req, res) => {
  const orgId = res.locals.orgId as string
  try {
    const days = await AttendanceDay.find({
      orgId, userId: res.locals.uid, 'leaveRequest.state': { $ne: null },
    }).sort({ date: -1 }).limit(90).lean() as any[]
    res.json({ days: days.map(serializeDay) })
  } catch (err) {
    console.error('[attendance] leave mine failed', err)
    res.status(500).json({ error: 'attendance_load_failed' })
  }
})

// GET /api/attendance/leave-request — everything waiting on a decision, oldest first.
//
// Open to every attendance role, not just the approvers: a supervisor has to know who is off next
// week to plan the floor, and that is a different question from who may grant it. `canApprove`
// says which of the two the caller is; the decide route below is the real gate.
router.get('/leave-request', requireAuth, async (_req, res) => {
  if (!canReview(res)) { res.status(403).json({ error: 'forbidden' }); return }
  const orgId = res.locals.orgId as string
  try {
    const days = await AttendanceDay.find({ orgId, 'leaveRequest.state': 'pending' })
      .sort({ date: 1, userName: 1 }).limit(500).lean() as any[]
    // The balance each applicant would be left with, so the approver decides with the number in
    // front of them. Not a gate: a balance is allowed to go negative (services/leave.ts), because
    // leave is granted on the approver's judgement and not on what the ledger says.
    const balances = await balancesFor(orgId, [...new Set(days.map(d => d.userId))])
    res.json({
      canApprove: canApproveLeave(res),
      days: days.map(serializeDay),
      balances: Object.fromEntries(balances),
    })
  } catch (err) {
    console.error('[attendance] leave queue failed', err)
    res.status(500).json({ error: 'attendance_load_failed' })
  }
})

// POST /api/attendance/leave-request/:groupId/decide  { action: 'approved'|'rejected', note? }
//
// Decides the whole APPLICATION — every pending day that carries this groupId. Approval is what
// makes the days paid leave and what spends the balance; nothing else does.
router.post('/leave-request/:groupId/decide', requireAuth, async (req, res) => {
  if (!canApproveLeave(res)) { res.status(403).json({ error: 'forbidden' }); return }
  const orgId = res.locals.orgId as string
  const uid = res.locals.uid as string
  const byName = (res.locals.displayName as string) || ''
  const action = req.body?.action
  const note = typeof req.body?.note === 'string' ? req.body.note.trim().slice(0, 300) : ''
  if (action !== 'approved' && action !== 'rejected') { res.status(400).json({ error: 'invalid_action' }); return }

  try {
    const all = await groupDays(orgId, String(req.params.groupId))
    const pending = all.filter(d => d.leaveRequest?.state === 'pending')
    if (!all.length) { res.status(404).json({ error: 'not_found' }); return }
    if (!pending.length) { res.status(409).json({ error: 'not_pending' }); return }
    if (pending.some(d => ownDay(res, d.userId))) { res.status(403).json({ error: 'own_attendance' }); return }
    if (await PayrollMonth.exists({ orgId, month: { $in: [...new Set(pending.map(d => String(d.date).slice(0, 7)))] } })) {
      res.status(409).json({ error: 'month_closed' }); return
    }

    const at = new Date()
    for (const day of pending) {
      const type = day.leaveRequest?.type as LeaveType | undefined
      const set: Record<string, unknown> = {
        'leaveRequest.state': action, 'leaveRequest.by': uid,
        'leaveRequest.byName': byName, 'leaveRequest.at': at, 'leaveRequest.note': note,
      }
      if (action === 'approved') {
        // Written as a HUMAN disposition so no recompute and no materialization can undo it — the
        // same guarantee that protects an approved WFH day. Rejection deliberately writes none: the
        // day goes back to undecided, which is where the ordinary confirm queue picks it up.
        set.disposition = 'approved_leave'
        set.dispositionSource = 'human'
        set.dispositionBy = uid
        set.dispositionByName = byName
        set.dispositionAt = at
        set.leaveType = type ?? null
        set.unauthorisedReason = null
      }
      // Conditioned on still being pending — two approvers acting at once must not both apply, and
      // a second application must not debit the balance twice.
      const r = await AttendanceDay.updateOne(
        { _id: day._id, orgId, 'leaveRequest.state': 'pending' },
        {
          $set: set,
          $push: {
            history: {
              event: action === 'approved' ? 'leave_approved' : 'leave_rejected',
              by: uid, byName, at, note,
            },
          },
        },
      )
      if (!r.modifiedCount) continue
      // The balance moves only after the day is safely recorded, and only for a real approval. A
      // rejected day never was leave, so it must not cost one.
      if (action === 'approved' && type) await debitLeaveDay({ ...day, orgId }, type, uid)
    }

    const days = await groupDays(orgId, String(req.params.groupId))
    void notifyLeaveRequest(orgId, days, action)
    res.json({ days: days.map(serializeDay) })
  } catch (err) {
    console.error('[attendance] leave decide failed', err)
    res.status(500).json({ error: 'leave_decide_failed' })
  }
})

// POST /api/attendance/leave-request/:groupId/withdraw
// The worker cancels their own pending application — plans change, and a request left to be
// rejected sits in somebody's queue blocking a month close for nothing. Self-only and
// pending-only: once it is granted, giving the day back is the approver's decision, not a
// unilateral one (and the balance has already moved).
router.post('/leave-request/:groupId/withdraw', requireAuth, async (req, res) => {
  const orgId = res.locals.orgId as string
  const uid = res.locals.uid as string
  const byName = (res.locals.displayName as string) || ''
  try {
    const all = await groupDays(orgId, String(req.params.groupId))
    if (!all.length) { res.status(404).json({ error: 'not_found' }); return }
    if (all.some(d => d.userId !== uid)) { res.status(403).json({ error: 'not_yours' }); return }
    if (!all.some(d => d.leaveRequest?.state === 'pending')) { res.status(409).json({ error: 'not_pending' }); return }

    const at = new Date()
    await AttendanceDay.updateMany(
      { orgId, userId: uid, 'leaveRequest.groupId': String(req.params.groupId), 'leaveRequest.state': 'pending' },
      {
        $set: { 'leaveRequest.state': 'withdrawn', 'leaveRequest.at': at },
        $push: { history: { event: 'leave_withdrawn', by: uid, byName, at, note: '' } },
      },
    )
    res.json({ days: (await groupDays(orgId, String(req.params.groupId))).map(serializeDay) })
  } catch (err) {
    console.error('[attendance] leave withdraw failed', err)
    res.status(500).json({ error: 'leave_withdraw_failed' })
  }
})

export default router
