import { Router, Response } from 'express'
import AttendancePunch from '../models/AttendancePunch'
import AttendanceDay from '../models/AttendanceDay'
import User from '../models/User'
import { requireAuth, hasRole } from '../middleware/auth'
import { attendanceSettings, classifyLocation, punchDecision, localDateKey, recomputeAround, recomputeDay, openSessionStaleAfterMs } from '../services/attendance'
import { materializeQueueWindow, orgToday, shiftDate, QUEUE_LOOKBACK_DAYS } from '../services/attendanceCalendar'
import { DISPOSITIONS, UNAUTHORISED_REASONS } from '../models/AttendanceDay'
import { otState, otEligible, submitOt } from '../services/otApproval'
import { ATTENDANCE_MANAGEMENT_ROLES } from '../services/roles'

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

    res.json({
      state: last?.type === 'in' ? 'in' : 'out',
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

// GET /api/attendance/review?state=open&from=YYYY-MM-DD&to=YYYY-MM-DD
router.get('/review', requireAuth, async (req, res) => {
  if (!canReview(res)) { res.status(403).json({ error: 'forbidden' }); return }
  const orgId = res.locals.orgId as string
  try {
    const state = typeof req.query.state === 'string' ? req.query.state : 'open'
    const q: any = { orgId }
    if (state !== 'all') q.reviewState = state
    if (typeof req.query.from === 'string') q.date = { ...(q.date ?? {}), $gte: req.query.from }
    if (typeof req.query.to === 'string') q.date = { ...(q.date ?? {}), $lte: req.query.to }
    const days = await AttendanceDay.find(q).sort({ date: -1, userName: 1 }).limit(500).lean() as any[]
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

    res.json({ days: days.map(serializeDay), today, oldest: days[0]?.date ?? null })
  } catch (err) {
    console.error('[attendance] queue failed', err)
    res.status(500).json({ error: 'attendance_load_failed' })
  }
})

// POST /api/attendance/day/:id/disposition
//   { disposition, unauthorisedReason?, note? }
// Records what a day is WORTH. Distinct from /review/:id/resolve, which settles what the punches
// mean; a day can need both (an irregular day still has to be classified for pay).
router.post('/day/:id/disposition', requireAuth, async (req, res) => {
  if (!canReview(res)) { res.status(403).json({ error: 'forbidden' }); return }
  const orgId = res.locals.orgId as string
  const uid = res.locals.uid as string
  const byName = (res.locals.displayName as string) || ''
  const disposition = req.body?.disposition
  const reason = req.body?.unauthorisedReason ?? null

  if (!DISPOSITIONS.includes(disposition)) { res.status(400).json({ error: 'invalid_disposition' }); return }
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
    const note = typeof req.body?.note === 'string' ? req.body.note.trim().slice(0, 500) : ''
    const changing = day.dispositionSource === 'human' && day.disposition !== disposition
    const at = new Date()

    await AttendanceDay.updateOne(
      { _id: day._id, orgId },
      {
        $set: {
          disposition, unauthorisedReason: disposition === 'unauthorised_leave' ? reason : null,
          dispositionSource: 'human', dispositionNote: note,
          dispositionBy: uid, dispositionByName: byName, dispositionAt: at,
        },
        $push: {
          history: {
            event: changing ? 'disposition_changed' : 'dispositioned',
            by: uid, byName, at,
            note: [disposition, reason, note].filter(Boolean).join(' · '),
          },
        },
      },
    )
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

export default router
