import { Router, Response } from 'express'
import LeaveLedger from '../models/LeaveLedger'
import { requireAuth, hasRole } from '../middleware/auth'
import { HR_WAGES_ROLES } from '../services/roles'
import { enrolledWorkers } from '../services/attendanceCalendar'
import { wageTypesForWorkers } from '../services/wages'
import {
  accrueThrough, balancesFor, balanceFor, leavePolicy, LEAVE_TYPES, type LeaveType,
} from '../services/leave'

// Casual and annual leave balances — HR's tab, plus each worker's own view of their own balance.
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

    res.json({
      policy,
      // Surfaced rather than silently doing nothing: an org that set accrual RATES but no start
      // month accrues nothing at all, forever, and the only symptom would be balances that never
      // move. See services/leave.ts accrueThrough.
      accrualUnconfigured: accrual.blocked === 'no_accrual_from',
      workers: monthly.map(w => ({
        userId: w.userId,
        userName: w.userName,
        joinedOn: w.joinedOn,
        leftOn: w.leftOn ?? null,
        balance: balances.get(w.userId) ?? { casual: 0, annual: 0 },
      })),
    })
  } catch (err) {
    console.error('[leave] roster failed', err)
    res.status(500).json({ error: 'leave_load_failed' })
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
