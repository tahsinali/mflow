// Pure calendar-day classification. This module imports NOTHING, and that is the point of it.
//
// Two callers need the same answer to "is this date a working day for this worker":
//   - services/attendanceCalendar.ts, to build the working-day denominator every rate divides by;
//   - services/attendance.ts, because a shift worked on a non-working day books its WHOLE worked
//     time as overtime rather than the usual minutes-past-the-baseline (see recomputeDay).
//
// attendanceCalendar already imports attendance (`attendanceSettings`, `localDateKey`), so defining
// the rule in attendanceCalendar and importing it back into attendance would close a require cycle.
// Both import it from here instead, which keeps exactly ONE definition of the rule — the same reason
// `effectiveWageRows` was moved out of wages.ts.

/** JS getDay() (0=Sun) for a local date key, without constructing a local-timezone Date.
 *  UTC arithmetic on purpose: the key is already a local date, so this is pure calendar counting
 *  and cannot be shifted by DST. */
export const weekdayOf = (date: string): number => new Date(`${date}T00:00:00Z`).getUTCDay()

/** The org's holiday DATES, from the named calendar, falling back to the legacy bare-date list.
 *
 *  THE single reader of both fields. The fallback is transitional and load-bearing while it lasts:
 *  an org whose settings have not been through migrate-holiday-calendar.ts yet still has its
 *  holidays in `settings.holidays`, and reading only `holidayCalendar` there would return an empty
 *  set. That is not a cosmetic failure — every holiday would silently become a working day,
 *  inflating each worker's working-day denominator and cutting their day rate, absence deduction
 *  and overtime rate with nothing on screen to indicate it. Delete the fallback (and the legacy
 *  field) once every org is migrated. */
export function holidayDates(settings: any): Set<string> {
  const named = settings?.holidayCalendar as { date?: string }[] | undefined
  if (named?.length) return new Set(named.map(h => String(h?.date ?? '')).filter(Boolean))
  return new Set<string>(settings?.holidays ?? [])
}

/**
 * Is this date OUTSIDE the worker's working days — their own weekly off, or a named holiday?
 *
 * The inverse of the `workingDaysForWorker` filter, and deliberately the same two clauses in the
 * same order, so "what the denominator counts" and "what pays as an off-day shift" can never drift
 * apart: a date is either in the denominator or it is an off day, never both and never neither.
 *
 * An unset `weeklyOffDay` makes only HOLIDAYS non-working. It must NOT be guessed at (there is no
 * org-level fallback by design — see workingDaysForWorker), and guessing here would be the
 * expensive direction of wrong: it would book an ordinary Sunday's whole shift as overtime for a
 * worker nobody has configured. Such a worker cannot be priced at all — `missingOffDay` zeroes
 * their line and `openItems.workersWithoutOffDay` blocks the close until it is set — so the
 * conservative reading costs nothing and the optimistic one invents pay.
 */
export function isNonWorkingDay(
  date: string,
  weeklyOffDay: number | null | undefined,
  holidays: Set<string>,
  // Does this worker OBSERVE the org's holiday calendar? Monthly does; DAILY DOES NOT.
  //
  // "Holidays are not a concept for [daily wage employees]. It's a working day, unless approved as
  // a paid leave for them." (Shobhit, 2026-09-07.) A salaried month absorbs a public holiday by
  // definition; a daily worker is paid for days worked, and the mill runs. So for a daily worker a
  // holiday is an ordinary working day: it stays IN their working-day denominator, working it pays
  // a normal day rather than overtime, and NOT working it is leave — paid or unpaid, somebody
  // decides. Defaults true so every caller that has not been taught the distinction keeps the old
  // monthly-shaped behaviour rather than silently reclassifying somebody's month.
  observesHolidays = true,
): boolean {
  if (observesHolidays && holidays.has(date)) return true
  return weeklyOffDay != null && weekdayOf(date) === weeklyOffDay
}

/** The two pay models, and the one place a raw `User.wageType` is normalised into them.
 *
 *  Lives in this leaf module for the same reason `holidayDates` does: `services/attendanceCalendar.ts`
 *  needs it during materialization (a daily worker observes no holidays), and it cannot import
 *  `services/wages.ts` to get it — wages.ts imports attendanceCalendar, so that edge is a require
 *  cycle. wages.ts re-exports both from here, so "unset means monthly" stays a single definition.
 *
 *  Unset resolves to MONTHLY on purpose. Daily is the model that earns overtime and skips holidays;
 *  defaulting an unconfigured person into it would hand them entitlements nobody decided on. */
export type WageType = 'daily' | 'monthly'

export const resolveWageType = (wageType?: string | null): WageType =>
  (wageType === 'daily' ? 'daily' : 'monthly')
