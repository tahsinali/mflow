import AttendanceDay from '../models/AttendanceDay'
import Organization from '../models/Organization'
import User from '../models/User'
import WorkerWage from '../models/WorkerWage'
import { attendanceSettings, localDateKey } from './attendance'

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

/** JS getDay() (0=Sun) for a local date key, without constructing a local-timezone Date. */
export const weekdayOf = (date: string): number => new Date(`${date}T00:00:00Z`).getUTCDay()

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
      .select('settings.weeklyOffDays settings.holidays settings.attendance.dispositionsFrom').lean() as any,
    attendanceSettings(orgId),
  ])
  return {
    timezone: s.timezone,
    weeklyOffDays: org?.settings?.weeklyOffDays ?? [0],
    holidays: new Set<string>(org?.settings?.holidays ?? []),
    dispositionsFrom: org?.settings?.attendance?.dispositionsFrom || undefined,
  }
}

/** Today's local date key for the org. */
export async function orgToday(orgId: string): Promise<string> {
  const s = await attendanceSettings(orgId)
  return localDateKey(new Date(), s.timezone)
}

export interface EnrolledWorker {
  userId: string
  userName: string
  joinedOn?: string   // 'YYYY-MM-DD'
  leftOn?: string
}

// Who payroll materializes days for. Enrolment is "has a wage on file", not "is an active user":
// the wage row is the explicit, plant-manager-controlled marker that this person is paid through
// payroll. Without that filter every salaried manager who never punches would generate an
// unresolved day for the supervisor, every single day.
export async function enrolledWorkers(orgId: string): Promise<EnrolledWorker[]> {
  const paid = (await WorkerWage.distinct('userId', { orgId })).map(String)
  if (!paid.length) return []
  const users = await User.find({ orgId, firebaseUid: { $in: paid }, isActive: true })
    .select('firebaseUid displayName joinedOn leftOn createdAt').lean() as any[]
  return users.map(u => ({
    userId: u.firebaseUid,
    userName: u.displayName ?? '',
    // A worker with no joinedOn is treated as employed since their account was created. That is the
    // only defensible fallback — the alternative, treating them as employed forever, would
    // manufacture absences stretching back before the mill used MFlow at all.
    joinedOn: (u.joinedOn ?? u.createdAt) ? new Date(u.joinedOn ?? u.createdAt).toISOString().slice(0, 10) : undefined,
    leftOn: u.leftOn ? new Date(u.leftOn).toISOString().slice(0, 10) : undefined,
  }))
}

/** What the calendar and the punches say a day is worth, before any human looks at it.
 *  `null` means undecidable from data alone — which is precisely what lands in the queue. */
function autoDisposition(
  cal: CalendarSettings,
  date: string,
  existing: { firstInAt?: Date; workedMinutes?: number } | undefined,
): string | null {
  // Punches beat the calendar. A worker who came in on a Sunday was present, and auto-marking that
  // day 'weekly_off' would erase real attendance.
  if (existing?.firstInAt || (existing?.workedMinutes ?? 0) > 0) return 'present'
  if (cal.holidays.has(date)) return 'holiday'
  if (cal.weeklyOffDays.includes(weekdayOf(date))) return 'weekly_off'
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
      // here is what would otherwise keep a resigned worker in the queue forever.
      if (w.joinedOn && date < w.joinedOn) continue
      if (w.leftOn && date > w.leftOn) continue

      const row = byKey.get(`${w.userId}|${date}`)
      const auto = autoDisposition(cal, date, row)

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
