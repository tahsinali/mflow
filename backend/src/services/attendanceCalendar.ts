import AttendanceDay from '../models/AttendanceDay'
import Organization from '../models/Organization'
import User from '../models/User'
import WorkerWage from '../models/WorkerWage'
import { attendanceSettings, localDateKey } from './attendance'
import { weekdayOf, holidayDates, isNonWorkingDay, resolveWageType } from './calendarDay'

// `weekdayOf` and `holidayDates` moved to the leaf module services/calendarDay.ts so that
// services/attendance.ts can use them without importing this file (which imports attendance —
// that edge would be the require cycle). Re-exported here so every existing importer of them keeps
// working unchanged, exactly as `monthBounds` is re-exported from services/payroll.ts.
export { weekdayOf, holidayDates, isNonWorkingDay }

// Day MATERIALIZATION — the piece Phase 1 could not provide.
//
// Phase 1 derives an AttendanceDay from punches, so a row exists only where somebody punched. A
// worker who simply didn't show up produces no row at all, which means there is nothing to queue
// and nothing to deduct against. Payroll therefore cannot read punch-derived days; it needs one row
// per worker per calendar date, with the days nobody explained standing out.
//
// This walks the calendar and creates those rows. It is IDEMPOTENT and safe to call on every read —
// which is how it is actually driven. Deliberately NOT driven by the daily setInterval sweep in
// index.ts: Cloud Run recycles instances, and one missed tick would skip a day's absences
// permanently with nothing to notice it. The sweep sends the nudge email; correctness lives here.

// How far back the daily queue materializes. Long enough to cover the current month plus the
// previous one still being closed, short enough that enabling the feature doesn't manufacture a
// year of unresolved days for a supervisor to wade through. The month grid materializes its own
// month explicitly, so an older month is never out of reach — it just isn't in the daily queue.
export const QUEUE_LOOKBACK_DAYS = 45

const DAY_MS = 86_400_000

/** Inclusive list of 'YYYY-MM-DD' between two date keys. UTC arithmetic on purpose: the keys are
 *  already local dates, so this is pure calendar counting and cannot be shifted by DST. */
export function eachDate(from: string, to: string): string[] {
  const out: string[] = []
  const start = Date.parse(`${from}T00:00:00Z`)
  const end = Date.parse(`${to}T00:00:00Z`)
  if (!Number.isFinite(start) || !Number.isFinite(end)) return out
  for (let t = start; t <= end; t += DAY_MS) out.push(new Date(t).toISOString().slice(0, 10))
  return out
}

export const shiftDate = (date: string, days: number): string =>
  new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10)

export interface CalendarSettings {
  timezone: string
  weeklyOffDays: number[]
  holidays: Set<string>
  /** No day before this date is ever materialized. See Organization.settings.attendance. */
  dispositionsFrom?: string
}

export async function calendarSettings(orgId: string): Promise<CalendarSettings> {
  const [org, s] = await Promise.all([
    Organization.findOne({ slug: orgId })
      .select('settings.weeklyOffDays settings.holidayCalendar settings.holidays settings.attendance.dispositionsFrom')
      .lean() as any,
    attendanceSettings(orgId),
  ])
  return {
    timezone: s.timezone,
    weeklyOffDays: org?.settings?.weeklyOffDays ?? [0],
    holidays: holidayDates(org?.settings),
    dispositionsFrom: org?.settings?.attendance?.dispositionsFrom || undefined,
  }
}

/** Today's local date key for the org. */
export async function orgToday(orgId: string): Promise<string> {
  const s = await attendanceSettings(orgId)
  return localDateKey(new Date(), s.timezone)
}

/** First/last calendar date of a 'YYYY-MM'. THE single definition — services/payroll.ts re-exports
 *  this (`export { monthBounds } from './attendanceCalendar'`) rather than keeping its own copy, and
 *  services/wages.ts imports it directly. Both already import other helpers from this file
 *  (enrolledWorkers, employedInRange, ...), so this adds no new import edge; defining it in
 *  payroll.ts instead and importing it back here would be the cycle to avoid, not this direction. */
export function monthBounds(month: string): { first: string; last: string } {
  const first = `${month}-01`
  const d = new Date(Date.parse(`${first}T00:00:00Z`))
  d.setUTCMonth(d.getUTCMonth() + 1)
  return { first, last: new Date(d.getTime() - DAY_MS).toISOString().slice(0, 10) }
}

/** How many working days a calendar puts in a given 'YYYY-MM' — every date in the month that is
 *  neither a weekly-off weekday nor a named holiday. This backs the MIS open-month labour ESTIMATE
 *  for a daily worker's monthly-equivalent (`dailyRate × workingDaysInMonth`, services/wages.ts) —
 *  design doc §5. Deliberately calendar-only, never attendance: the closed-month ACTUAL instead
 *  counts real `present` days (services/payroll.ts computeMonth); the estimate stays cheap by not
 *  reading a single AttendanceDay row. */
export function workingDaysInMonth(cal: Pick<CalendarSettings, 'weeklyOffDays' | 'holidays'>, month: string): number {
  const { first, last } = monthBounds(month)
  return eachDate(first, last).filter(date => !cal.weeklyOffDays.includes(weekdayOf(date)) && !cal.holidays.has(date)).length
}

/** How many working days the month holds FOR ONE WORKER — every date that is neither their own
 *  weekly off day nor a named holiday. This is the denominator of every rate the app computes: a
 *  worker's day rate is `monthlyWage / workingDaysForWorker`, which prices their overtime hour, their
 *  absence deduction, and (for a daily worker) their entire payslip.
 *
 *  Returns `null` when the worker has no `weeklyOffDay`, and callers MUST propagate that rather than
 *  substituting a number. There is no org-level fallback by design (see WorkerWage.weeklyOffDay):
 *  monthly employees are all Sunday but daily workers vary per person, so an org-wide value is wrong
 *  for one group either way. The org's `weeklyOffDays` is empty in prod and `calendarSettings` reads
 *  it as `?? [0]`, which does NOT fire on `[]` — so a fallback here would quietly count all 31 days
 *  of August and cut every affected worker's day rate ~16% with nothing on screen to show for it.
 *  Unset is a blocker (openItems.workersWithoutOffDay), never a guess. */
export function workingDaysForWorker(
  cal: Pick<CalendarSettings, 'holidays'>,
  month: string,
  weeklyOffDay: number | undefined,
  // Daily workers do not observe holidays — see isNonWorkingDay. A daily worker's month therefore
  // holds MORE working days than a monthly colleague's with the same off day, and their day rate is
  // correspondingly lower: the monthly figure is spread across every day the mill expects them, and
  // a full month worked pays exactly that figure rather than a premium on top of it.
  observesHolidays = true,
): number | null {
  const { first, last } = monthBounds(month)
  return workingDaysInWindow(cal, first, last, weeklyOffDay, observesHolidays)
}

/** The same count over an ARBITRARY date window rather than a whole month — used for a part-month
 *  joiner or leaver, whose planned days are the working days inside `[from, to]` and not the
 *  month's. Split out rather than inlined at the call site so that the "is this date a working day
 *  for this worker" rule stays in exactly one place: the payout denominator, the payslip's planned
 *  days and the attendance auto-marking must never disagree about it.
 *
 *  Returns `null` on an unset `weeklyOffDay` for the same reason `workingDaysForWorker` does — the
 *  caller must propagate "unknown" rather than substitute a number. */
export function workingDaysInWindow(
  cal: Pick<CalendarSettings, 'holidays'>,
  from: string,
  to: string,
  weeklyOffDay: number | undefined,
  observesHolidays = true,
): number | null {
  if (weeklyOffDay == null) return null
  if (from > to) return 0
  return eachDate(from, to)
    .filter(date => !isNonWorkingDay(date, weeklyOffDay, cal.holidays, observesHolidays)).length
}

/** Latest WorkerWage doc per worker in force for `month` — the "latest row at or before M"
 *  effective-dating rule, in raw document form.
 *
 *  Lives HERE rather than in services/wages.ts (where it used to) so that materialization can resolve
 *  a worker's weekly off day without importing wages.ts, which already imports this file — that edge
 *  would be a require cycle. wages.ts imports it back out of here instead, so the rule that a June
 *  raise carries into July still exists in exactly one place. Getting that rule wrong has already
 *  cost one silent bug (see wages.ts) and two copies is how it happens again. */
export async function effectiveWageRows(orgId: string, month: string): Promise<any[]> {
  // 'YYYY-MM' sorts lexicographically in chronological order, so a plain string sort is a date sort.
  // Tie-break on _id is unreachable (unique index on orgId+userId+effectiveMonth) but makes the pick
  // deterministic if that index is ever dropped.
  const rows = await WorkerWage.find({ orgId, effectiveMonth: { $lte: month } })
    .sort({ effectiveMonth: -1, _id: -1 }).lean() as any[]
  const latest = new Map<string, any>()
  for (const r of rows) {
    // A row still awaiting migration has no userId; dedupe it on its raw name instead so it is
    // counted exactly once rather than dropped or double-counted.
    const key = r.userId || `name:${String(r.workerName ?? '').trim().toLowerCase()}`
    if (!key || key === 'name:' || latest.has(key)) continue   // first hit per worker is the latest
    latest.set(key, r)
  }
  return [...latest.values()]
}

/** userId -> that worker's weekly off day in force for `month`, absent when they have none set. */
export async function offDaysForMonth(orgId: string, month: string): Promise<Map<string, number>> {
  const out = new Map<string, number>()
  for (const r of await effectiveWageRows(orgId, month)) {
    if (r.userId && r.weeklyOffDay != null && Number.isFinite(Number(r.weeklyOffDay))) {
      out.set(String(r.userId), Number(r.weeklyOffDay))
    }
  }
  return out
}

export interface EnrolledWorker {
  userId: string
  userName: string
  /** 'YYYY-MM-DD'. NOT optional: an employment window with no start date cannot be reasoned about —
   *  materialization would not know which day to begin at, and proration would not know how much of
   *  the month this person was employed for. See enrolledWorkers for why a missing one excludes. */
  joinedOn: string
  leftOn?: string
}

/** Was this worker employed at any point in [first, last]? Someone who left in March has no
 *  business appearing on June's payout as a ₹0 line — they are not owed nothing, they are not on
 *  the payroll at all.
 *
 *  THE single definition of "employed in a window": the payout/close path (services/payroll.ts),
 *  the month grid (routes/payroll.ts) and day materialization below all read this one. Two copies
 *  of the rule is how a departed worker ends up off the payout but still generating queue days. */
export const employedInRange = (
  w: { joinedOn?: string; leftOn?: string },
  first: string,
  last: string,
): boolean => !(w.joinedOn && w.joinedOn > last) && !(w.leftOn && w.leftOn < first)

/** Employed ON a single date — the per-day form materialization needs. Checking the range as a
 *  whole is not enough: a worker who joins or leaves mid-window is employed for only part of it. */
export const employedOn = (w: { joinedOn?: string; leftOn?: string }, date: string): boolean =>
  employedInRange(w, date, date)

// Who payroll materializes days for. TWO conditions, answering two different questions:
//
//   1. EMPLOYED — a `User` carrying a `joinedOn`. Employment is the roster now, and it is
//      deliberately NOT gated on `isActive`: that flag is app ACCESS (Firebase account disabled,
//      refresh tokens revoked — see routes/users.ts), it carries no date, and a worker whose login
//      was switched off is still owed the days they worked. Departure is `leftOn` on the person.
//   2. ON THE WAGE REGISTER — has at least one WorkerWage row. That row is the explicit,
//      plant-manager-controlled marker that this person is paid through payroll at all; without
//      the filter every salaried manager who never punches generates an unresolved day for the
//      supervisor, every single day. It is only "a row EXISTS" — whether the rate is in force for
//      the month being computed is a separate WARNING (openItems → workersWithoutWage), never an
//      exclusion, and `WorkerWage.active` is deliberately not read: a wage-row toggle is not a
//      resignation.
//
// A user with NO joinedOn is not enrolled. There used to be a `createdAt` fallback here; it is gone
// because it invented an employment start from an account-creation date, and an invented start
// manufactures absences (and a payslip) for someone nobody actually entered as an employee. Every
// prod worker's joinedOn was backfilled before this landed (see backfill-joinedon-2026-08.ts), so a
// missing one now means "not set up as an employee yet" — which is exactly what should not be paid.
//
// Not month-scoped on purpose: callers narrow to their own window with employedInRange/employedOn,
// so "the roster" and "the roster for August" stay one query and one rule.
export async function enrolledWorkers(orgId: string): Promise<EnrolledWorker[]> {
  const paid = (await WorkerWage.distinct('userId', { orgId })).map(String)
  if (!paid.length) return []
  // `$ne: null` also excludes the field being absent — Mongo treats missing as null here.
  const users = await User.find({ orgId, firebaseUid: { $in: paid }, joinedOn: { $ne: null } })
    .select('firebaseUid displayName joinedOn leftOn').lean() as any[]
  return users.map(u => ({
    userId: u.firebaseUid,
    userName: u.displayName ?? '',
    joinedOn: new Date(u.joinedOn).toISOString().slice(0, 10),
    leftOn: u.leftOn ? new Date(u.leftOn).toISOString().slice(0, 10) : undefined,
  }))
}

/** What the calendar and the punches say a day is worth, before any human looks at it.
 *  `null` means undecidable from data alone — which is precisely what lands in the queue. */
function autoDisposition(
  cal: CalendarSettings,
  date: string,
  existing: { firstInAt?: Date; workedMinutes?: number } | undefined,
  weeklyOffDay: number | undefined,
  observesHolidays: boolean,
): string | null {
  // Punches beat the calendar. A worker who came in on a Sunday was present, and auto-marking that
  // day 'weekly_off' would erase real attendance.
  if (existing?.firstInAt || (existing?.workedMinutes ?? 0) > 0) return 'present'
  // A DAILY worker has no holidays (see calendarDay.ts isNonWorkingDay). Stamping 'holiday' on
  // their day would make it a free day off — exactly the concept that does not exist for them — so
  // the date falls through and is treated as any other working day: nothing auto-marks it, it lands
  // in the confirm queue, and a human records whether it was worked, paid leave or unpaid leave.
  if (observesHolidays && cal.holidays.has(date)) return 'holiday'
  // The worker's OWN off day, never the org's (see workingDaysForWorker). A worker with none set
  // auto-marks nothing, so their off days land in the confirm queue and a human decides — a visible
  // gap rather than a wrong day silently stamped on someone's attendance.
  if (weeklyOffDay != null && weekdayOf(date) === weeklyOffDay) return 'weekly_off'
  return null
}

export interface MaterializeResult { created: number; updated: number; dates: number; workers: number }

/**
 * Ensure an AttendanceDay row exists for every enrolled worker on every date in [from, to],
 * with auto-dispositions applied. Never touches a day whose disposition was set by a human.
 *
 * Idempotent: re-running writes only what actually differs, so the common case (nothing changed)
 * costs one read and no writes.
 */
export async function materializeRange(
  orgId: string,
  from: string,
  to: string,
  actorUid: string,
): Promise<MaterializeResult> {
  const empty = { created: 0, updated: 0, dates: 0, workers: 0 }
  if (!from || !to || from > to) return empty

  const [cal, workers] = await Promise.all([calendarSettings(orgId), enrolledWorkers(orgId)])
  if (!workers.length) return empty

  // The floor: payroll does not account for days before the feature was live for this org. Without
  // it, the first run of a 45-day lookback manufactures a queue of days nobody was ever asked to
  // confirm — which is exactly what happened on the 2026-08-06 deploy.
  const floor = cal.dispositionsFrom
  const effectiveFrom = floor && floor > from ? floor : from
  if (effectiveFrom > to) return empty

  const dates = eachDate(effectiveFrom, to)
  if (!dates.length) return empty

  // Off days are effective-dated on WorkerWage, and this window is 45 days wide — it straddles month
  // boundaries routinely. Resolve per MONTH in the range (at most three) and look up per date, never
  // once for the whole run: using one month's value across a boundary is the silent-wrong-month bug.
  const months = [...new Set(dates.map(d => d.slice(0, 7)))]
  const offDayByMonth = new Map<string, Map<string, number>>(
    await Promise.all(months.map(async m => [m, await offDaysForMonth(orgId, m)] as const)),
  )
  // Whether each worker observes the holiday calendar at all — monthly does, daily does not. Read
  // off User.wageType (the same switch otEligible uses), NOT off the wage row: somebody can be
  // typed daily before anyone has entered their rate, and "no rate yet" must not read as monthly
  // and hand them holidays they are not entitled to.
  // Read straight off `User` here rather than through services/wages.ts `wageTypesForWorkers`:
  // wages.ts imports THIS file, so importing it back would close a require cycle. `resolveWageType`
  // is the shared primitive (services/calendarDay.ts), so "unset means monthly" is not duplicated.
  const typeRows = await User.find({ orgId, firebaseUid: { $in: workers.map(w => w.userId) } })
    .select('firebaseUid wageType').lean() as any[]
  const wageTypes = new Map(typeRows.map(u => [String(u.firebaseUid), resolveWageType(u.wageType)]))
  const observesHolidays = (uid: string) => wageTypes.get(uid) !== 'daily'

  const existing = await AttendanceDay.find({
    orgId, userId: { $in: workers.map(w => w.userId) }, date: { $gte: effectiveFrom, $lte: to },
  }).select('userId date firstInAt workedMinutes disposition dispositionSource').lean() as any[]
  const byKey = new Map(existing.map(d => [`${d.userId}|${d.date}`, d]))

  const ops: any[] = []
  let created = 0
  let updated = 0

  for (const w of workers) {
    for (const date of dates) {
      // Outside the employment window this person was not the mill's to account for. Materializing
      // here is what would otherwise keep a resigned worker in the queue forever. Per DATE, not per
      // range: the lookback window straddles joins and departures.
      if (!employedOn(w, date)) continue

      const row = byKey.get(`${w.userId}|${date}`)
      const auto = autoDisposition(
        cal, date, row, offDayByMonth.get(date.slice(0, 7))?.get(w.userId), observesHolidays(w.userId))

      if (!row) {
        created++
        ops.push({
          insertOne: {
            document: {
              orgId, userId: w.userId, userName: w.userName, date,
              // No punches reached this date, so nothing was worked. 'absent' here is the DERIVED
              // reading ("no attendance recorded"); what it costs is the disposition's job.
              status: 'absent', workedMinutes: 0, otMinutes: 0, exceptions: [],
              reviewState: 'clean',
              disposition: auto, dispositionSource: 'auto',
              history: [], isTest: false, createdBy: actorUid,
            },
          },
        })
        continue
      }

      // A human decided this day. Materialization must never second-guess it — same guarantee that
      // already protects `resolution` from a recompute.
      if (row.dispositionSource === 'human') continue
      if ((row.disposition ?? null) === auto) continue

      updated++
      ops.push({
        updateOne: {
          filter: { _id: row._id, dispositionSource: { $ne: 'human' } },
          update: { $set: { disposition: auto, dispositionSource: 'auto' } },
        },
      })
    }
  }

  if (ops.length) {
    try {
      await AttendanceDay.bulkWrite(ops, { ordered: false })
    } catch (err: any) {
      // A worker punching at the moment this runs makes recomputeDay upsert the same (userId, date)
      // row we are inserting, and the unique index rejects the loser. That is the index doing its
      // job — the row exists either way — so a duplicate key is ignored rather than failing the
      // whole materialization and, with it, the queue the supervisor just opened.
      const writeErrors = err?.writeErrors ?? []
      const onlyDuplicates = err?.code === 11000 ||
        (writeErrors.length > 0 && writeErrors.every((e: any) => (e?.err?.code ?? e?.code) === 11000))
      if (!onlyDuplicates) throw err
      created -= writeErrors.length
    }
  }
  return { created, updated, dates: dates.length, workers: workers.length }
}

/** Materialize the daily-queue window: everything up to YESTERDAY. Today is deliberately excluded —
 *  a worker who hasn't punched yet at 11am is not absent, and queuing them would train supervisors
 *  to dismiss the queue. */
export async function materializeQueueWindow(orgId: string, actorUid: string): Promise<MaterializeResult> {
  const today = await orgToday(orgId)
  const yesterday = shiftDate(today, -1)
  return materializeRange(orgId, shiftDate(yesterday, -(QUEUE_LOOKBACK_DAYS - 1)), yesterday, actorUid)
}

/** Materialize one calendar month, never past yesterday. Used by the ops month grid and by close. */
export async function materializeMonth(orgId: string, month: string, actorUid: string): Promise<MaterializeResult> {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) return { created: 0, updated: 0, dates: 0, workers: 0 }
  const first = `${month}-01`
  const lastOfMonth = new Date(Date.parse(`${first}T00:00:00Z`))
  lastOfMonth.setUTCMonth(lastOfMonth.getUTCMonth() + 1)
  const last = new Date(lastOfMonth.getTime() - DAY_MS).toISOString().slice(0, 10)
  const yesterday = shiftDate(await orgToday(orgId), -1)
  return materializeRange(orgId, first, last < yesterday ? last : yesterday, actorUid)
}
