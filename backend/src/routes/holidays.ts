import { Router, Response } from 'express'
import Organization from '../models/Organization'
import PayrollMonth from '../models/PayrollMonth'
import ConfigAuditLog from '../models/ConfigAuditLog'
import { requireAuth, hasRole } from '../middleware/auth'
import { HR_CALENDAR_ROLES } from '../services/roles'

// The mill's holiday calendar — named days, entered by HR.
//
// This is the ONLY editor. The old bare-date list in System Admin (plant_manager only, no names) is
// gone: two screens writing one setting is how they end up disagreeing, and the person who actually
// knows the mill's calendar is HR.
//
// A holiday is a PAY INPUT, not decoration. Every date here is subtracted from every worker's
// working days for the month (services/attendanceCalendar.ts workingDaysForWorker), and that count
// is the denominator of their day rate — so it prices their absence deduction, their overtime hour,
// and a daily wager's entire payslip. It also auto-marks the day `holiday` on the attendance grid
// for anyone a human hasn't already dispositioned.
//
// Which is why the close guard below exists.

const router = Router()

const canEdit = (res: Response) => HR_CALENDAR_ROLES.some(r => hasRole(res, r))

const ISO_DATE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/

interface Holiday { date: string; label: string }

const read = (settings: any): Holiday[] => {
  const named = settings?.holidayCalendar as Holiday[] | undefined
  if (named?.length) {
    return named.map(h => ({ date: String(h.date), label: String(h.label ?? '') }))
  }
  // Pre-migration org: surface the legacy bare dates as unnamed rows so HR sees (and can name) what
  // is actually in force, rather than an empty grid over a calendar that is still pricing payroll.
  return ((settings?.holidays ?? []) as string[]).map(d => ({ date: String(d), label: '' }))
}

const sortByDate = (rows: Holiday[]) => [...rows].sort((a, b) => a.date.localeCompare(b.date))

// GET /api/hr/holidays
router.get('/', requireAuth, async (_req, res) => {
  if (!canEdit(res)) { res.status(403).json({ error: 'forbidden' }); return }
  try {
    const org = await Organization.findOne({ slug: res.locals.orgId })
      .select('settings.holidayCalendar settings.holidays').lean() as any
    res.json({ holidays: sortByDate(read(org?.settings)) })
  } catch (err) {
    console.error('[holidays] load failed', err)
    res.status(500).json({ error: 'holidays_load_failed' })
  }
})

// PUT /api/hr/holidays  { holidays: [{ date, label }] }
//
// Replaces the whole calendar — the client edits a grid and saves it, so a partial patch would need
// a per-row identity the rows do not have (a date IS the identity, and it is what changes when you
// fix a typo).
router.put('/', requireAuth, async (req, res) => {
  if (!canEdit(res)) { res.status(403).json({ error: 'forbidden' }); return }
  const orgId = res.locals.orgId as string
  const body = req.body ?? {}

  if (!Array.isArray(body.holidays)) { res.status(400).json({ error: 'invalid_holidays' }); return }

  const rows: Holiday[] = []
  const byDate = new Map<string, number>()
  for (const raw of body.holidays) {
    const date = String(raw?.date ?? '')
    if (!ISO_DATE.test(date)) { res.status(400).json({ error: 'invalid_holiday_date' }); return }
    const label = String(raw?.label ?? '').trim().slice(0, 80)
    // A duplicate date is collapsed rather than rejected: the grid can produce one with a
    // double-tap, and a second row would price nothing differently anyway (workingDaysForWorker
    // reads a Set). Last one wins, so an edited label sticks.
    const at = byDate.get(date)
    if (at !== undefined) { rows[at] = { date, label }; continue }
    byDate.set(date, rows.length)
    rows.push({ date, label })
  }
  const next = sortByDate(rows)

  try {
    const org = await Organization.findOne({ slug: orgId })
      .select('settings.holidayCalendar settings.holidays').lean() as any
    const prev = sortByDate(read(org?.settings))

    // ── the close guard ──────────────────────────────────────────────────────
    // Adding or removing a holiday reprices the month for every worker. For an OPEN month that is
    // exactly right, and materialization re-stamps any day a human hasn't already decided. For a
    // CLOSED month it is not: PayrollMonth has frozen the lines that were actually paid, and moving
    // the calendar underneath them makes the two disagree with no way to tell which is true.
    // Reopening a month is a deliberate, audited action, so this refuses rather than doing it
    // silently.
    const prevDates = new Set(prev.map(h => h.date))
    const nextDates = new Set(next.map(h => h.date))
    const movedDates = [
      ...[...nextDates].filter(d => !prevDates.has(d)),
      ...[...prevDates].filter(d => !nextDates.has(d)),
    ]
    // A pure LABEL edit moves no date and prices nothing, so it stays allowed on any month, closed
    // or not — a typo in "Independance Day" can always be fixed.
    if (movedDates.length) {
      const months = [...new Set(movedDates.map(d => d.slice(0, 7)))]
      const closed = await PayrollMonth.find({ orgId, month: { $in: months } })
        .select('month').lean() as any[]
      if (closed.length) {
        res.status(409).json({ error: 'month_closed', months: closed.map(m => m.month).sort() })
        return
      }
    }

    await Organization.findOneAndUpdate(
      { slug: orgId },
      { $set: { 'settings.holidayCalendar': next } },
    )
    await ConfigAuditLog.create({
      orgId, scope: 'org_settings', param: 'holidayCalendar',
      oldValue: JSON.stringify(prev), newValue: JSON.stringify(next),
      changedBy: res.locals.uid,
    })
    res.json({ holidays: next })
  } catch (err) {
    console.error('[holidays] save failed', err)
    res.status(500).json({ error: 'holidays_save_failed' })
  }
})

export default router
