import { Router, Response } from 'express'
import LeaveLedger from '../models/LeaveLedger'
import AttendanceDay from '../models/AttendanceDay'
import Organization from '../models/Organization'
import { requireAuth, hasRole } from '../middleware/auth'
import { HR_WAGES_ROLES } from '../services/roles'
import { enrolledWorkers, orgToday } from '../services/attendanceCalendar'
import { wageTypesForWorkers } from '../services/wages'
import {
  accrueThrough, balancesFor, balanceFor, leavePolicy, eachMonth, prevMonth, rateField, zeroRates,
  LEAVE_TYPES, type LeaveType,
} from '../services/leave'

// Leave balances — HR's tab, plus each worker's own view of their own balance. The types are
// services/leave.ts LEAVE_TYPES (casual, annual, sick); nothing here enumerates them.
//
// A balance is never stored; it is the sum of LeaveLedger. Accrual is driven from the reads here
// (services/leave.ts accrueThrough explains why it is not on a timer), so simply opening this page
// brings every worker's balance up to date.

const router = Router()

const canManage = (res: Response) => HR_WAGES_ROLES.some(r => hasRole(res, r))

// GET /api/hr/leave/me — the caller's own balance. Open to any authenticated user: a worker seeing
// their own leave is not an HR surface, it is the same self-service as My Wage.
router.get('/me', requireAuth, async (_req, res) => {
  const orgId = res.locals.orgId as string
  const uid = res.locals.uid as string
  try {
    await accrueThrough(orgId, uid)
    res.json({ balance: await balanceFor(orgId, uid) })
  } catch (err) {
    console.error('[leave] my balance failed', err)
    res.status(500).json({ error: 'leave_load_failed' })
  }
})

// GET /api/hr/leave — the roster. Monthly employees only: a daily wager earns per day present, so
// leave of any kind already pays them nothing and a balance would price nothing.
router.get('/', requireAuth, async (_req, res) => {
  if (!canManage(res)) { res.status(403).json({ error: 'forbidden' }); return }
  const orgId = res.locals.orgId as string
  try {
    const accrual = await accrueThrough(orgId, res.locals.uid as string)
    const [policy, workers] = await Promise.all([leavePolicy(orgId), enrolledWorkers(orgId)])
    const wageTypes = await wageTypesForWorkers(orgId, workers.map(w => w.userId))
    const monthly = workers.filter(w => (wageTypes.get(w.userId) ?? 'monthly') !== 'daily')
    const balances = await balancesFor(orgId, monthly.map(w => w.userId))

    // Paid-leave days recorded while tracking was OFF. They carry no `leaveType`, so they debited
    // nothing and still cost nothing — which is correct for the months before the org adopted the
    // feature, and wrong for the ones after. Listed from the accrual start month onward only, so
    // switching leave on in September never reaches back into August's settled record (Shobhit,
    // 2026-09-21: "august leaves to stay untouched, september leaves is something that the hr
    // tags"). Re-picking the balance on the month grid is what fixes one — that path already
    // debits (routes/attendance.ts /disposition), so this is a to-do list, not a second writer.
    const untypedDays = policy.accrualFrom
      ? (await AttendanceDay.find({
          orgId,
          userId: { $in: monthly.map(w => w.userId) },
          disposition: 'approved_leave',
          leaveType: null,
          date: { $gte: `${policy.accrualFrom}-01` },
        }).sort({ date: 1 }).limit(200).select('userId userName date').lean() as any[])
      : []

    res.json({
      policy,
      untypedDays: untypedDays.map(d => ({
        _id: String(d._id), userId: d.userId, userName: d.userName ?? '', date: d.date,
      })),
      // Surfaced rather than silently doing nothing: an org that set accrual RATES but no start
      // month accrues nothing at all, forever, and the only symptom would be balances that never
      // move. See services/leave.ts accrueThrough.
      accrualUnconfigured: accrual.blocked === 'no_accrual_from',
      workers: monthly.map(w => ({
        userId: w.userId,
        userName: w.userName,
        joinedOn: w.joinedOn,
        leftOn: w.leftOn ?? null,
        balance: balances.get(w.userId) ?? zeroRates(),
      })),
    })
  } catch (err) {
    console.error('[leave] roster failed', err)
    res.status(500).json({ error: 'leave_load_failed' })
  }
})

// PATCH /api/hr/leave/policy  { <type>PerMonth?…, accrualFrom?, wfhBackdateDays?, confirm? }
//
// THE SWITCH THAT TURNS LEAVE ON. Until this is written the whole feature is inert and silently so:
// accrual is gated on `accrualFrom` (services/leave.ts accrueThrough) and so is whether a paid-leave
// day draws on a balance at all (leaveTrackingEnabled), so an org that never set a policy accrues
// nothing, debits nothing, and shows balances that never move. That is exactly what happened here —
// the ledger, the accrual and the debit all shipped and tested in August 2026 with no way for
// anybody to switch them on, so they sat dark until 2026-09-21.
//
// Rates are in `settings.leave` rather than per worker because that is the org default; individual
// overrides live on WorkerWage (effective-dated) and are edited on the Employees page.
router.patch('/policy', requireAuth, async (req, res) => {
  if (!canManage(res)) { res.status(403).json({ error: 'forbidden' }); return }
  const orgId = res.locals.orgId as string
  const body = req.body ?? {}
  const set: Record<string, unknown> = {}

  // Halves are allowed — a mill that gives 18 days a year is 1.5 a month, and pro-rata accrual
  // already produces halves (services/leave.ts accrualForMonth).
  const rate = (v: unknown) => {
    const n = Number(v)
    return Number.isFinite(n) && n >= 0 && n <= 31 && (n * 2) % 1 === 0 ? n : null
  }
  // Every type's rate, derived from the type list rather than enumerated — adding a leave type
  // must not mean remembering to widen this loop.
  for (const type of LEAVE_TYPES) {
    const key = rateField(type)
    if (body[key] === undefined) continue
    const n = rate(body[key])
    if (n === null) { res.status(400).json({ error: 'invalid_rate', type }); return }
    set[`settings.leave.${key}`] = n
  }

  if (body.wfhBackdateDays !== undefined) {
    const d = Number(body.wfhBackdateDays)
    if (!Number.isInteger(d) || d < 0 || d > 60) { res.status(400).json({ error: 'invalid_backdate_days' }); return }
    set['settings.leave.wfhBackdateDays'] = d
  }

  try {
    const current = await leavePolicy(orgId)
    const thisMonth = (await orgToday(orgId)).slice(0, 7)

    if (body.accrualFrom !== undefined) {
      const from = String(body.accrualFrom ?? '')
      if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(from)) { res.status(400).json({ error: 'invalid_accrual_from' }); return }
      // Bounded both ways. A floor in the distant past back-credits a windfall the moment the next
      // page loads; one in the distant future is a typo that accrues nothing, forever, with no
      // symptom but balances that never move — the very failure this route exists to end.
      const horizon = `${Number(thisMonth.slice(0, 4)) + 1}-${thisMonth.slice(5, 7)}`
      if (from < '2020-01' || from > horizon) { res.status(400).json({ error: 'accrual_from_out_of_range' }); return }

      // Accrual is driven on READ and credits every fully-elapsed month at once, so moving this
      // floor backwards hands the whole roster a windfall on the next page load. Not refused — HR
      // may legitimately be adopting the feature mid-year — but never done by accident: the caller
      // is told how many months it would credit and has to say yes.
      const months = eachMonth(from, prevMonth(thisMonth)).length
      if (months > 1 && from !== current.accrualFrom && body.confirm !== true) {
        res.status(409).json({ error: 'confirm_backfill', months })
        return
      }
      set['settings.leave.accrualFrom'] = from
    }

    if (!Object.keys(set).length) { res.status(400).json({ error: 'nothing_to_update' }); return }
    await Organization.updateOne({ slug: orgId }, { $set: set })

    // Credit immediately rather than on the next page load, so the person who just set the policy
    // sees what it did — the whole reason this feature went unnoticed for six weeks is that its
    // effects were invisible.
    const accrual = await accrueThrough(orgId, res.locals.uid as string)
    res.json({ policy: await leavePolicy(orgId), credited: accrual.credited })
  } catch (err) {
    console.error('[leave] policy update failed', err)
    res.status(500).json({ error: 'leave_policy_failed' })
  }
})

// GET /api/hr/leave/:userId — one worker's ledger, newest first. The drill-down behind a balance:
// a number nobody can explain is a number nobody trusts.
router.get('/:userId', requireAuth, async (req, res) => {
  if (!canManage(res)) { res.status(403).json({ error: 'forbidden' }); return }
  const orgId = res.locals.orgId as string
  try {
    const entries = await LeaveLedger.find({ orgId, userId: String(req.params.userId) })
      .sort({ month: -1, createdAt: -1 }).limit(500).lean() as any[]
    res.json({
      balance: await balanceFor(orgId, String(req.params.userId)),
      entries: entries.map(e => ({
        _id: String(e._id),
        type: e.type, kind: e.kind, days: e.days,
        month: e.month, date: e.date ?? null,
        note: e.note ?? '', at: e.createdAt,
      })),
    })
  } catch (err) {
    console.error('[leave] ledger failed', err)
    res.status(500).json({ error: 'leave_load_failed' })
  }
})

// POST /api/hr/leave/:userId/entry  { type, kind: 'opening'|'adjustment', days, note? }
//
// The two things HR types in by hand:
//   opening    — the balance a worker already had when this feature shipped. The roster predates
//                the ledger, so without it everybody starts at zero.
//   adjustment — a correction, with a note saying why.
// Accruals and debits are never hand-written: they are owned by services/leave.ts, and letting them
// be typed in would put two sources behind one number.
router.post('/:userId/entry', requireAuth, async (req, res) => {
  if (!canManage(res)) { res.status(403).json({ error: 'forbidden' }); return }
  const orgId = res.locals.orgId as string
  const userId = String(req.params.userId)
  const type = req.body?.type
  const kind = req.body?.kind
  const days = Number(req.body?.days)
  const note = typeof req.body?.note === 'string' ? req.body.note.trim().slice(0, 300) : ''

  if (!LEAVE_TYPES.includes(type)) { res.status(400).json({ error: 'invalid_leave_type' }); return }
  if (kind !== 'opening' && kind !== 'adjustment') { res.status(400).json({ error: 'invalid_kind' }); return }
  // Signed on purpose — an adjustment has to be able to take days away as well as give them.
  // Half-days are allowed because accrual can produce them (a pro-rata joining month).
  if (!Number.isFinite(days) || days === 0 || Math.abs(days) > 365 || (days * 2) % 1 !== 0) {
    res.status(400).json({ error: 'invalid_days' }); return
  }
  // An adjustment with no reason is an unexplained change to someone's pay entitlement.
  if (kind === 'adjustment' && !note) { res.status(400).json({ error: 'note_required' }); return }

  try {
    const worker = (await enrolledWorkers(orgId)).find(w => w.userId === userId)
    if (!worker) { res.status(404).json({ error: 'not_on_roster' }); return }
    if ((await wageTypesForWorkers(orgId, [userId])).get(userId) === 'daily') {
      res.status(400).json({ error: 'daily_worker_has_no_balance' }); return
    }
    // One opening balance per worker per type, ever — a second one is a double credit, and the
    // thing it would be correcting is what `adjustment` is for.
    if (kind === 'opening') {
      const existing = await LeaveLedger.countDocuments({ orgId, userId, type, kind: 'opening' })
      if (existing) { res.status(409).json({ error: 'opening_already_set' }); return }
    }

    await LeaveLedger.create({
      orgId, userId, userName: worker.userName,
      type, kind, days,
      // Stamped to the worker's joining month for an opening balance (that is when it was true) and
      // to the current month for an adjustment.
      month: kind === 'opening' ? worker.joinedOn.slice(0, 7) : new Date().toISOString().slice(0, 7),
      note, isTest: false, createdBy: res.locals.uid,
    })
    res.json({ balance: await balanceFor(orgId, userId) })
  } catch (err) {
    console.error('[leave] entry failed', err)
    res.status(500).json({ error: 'leave_entry_failed' })
  }
})

export default router
