import { Router, Response } from 'express'
import { requireAuth, hasMoneyAccess } from '../middleware/auth'
import WorkerWage from '../models/WorkerWage'
import User from '../models/User'
import { wageForMonth, sumWagePool } from '../services/wages'
import { employedOn, employedInRange, orgToday } from '../services/attendanceCalendar'

// The worker wage register — a pure RATE BOOK (design doc §2). Money-gated (plant_manager /
// accountant) because it is pure ₹ — this is the base every payout is computed from, so who can
// change it is who can change everyone's pay.
//
// Rows are keyed on a Firebase uid, never on a typed name: a wage has to join to the person whose
// punches earn it. Adding a wage therefore picks from the org's users rather than free-texting a
// name (see GET /workers), and the request body is never trusted for orgId/userName.
//
// `effectiveMonth` is "applies from this month onward" — see services/wages.ts for the resolution
// rule. Changing a rate means adding a row for the month it takes effect, not editing history — a
// row is never rewritten in place, and there is no deactivate/activate: departure is `User.leftOn`,
// not a wage-row toggle (the roster pivot — see services/attendanceCalendar.ts employedOn).

const router = Router()
const money = (res: Response) => hasMoneyAccess(res)

// Re-exported so the historical import path keeps working; the implementation now lives in the
// service alongside the effective-dating rule it depends on.
export { sumWagePool } from '../services/wages'

/** 'YYYY-MM-DD' from whatever shape a User's Date field comes back as (or undefined if unset) —
 *  the same normalisation enrolledWorkers uses, so employedOn/employedInRange see the same strings
 *  everywhere. */
const dateKey = (d: unknown): string | undefined => (d ? new Date(d as any).toISOString().slice(0, 10) : undefined)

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
    // Re-read the underlying docs so the client gets a real _id. A row resolved from an earlier
    // month is flagged `inherited` — Editing it always upserts a NEW row for the viewed month
    // (POST /, below) rather than rewriting the older one, which would retroactively change a
    // month already paid.
    const ids = [...effective.values()].map(w => w.userId)
    const [docs, users] = await Promise.all([
      WorkerWage.find({ orgId, userId: { $in: ids } }).lean() as Promise<any[]>,
      User.find({ orgId, firebaseUid: { $in: ids } }).select('firebaseUid wageType').lean() as Promise<any[]>,
    ])
    const byKey = new Map(docs.map(d => [`${d.userId}|${d.effectiveMonth}`, d]))
    // Labelling/writing the correct rate field on the client needs the worker's CURRENT wageType,
    // not whichever field the resolved row happens to carry (see copy-last-month below for why
    // those can drift apart).
    const wageTypeByUid = new Map(users.map(u => [u.firebaseUid, u.wageType === 'daily' ? 'daily' : 'monthly']))

    const wages = [...effective.values()]
      .map(w => {
        const doc = byKey.get(`${w.userId}|${w.effectiveMonth}`)
        return {
          ...serialize({ ...doc, ...w, _id: doc?._id }),
          inherited: w.effectiveMonth !== month,
          wageType: wageTypeByUid.get(w.userId) ?? 'monthly',
        }
      })
      .sort((a, b) => (a.userName || '').localeCompare(b.userName || ''))

    // The register total — same daily-aware, `active`-agnostic pricing as MIS's `sumWagePool`
    // (services/wages.ts), reused rather than reimplemented a third time. Previously this summed
    // only `monthlyWage`, so a daily worker contributed ₹0 here even though their rate was just
    // entered on this exact page.
    const pool = await sumWagePool(orgId, month)
    res.json({ wages, pool })
  } catch (err) { console.error('[wages.list]', err); res.status(400).json({ error: 'wages_list_failed' }) }
})

// GET /api/reports/wages/workers — the pick-list for adding a wage: the EMPLOYED roster (Phase 1 —
// `joinedOn` set, and not past `leftOn`, as of today), each with whether a wage is already on file
// so the UI can steer to the ones without one. NOT `isActive` — that is app-login access, not
// employment (see services/attendanceCalendar.ts). Not month-scoped: this picker isn't viewed
// against a particular month in the UI, so "employed" means "employed right now".
//
// SHARED ROUTE: also the "who can I record a new advance for" picker on
// frontend/src/payroll/AdvancesPage.tsx (`fetchWageWorkers`). The isActive→employment switch below
// is intentional there too, not a side effect — an advance is money paid AGAINST future wages, so
// it should only be offered for someone actually on the roster, exactly like a wage row. It does
// NOT affect the advances list itself or recovering an existing advance (both come from
// GET /advances, independent of this endpoint), only who a brand-new advance can be recorded for.
router.get('/workers', requireAuth, async (_req, res) => {
  if (!money(res)) { res.status(403).json({ error: 'forbidden' }); return }
  try {
    const orgId = res.locals.orgId as string
    const today = await orgToday(orgId)
    const users = await User.find({ orgId, joinedOn: { $ne: null } })
      .select('firebaseUid displayName roles joinedOn leftOn wageType').sort({ displayName: 1 }).lean() as any[]
    const employed = users.filter(u => employedOn({ joinedOn: dateKey(u.joinedOn), leftOn: dateKey(u.leftOn) }, today))
    const withWage = new Set((await WorkerWage.distinct('userId', { orgId })).map(String))
    res.json({
      workers: employed.map(u => ({
        userId: u.firebaseUid, name: u.displayName, roles: u.roles,
        joinedOn: u.joinedOn ?? null, leftOn: u.leftOn ?? null,
        wageType: u.wageType === 'daily' ? 'daily' : 'monthly',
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

// There is deliberately no PATCH /:id. It used to correct an existing row in place — which meant
// "correct the CURRENT month's row" and "rewrite an OLDER row that still governs several later
// months" were the same code path, indistinguishable by the caller. Design doc §2: "Editing is
// always 'set the rate effective this month'... History is never rewritten by an edit." Every edit
// now goes through POST / above, which upserts by (userId, effectiveMonth) — correcting the row
// for the viewed month if one already exists there, or creating one if not. There is also no
// deactivate/activate: a wage row is never turned off; departure is `User.leftOn`.

// POST /api/reports/wages/copy-last-month?month=YYYY-MM
// The bulk "same rates as last month" action. For every worker employed in `month` (Phase 1
// roster) who does NOT yet have a row stamped to `month`, create one carrying forward their latest
// prior rate. Idempotent (a worker who already has a `month` row — including one this same call
// created moments ago — is skipped on re-run) and skips a departed worker outright (not employed
// in `month` ⇒ not in scope).
router.post('/copy-last-month', requireAuth, async (req, res) => {
  if (!money(res)) { res.status(403).json({ error: 'forbidden' }); return }
  try {
    const orgId = res.locals.orgId as string
    const month = String(req.query.month || req.body?.month || '')
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) { res.status(400).json({ error: 'wages_invalid' }); return }

    const monthStart = `${month}-01`
    const nextMonth = new Date(Date.parse(`${monthStart}T00:00:00Z`))
    nextMonth.setUTCMonth(nextMonth.getUTCMonth() + 1)
    const monthEnd = new Date(nextMonth.getTime() - 86_400_000).toISOString().slice(0, 10)

    // The roster for THIS month — not gated on already having a wage row, since the entire point is
    // to find workers without one yet and fill them in.
    const users = await User.find({ orgId, joinedOn: { $ne: null } })
      .select('firebaseUid joinedOn leftOn').lean() as any[]
    const employed = users.filter(u => employedInRange({ joinedOn: dateKey(u.joinedOn), leftOn: dateKey(u.leftOn) }, monthStart, monthEnd))
    if (!employed.length) { res.json({ copied: 0 }); return }

    // Skip anyone who already has a row STAMPED to this exact month — an inherited effective rate
    // is exactly the gap this action exists to fill, so "already has a row" means a literal one.
    const already = new Set(
      (await WorkerWage.find({ orgId, userId: { $in: employed.map(u => u.firebaseUid) }, effectiveMonth: month })
        .distinct('userId')).map(String),
    )
    const missing = employed.filter(u => !already.has(u.firebaseUid))
    if (!missing.length) { res.json({ copied: 0 }); return }

    const effective = await wageForMonth(orgId, month)   // latest prior rate per worker, whatever it is
    let copied = 0
    for (const u of missing) {
      const prior = effective.get(u.firebaseUid)
      if (!prior) continue   // never had a rate at all — nothing to copy; stays a "no wage on file" gap

      // Copy forward whichever field the prior row ACTUALLY carried — not whichever field the
      // worker's CURRENT wageType would pick. `prior.type` is resolved from the worker's present
      // wageType (services/wages.ts), so if wageType changed since the prior row was written,
      // `prior.type` and the row's real populated field can disagree; this action's job is literal
      // carry-forward ("inheriting the latest prior rate" — design doc §2), not silently
      // reconciling a wageType change. A resulting mismatch surfaces the same way it already would
      // have for payroll: via the worker's rate not matching their current type, not via this
      // action guessing which one the operator meant.
      const set: Record<string, unknown> = { dailyHours: prior.dailyHours, userName: prior.userName }
      if (prior.monthlyWage != null) set.monthlyWage = prior.monthlyWage
      if (prior.dailyRate != null) set.dailyRate = prior.dailyRate
      if (set.monthlyWage == null && set.dailyRate == null) continue

      await WorkerWage.findOneAndUpdate(
        { orgId, userId: u.firebaseUid, effectiveMonth: month },
        { $set: set, $setOnInsert: { orgId, userId: u.firebaseUid, effectiveMonth: month, createdBy: res.locals.uid } },
        { upsert: true, new: true, runValidators: true, setDefaultsOnInsert: true },
      )
      copied++
    }
    res.json({ copied })
  } catch (err) { console.error('[wages.copyLastMonth]', err); res.status(400).json({ error: 'wages_copy_failed' }) }
})

export default router
