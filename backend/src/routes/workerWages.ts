import { Router, Response } from 'express'
import { requireAuth, hasRole } from '../middleware/auth'
import WorkerWage from '../models/WorkerWage'
import User from '../models/User'
import { wageForMonth, sumWagePool } from '../services/wages'
import { employedOn, orgToday, calendarSettings, monthBounds } from '../services/attendanceCalendar'
import { HR_WAGES_ROLES } from '../services/roles'
import { LEAVE_TYPES, rateField } from '../services/leave'

// The worker wage register — a pure RATE BOOK (design doc §2). Gated on HR_WAGES_ROLES
// (plant_manager + hr — services/roles.ts) because it is pure ₹ — this is the base every payout
// is computed from, so who can change it is who can change everyone's pay. Deliberately NARROWER
// than the app's general money surface (`hasMoneyAccess` = plant_manager | accountant):
// accountant does not get this, an HR-Ops-specific gate, not the shared app-wide default
// (Tahsin, 2026-08-18).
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
const money = (res: Response) => HR_WAGES_ROLES.some(r => hasRole(res, r))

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
  // Minutes since midnight, or undefined — no default to fall back on here, unlike dailyHours;
  // the org-wide shift window is the fallback, resolved at read time by whoever needs it
  // (services/attendance.ts shiftStartMinutesFor), not baked into every row.
  shiftStart: w.shiftStart,
  // Same "no fallback" story as shiftStart, but stricter: there is no org-level weekly off to fall
  // back to at all, so undefined here means the worker cannot be priced and the grid must flag it.
  weeklyOffDay: w.weeklyOffDay,
  absenceGraceDays: w.absenceGraceDays ?? 0,
  // Per-worker leave accrual, or null when this worker simply follows the org default. Null and 0
  // are DIFFERENT: 0 is an explicit decision that this person accrues nothing, and it has to
  // survive somebody later setting an org-wide rate.
  // Per-type accrual overrides, keyed off the type list — `null` means "use the org default".
  ...Object.fromEntries(LEAVE_TYPES.map(t => [rateField(t), w[rateField(t)] ?? null])),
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
    // not whichever field the resolved row happens to carry — a worker's wageType can change after
    // their latest rate row was written (e.g. flipped monthly→daily on Employees before a new daily
    // rate is entered), leaving the row's populated field out of step with their current type.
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
    // The month's holidays, so the grid can compute each worker's working-day count EXACTLY as
    // workingDaysForWorker does server-side. Without them the client would have to approximate the
    // divisor it displays next to every rate — and the divisor is the whole point of showing it.
    const { first, last } = monthBounds(month)
    const cal = await calendarSettings(orgId)
    const holidays = [...cal.holidays].filter(d => d >= first && d <= last).sort()
    res.json({ wages, pool, holidays })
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

// ── writing a rate row ───────────────────────────────────────────────────────
//
// ONE implementation, shared by the single POST and the bulk endpoint below. The three-state
// contract on `shiftStart` / `weeklyOffDay` (key absent = leave alone, `null` = clear, number = set)
// has to mean the same thing in both, and two hand-rolled copies is exactly how they drift.

type RowResult = { ok: true } | { ok: false; error: string }

/** Parse a three-state optional minute/day field. Returns the value to $set, whether to $unset, or
 *  an error. `undefined` (key absent) means neither — leave whatever the row already has. */
function threeState(raw: unknown, min: number, max: number, allowHalves = false):
  { set?: number; clear?: boolean; error?: string } {
  if (raw === null) return { clear: true }
  if (raw === undefined) return {}
  const n = Number(raw)
  if (!Number.isFinite(n) || n < min || n > max) return { error: 'wages_invalid' }
  // Whole numbers everywhere except leave accrual, where 1.5 days a month is an ordinary policy.
  // Anything finer than a half is rejected: accrual rounds to halves, so a third of a day would
  // silently disappear.
  const ok = allowHalves ? (n * 2) % 1 === 0 : Number.isInteger(n)
  if (!ok) return { error: 'wages_invalid' }
  return { set: n }
}

/** Upsert one worker's rate row for `effectiveMonth`, optionally flipping their wageType first.
 *  Never throws for bad input — returns a per-row result so a bulk save can report row 9 as failed
 *  without discarding rows 1-8. */
async function upsertWageRow(
  orgId: string, actorUid: string, effectiveMonth: string, row: any,
): Promise<RowResult> {
  const userId = String(row?.userId ?? '')
  if (!userId) return { ok: false, error: 'wages_invalid' }

  // The worker must exist in THIS org — otherwise a uid from another tenant could be paid here.
  const worker = await User.findOne({ orgId, firebaseUid: userId }).select('displayName').lean() as any
  if (!worker) return { ok: false, error: 'unknown_worker' }

  // BOTH wage types price off `monthlyWage` now: a daily worker earns monthlyWage / workingDays ×
  // daysPresent. The retired `dailyRate` is not accepted and is actively cleared off the row below,
  // so a legacy row cannot leave a stale per-day rate behind for something to read.
  //
  // The salary is OPTIONAL on the row (Shobhit, 2026-08-20). Week off, shift start, daily hours and
  // grace are roster facts that are settled BEFORE a rate is agreed, and requiring a salary to store
  // them left them unsettable for 16 of the mill's 17 daily workers — the grid dropped those rows
  // and still reported a successful save. Three-state, exactly like `shiftStart`/`weeklyOffDay`
  // below: a number sets it, `null` clears it, absent leaves it alone.
  //
  // A rate-less row is NOT a quiet ₹0 payslip. `openItems.workersWithoutWage` names anyone whose
  // `monthlyWage` is falsy and BLOCKS the month close, and `computeMonth` emits a zeroed line
  // flagged `missingWage` rather than a confident zero. What the row DOES do is enrol them —
  // `enrolledWorkers` reads `WorkerWage.distinct('userId')` — so their attendance materializes and
  // the gap becomes visible and blocking instead of invisible. That is the intended trade.
  let wageSet: number | undefined
  let wageClear = false
  if (row?.monthlyWage === null) {
    wageClear = true
  } else if (row?.monthlyWage !== undefined) {
    const n = Number(row.monthlyWage)
    if (!Number.isFinite(n) || n < 0) return { ok: false, error: 'wages_invalid' }
    wageSet = n
  }

  const hours = row?.dailyHours == null ? 8 : Number(row.dailyHours)
  if (!Number.isFinite(hours) || hours < 1 || hours > 24) return { ok: false, error: 'wages_invalid' }

  const grace = row?.absenceGraceDays == null ? 0 : Number(row.absenceGraceDays)
  if (!Number.isInteger(grace) || grace < 0 || grace > 31) return { ok: false, error: 'wages_invalid' }

  // Three-state like shiftStart / weeklyOffDay, and for the same reason: omit to leave alone, null
  // to fall back to the org default, a number to pin this worker's own rate. Halves allowed —
  // 1.5 days a month is an ordinary annual-leave policy.
  const leaveRates = LEAVE_TYPES.map(t => [t, threeState(row?.[rateField(t)], 0, 31, true)] as const)
  for (const [, r] of leaveRates) if (r.error) return { ok: false, error: r.error }

  const shift = threeState(row?.shiftStart, 0, 1439)
  if (shift.error) return { ok: false, error: shift.error }
  const off = threeState(row?.weeklyOffDay, 0, 6)
  if (off.error) return { ok: false, error: off.error }

  // wageType lives on User, not on the wage row. Written FIRST and in the same per-row unit as the
  // rate: the grid edits both together, and firing a separate profile PATCH per worker alongside a
  // bulk save would spread one logical change across two endpoints that can fail independently.
  if (row?.wageType !== undefined) {
    if (row.wageType !== 'daily' && row.wageType !== 'monthly') return { ok: false, error: 'wages_invalid' }
    await User.updateOne({ orgId, firebaseUid: userId }, { $set: { wageType: row.wageType } })
  }

  const set: Record<string, unknown> = {
    dailyHours: hours, absenceGraceDays: grace,
    userName: worker.displayName, updatedBy: actorUid,
  }
  if (wageSet !== undefined) set.monthlyWage = wageSet
  if (shift.set !== undefined) set.shiftStart = shift.set
  if (off.set !== undefined) set.weeklyOffDay = off.set
  for (const [t, r] of leaveRates) if (r.set !== undefined) set[rateField(t)] = r.set

  const unset: Record<string, 1> = { dailyRate: 1 }
  if (wageClear) unset.monthlyWage = 1
  if (shift.clear) unset.shiftStart = 1
  if (off.clear) unset.weeklyOffDay = 1
  for (const [t, r] of leaveRates) if (r.clear) unset[rateField(t)] = 1

  await WorkerWage.findOneAndUpdate(
    { orgId, userId, effectiveMonth },
    {
      $set: set,
      $unset: unset,
      $setOnInsert: { orgId, userId, effectiveMonth, createdBy: actorUid },
    },
    { upsert: true, new: true, runValidators: true, setDefaultsOnInsert: true },
  )
  return { ok: true }
}

const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/

// POST /api/reports/wages  { userId, monthlyWage?, dailyHours?, shiftStart?, weeklyOffDay?,
//                            absenceGraceDays?, effectiveMonth }
// Upserts the (worker, month) rate — re-submitting the same month corrects that month's row rather
// than colliding on the unique index.
router.post('/', requireAuth, async (req, res) => {
  if (!money(res)) { res.status(403).json({ error: 'forbidden' }); return }
  try {
    const orgId = res.locals.orgId as string
    const effectiveMonth = String(req.body?.effectiveMonth ?? '')
    if (!MONTH_RE.test(effectiveMonth)) { res.status(400).json({ error: 'wages_invalid' }); return }

    const r = await upsertWageRow(orgId, res.locals.uid as string, effectiveMonth, req.body)
    if (!r.ok) { res.status(400).json({ error: r.error }); return }

    const doc = await WorkerWage.findOne({ orgId, userId: String(req.body.userId), effectiveMonth }).lean()
    res.status(201).json(serialize(doc))
  } catch (err) { console.error('[wages.create]', err); res.status(400).json({ error: 'wages_create_failed' }) }
})

// POST /api/reports/wages/bulk  { effectiveMonth, rows: [...] }
// The Employees rate grid's Save — one round trip for the whole roster.
//
// DELIBERATELY NOT ATOMIC. Rows are independent (one worker's rate each), so a partial save is
// incomplete rather than corrupting, and a typo in row 9 must not discard the twenty rows that were
// right. Every row reports its own outcome and the grid keeps the failures dirty and highlighted;
// a single pass/fail toast over 21 people's pay tells nobody what to fix.
router.post('/bulk', requireAuth, async (req, res) => {
  if (!money(res)) { res.status(403).json({ error: 'forbidden' }); return }
  try {
    const orgId = res.locals.orgId as string
    const actorUid = res.locals.uid as string
    const effectiveMonth = String(req.body?.effectiveMonth ?? '')
    if (!MONTH_RE.test(effectiveMonth)) { res.status(400).json({ error: 'wages_invalid' }); return }

    const rows = Array.isArray(req.body?.rows) ? req.body.rows : null
    if (!rows || !rows.length) { res.status(400).json({ error: 'rows_required' }); return }
    // A whole-roster save, not an import surface. The cap is a runaway guard, not a real limit.
    if (rows.length > 500) { res.status(400).json({ error: 'too_many_rows' }); return }

    const results: { userId: string; ok: boolean; error?: string }[] = []
    for (const row of rows) {
      const userId = String(row?.userId ?? '')
      try {
        const r = await upsertWageRow(orgId, actorUid, effectiveMonth, row)
        results.push(r.ok ? { userId, ok: true } : { userId, ok: false, error: r.error })
      } catch (err) {
        // One row blowing up must not take the rest of the roster with it. Details stay server-side.
        console.error('[wages.bulk] row failed', userId, err)
        results.push({ userId, ok: false, error: 'wages_create_failed' })
      }
    }
    res.json({ saved: results.filter(r => r.ok).length, results })
  } catch (err) { console.error('[wages.bulk]', err); res.status(400).json({ error: 'wages_create_failed' }) }
})

// now goes through POST / above, which upserts by (userId, effectiveMonth) — correcting the row
// for the viewed month if one already exists there, or creating one if not. There is also no
// deactivate/activate: a wage row is never turned off; departure is `User.leftOn`.

export default router
