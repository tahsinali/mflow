import { Router, Response } from 'express'
import { requireAuth, hasMoneyAccess } from '../middleware/auth'
import WorkerWage from '../models/WorkerWage'
import User from '../models/User'
import { wageForMonth } from '../services/wages'

// The worker wage register. Money-gated (plant_manager / accountant) because it is pure ₹ — this
// is the base every payout is computed from, so who can change it is who can change everyone's pay.
//
// Rows are keyed on a Firebase uid, never on a typed name: a wage has to join to the person whose
// punches earn it. Adding a wage therefore picks from the org's users rather than free-texting a
// name (see GET /workers), and the request body is never trusted for orgId/userName.
//
// `effectiveMonth` is "applies from this month onward" — see services/wages.ts for the resolution
// rule. Changing a rate means adding a row for the month it takes effect, not editing history.

const router = Router()
const money = (res: Response) => hasMoneyAccess(res)

// Re-exported so the historical import path keeps working; the implementation now lives in the
// service alongside the effective-dating rule it depends on.
export { sumWagePool } from '../services/wages'

const serialize = (w: any) => ({
  _id: String(w._id),
  userId: w.userId,
  userName: w.userName ?? '',
  monthlyWage: w.monthlyWage,
  dailyRate: w.dailyRate,
  dailyHours: w.dailyHours ?? 8,
  effectiveMonth: w.effectiveMonth,
  active: w.active !== false,
})

// GET /api/reports/wages?month=YYYY-MM
// Returns the EFFECTIVE wage per worker for the month (which may come from an earlier month's row),
// not just rows literally stamped with that month — otherwise the page reads as "no wages set" in
// every month where nobody re-entered them.
router.get('/', requireAuth, async (req, res) => {
  if (!money(res)) { res.status(403).json({ error: 'forbidden' }); return }
  try {
    const orgId = res.locals.orgId as string
    const month = String(req.query.month || '')
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) { res.json({ wages: [], pool: 0 }); return }

    const effective = await wageForMonth(orgId, month)
    // Re-read the underlying docs so the client gets a real _id to PATCH. A row resolved from an
    // earlier month is flagged `inherited` — editing it must create a NEW row for the viewed month
    // rather than rewriting the older one, which would retroactively change a month already paid.
    const ids = [...effective.values()].map(w => w.userId)
    const docs = await WorkerWage.find({ orgId, userId: { $in: ids } }).lean() as any[]
    const byKey = new Map(docs.map(d => [`${d.userId}|${d.effectiveMonth}`, d]))

    const wages = [...effective.values()]
      .map(w => {
        const doc = byKey.get(`${w.userId}|${w.effectiveMonth}`)
        return { ...serialize({ ...doc, ...w, _id: doc?._id }), inherited: w.effectiveMonth !== month }
      })
      .sort((a, b) => (a.userName || '').localeCompare(b.userName || ''))

    const pool = wages.filter(w => w.active).reduce((s, w) => s + (Number(w.monthlyWage) || 0), 0)
    res.json({ wages, pool })
  } catch (err) { console.error('[wages.list]', err); res.status(400).json({ error: 'wages_list_failed' }) }
})

// GET /api/reports/wages/workers — the pick-list for adding a wage: active org users, each with
// whether a wage is already on file, so the UI can steer to the ones without one.
router.get('/workers', requireAuth, async (_req, res) => {
  if (!money(res)) { res.status(403).json({ error: 'forbidden' }); return }
  try {
    const orgId = res.locals.orgId as string
    const users = await User.find({ orgId, isActive: true })
      .select('firebaseUid displayName roles joinedOn leftOn').sort({ displayName: 1 }).lean() as any[]
    const withWage = new Set((await WorkerWage.distinct('userId', { orgId })).map(String))
    res.json({
      workers: users.map(u => ({
        userId: u.firebaseUid, name: u.displayName, roles: u.roles,
        joinedOn: u.joinedOn ?? null, leftOn: u.leftOn ?? null,
        hasWage: withWage.has(u.firebaseUid),
      })),
    })
  } catch (err) { console.error('[wages.workers]', err); res.status(400).json({ error: 'wages_list_failed' }) }
})

// POST /api/reports/wages  { userId, monthlyWage?, dailyRate?, dailyHours?, effectiveMonth }
// Upserts the (worker, month) rate — re-submitting the same month corrects that month's row rather
// than colliding on the unique index.
//
// Which rate field is required is decided by the worker's User.wageType, not by which the caller
// happened to send — a daily worker's row takes `dailyRate`, everyone else's (monthly, and
// 'hourly' which stays unused — see design doc §3) takes `monthlyWage`. The row's other rate field
// is explicitly cleared so a row never carries both, which is what `services/wages.ts` and
// `computeMonth` branch on.
router.post('/', requireAuth, async (req, res) => {
  if (!money(res)) { res.status(403).json({ error: 'forbidden' }); return }
  try {
    const orgId = res.locals.orgId as string
    const { userId, monthlyWage, dailyRate, effectiveMonth, dailyHours } = req.body ?? {}
    if (!userId || !effectiveMonth) { res.status(400).json({ error: 'wages_invalid' }); return }
    if (typeof effectiveMonth !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])$/.test(effectiveMonth)) {
      res.status(400).json({ error: 'wages_invalid' }); return
    }
    const hours = dailyHours == null ? 8 : Number(dailyHours)
    if (!Number.isFinite(hours) || hours < 1 || hours > 24) { res.status(400).json({ error: 'wages_invalid' }); return }

    // The worker must exist in THIS org — otherwise a uid from another tenant could be paid here.
    const worker = await User.findOne({ orgId, firebaseUid: String(userId) })
      .select('displayName wageType').lean() as any
    if (!worker) { res.status(400).json({ error: 'unknown_worker' }); return }

    const isDaily = worker.wageType === 'daily'
    const set: Record<string, unknown> = { dailyHours: hours, userName: worker.displayName }
    if (isDaily) {
      if (dailyRate == null) { res.status(400).json({ error: 'wages_invalid' }); return }
      const rate = Number(dailyRate)
      if (!Number.isFinite(rate) || rate < 0) { res.status(400).json({ error: 'wages_invalid' }); return }
      set.dailyRate = rate
    } else {
      if (monthlyWage == null) { res.status(400).json({ error: 'wages_invalid' }); return }
      const wage = Number(monthlyWage)
      if (!Number.isFinite(wage) || wage < 0) { res.status(400).json({ error: 'wages_invalid' }); return }
      set.monthlyWage = wage
    }

    const doc = await WorkerWage.findOneAndUpdate(
      { orgId, userId: String(userId), effectiveMonth: String(effectiveMonth) },
      {
        $set: set,
        $unset: { [isDaily ? 'monthlyWage' : 'dailyRate']: 1 },
        $setOnInsert: { orgId, userId: String(userId), effectiveMonth: String(effectiveMonth), createdBy: res.locals.uid },
      },
      { upsert: true, new: true, runValidators: true, setDefaultsOnInsert: true },
    )
    res.status(201).json(serialize(doc))
  } catch (err) { console.error('[wages.create]', err); res.status(400).json({ error: 'wages_create_failed' }) }
})

// PATCH /api/reports/wages/:id — corrects an existing row in place. Note this DOES rewrite history
// for the months that row governs; to change a rate going forward, POST a row for the new month.
router.patch('/:id', requireAuth, async (req, res) => {
  if (!money(res)) { res.status(403).json({ error: 'forbidden' }); return }
  try {
    const orgId = res.locals.orgId as string
    const existing = await WorkerWage.findOne({ _id: req.params.id, orgId }).select('userId').lean() as any
    if (!existing) { res.status(404).json({ error: 'not_found' }); return }
    // Which rate field a correction may touch is still decided by the worker's CURRENT wageType —
    // a monthlyWage correction on a now-daily worker's row (or vice versa) is rejected rather than
    // silently populating the wrong field.
    const worker = await User.findOne({ orgId, firebaseUid: existing.userId }).select('wageType').lean() as any
    const isDaily = worker?.wageType === 'daily'

    const set: Record<string, unknown> = {}
    let rateTouched = false
    if (req.body?.monthlyWage != null) {
      if (isDaily) { res.status(400).json({ error: 'wages_invalid' }); return }
      const wage = Number(req.body.monthlyWage)
      if (!Number.isFinite(wage) || wage < 0) { res.status(400).json({ error: 'wages_invalid' }); return }
      set.monthlyWage = wage
      rateTouched = true
    }
    if (req.body?.dailyRate != null) {
      if (!isDaily) { res.status(400).json({ error: 'wages_invalid' }); return }
      const rate = Number(req.body.dailyRate)
      if (!Number.isFinite(rate) || rate < 0) { res.status(400).json({ error: 'wages_invalid' }); return }
      set.dailyRate = rate
      rateTouched = true
    }
    if (req.body?.dailyHours != null) {
      const hours = Number(req.body.dailyHours)
      if (!Number.isFinite(hours) || hours < 1 || hours > 24) { res.status(400).json({ error: 'wages_invalid' }); return }
      set.dailyHours = hours
    }
    if (req.body?.active != null) set.active = !!req.body.active
    if (!Object.keys(set).length) { res.status(400).json({ error: 'wages_invalid' }); return }

    // Mirror POST: whenever a rate is actually written, clear the OTHER type's field too, so a row
    // can never end up carrying both — e.g. a worker flipped daily→monthly on the Employees page,
    // then corrected here, must not keep a stale `dailyRate` sitting on what is now a monthly row.
    const update: Record<string, unknown> = { $set: set }
    if (rateTouched) update.$unset = { [isDaily ? 'monthlyWage' : 'dailyRate']: 1 }

    const doc = await WorkerWage.findOneAndUpdate({ _id: req.params.id, orgId }, update, { new: true, runValidators: true })
    if (!doc) { res.status(404).json({ error: 'not_found' }); return }
    res.json(serialize(doc))
  } catch (err) { console.error('[wages.patch]', err); res.status(400).json({ error: 'wages_patch_failed' }) }
})

export default router
