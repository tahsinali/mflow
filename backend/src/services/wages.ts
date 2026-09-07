import WorkerWage from '../models/WorkerWage'
import User from '../models/User'
import { enrolledWorkers, employedInRange, monthBounds, effectiveWageRows, EnrolledWorker } from './attendanceCalendar'
import { monthElapsed } from './misMonth'

// Wage resolution. Every consumer of "what does this worker earn in month M" goes through here so
// the effective-dating rule lives in exactly one place.
//
// THE RULE: a WorkerWage row's `effectiveMonth` is the month the rate STARTS applying. The rate for
// month M is the latest row at or before M — a raise entered for June carries into July, August and
// on until a newer row supersedes it.
//
// This fixes a real bug. The original lookup matched `effectiveMonth === month` exactly, so a wage
// row created for 2026-06 contributed ZERO to July's MIS labour pool: the labour cost of the mill
// silently dropped to nothing in any month where nobody happened to re-enter every worker's wage.
// Changing this changes historical MIS numbers — deliberately, because the old ones were wrong.

/** Which pricing model a worker's wage row is computed under. Resolved from `User.wageType`:
 *  unset ⇒ 'monthly'. `'hourly'` also resolves to 'monthly' here — it stays in the User enum but
 *  no hourly path is built (design doc §3.6: "no hourly workers exist"), so it falls through to
 *  the existing monthly math rather than a third branch nothing computes. */
// Both moved to the leaf services/calendarDay.ts so attendanceCalendar can use them without
// importing this file (which imports attendanceCalendar — that edge is the require cycle).
// Re-exported so every existing `import { WageType } from './wages'` keeps working unchanged.
export type { WageType } from './calendarDay'
export { resolveWageType } from './calendarDay'
import { resolveWageType, type WageType } from './calendarDay'

export interface ResolvedWage {
  userId: string
  userName: string
  type: WageType
  // Exactly one of these is populated, chosen by `type` — see WorkerWage.ts and computeMonth.
  monthlyWage?: number
  dailyRate?: number
  dailyHours: number
  // Whether `dailyHours` was actually stored on the row, as opposed to defaulted just below.
  //
  // PRICING an overtime hour needs a number whatever happens, so `dailyHours` is normalised to 8
  // when absent. DECIDING when overtime starts needs to know the difference: 5 of the 27 prod rows
  // predate the field, and reading their missing value as "8" would move them from the org's 9h
  // trigger to an 8h one — quietly granting an hour of daily overtime to people nobody made a
  // decision about. Consumers that set the OT threshold must fall back to the org shift window when
  // this is false. See otBaselineMinutes in services/attendance.ts.
  dailyHoursExplicit: boolean
  // Minutes since local midnight this worker's fixed shift starts, or undefined if never set — the
  // caller (services/attendance.ts late-arrival check) falls back to the org-wide shift window.
  // Unlike `dailyHours` there is no schema default to disambiguate from, so a raw `undefined` here
  // already means exactly "not set".
  shiftStart?: number
  // This worker's weekly off day (0=Sun), or undefined when never set. Deliberately NOT normalised
  // to anything: it is the divisor behind every rate here, and there is no org-level fallback to
  // normalise to. Consumers must treat undefined as "cannot price this worker" — see
  // attendanceCalendar.ts workingDaysForWorker and payroll.ts computeMonth's missingOffDay.
  weeklyOffDay?: number
  // Unauthorised-leave days absorbed before a MONTHLY worker's pay is docked. 0 for anyone who has
  // never had one set, which reproduces deduct-from-day-one. Ignored for a daily worker.
  absenceGraceDays: number
  active: boolean
  effectiveMonth: string
}

/** Normalise a raw WorkerWage document. One copy, because `dailyHours` and `dailyHoursExplicit`
 *  have to agree — two hand-rolled mappings is how the pair silently drifts apart.
 *
 *  `type` is NOT on the WorkerWage row — it lives on `User.wageType` — so every caller must resolve
 *  it separately (batched, never per-row) and pass it in here. See withResolvedTypes below. */
const toResolved = (r: any, type: WageType): ResolvedWage => ({
  userId: r.userId ?? '',
  userName: r.userName || r.workerName || '',
  type,
  monthlyWage: r.monthlyWage != null ? Number(r.monthlyWage) || 0 : undefined,
  dailyRate: r.dailyRate != null ? Number(r.dailyRate) || 0 : undefined,
  dailyHours: Number(r.dailyHours) || 8,
  dailyHoursExplicit: Number.isFinite(Number(r.dailyHours)) && Number(r.dailyHours) > 0,
  shiftStart: r.shiftStart != null && Number.isFinite(Number(r.shiftStart)) ? Number(r.shiftStart) : undefined,
  weeklyOffDay: r.weeklyOffDay != null && Number.isFinite(Number(r.weeklyOffDay)) ? Number(r.weeklyOffDay) : undefined,
  absenceGraceDays: Number.isFinite(Number(r.absenceGraceDays)) ? Number(r.absenceGraceDays) : 0,
  active: r.active !== false,
  effectiveMonth: r.effectiveMonth,
})

/** Resolve `type` for a batch of raw rows with exactly ONE `User.find` — never one query per row.
 *  Rows with no userId (not yet migrated to an account) have nothing to look up and default to
 *  'monthly', same as an unset wageType would. */
async function withResolvedTypes(orgId: string, rows: any[]): Promise<ResolvedWage[]> {
  const userIds = [...new Set(rows.map(r => r.userId).filter(Boolean))]
  const users = userIds.length
    ? await User.find({ orgId, firebaseUid: { $in: userIds } }).select('firebaseUid wageType').lean() as any[]
    : []
  const typeByUid = new Map(users.map(u => [u.firebaseUid, resolveWageType(u.wageType)]))
  return rows.map(r => toResolved(r, typeByUid.get(r.userId) ?? 'monthly'))
}

/** Every wage row in force for `month`, one per worker, INCLUDING rows not yet keyed to a user,
 *  each with `type` resolved via a single batched User query. Internal — callers pick the view
 *  they need via wageForMonth or sumWagePool below. */
async function effectiveRows(orgId: string, month: string): Promise<ResolvedWage[]> {
  // The "latest row at or before M" rule lives in attendanceCalendar.ts — see effectiveWageRows
  // there for why it moved out of this file (materialization needs it too, and this file already
  // imports that one).
  return withResolvedTypes(orgId, await effectiveWageRows(orgId, month))
}

/** Every worker's effective wage for `month`, keyed by userId — the PAYROLL view.
 *
 *  Rows with no userId are excluded, and that exclusion is correct here: payroll pays a person, and
 *  a wage row that isn't linked to an MFlow account has nobody to pay. Those workers appear instead
 *  as `workersWithoutWage`-style gaps rather than being silently paid to nobody.
 *
 *  Inactive rows are included — callers decide whether an inactive worker is in scope, because
 *  "inactive" means different things to a payout run and to the MIS pool. */
export async function wageForMonth(orgId: string, month: string): Promise<Map<string, ResolvedWage>> {
  const latest = new Map<string, ResolvedWage>()
  for (const w of await effectiveRows(orgId, month)) {
    if (w.userId) latest.set(w.userId, w)
  }
  return latest
}

/** ONE worker's effective wage for `month`, or null if they have no row in force yet.
 *
 *  Same effective-dating rule as everything else in this file, scoped to a single person so the
 *  punch path doesn't read the whole org's wage table. recomputeDay runs on every punch, and
 *  recomputeAround calls it for up to three dates, so this is a hot path by the standards of
 *  anything that touches WorkerWage.
 *
 *  Deliberately here rather than a findOne in the caller: the "latest row at or before M" rule has
 *  already been got wrong once (see the MIS bug above) and it only stays right while it lives in
 *  one file. */
export async function wageForWorkerMonth(
  orgId: string, userId: string, month: string,
): Promise<ResolvedWage | null> {
  if (!userId) return null
  const r = await WorkerWage.findOne({ orgId, userId, effectiveMonth: { $lte: month } })
    .sort({ effectiveMonth: -1, _id: -1 }).lean() as any
  if (!r) return null
  // A single-user lookup, not the whole-org batch above — this runs on every punch (recomputeDay),
  // so it stays a two-query hot path rather than pulling in withResolvedTypes' org-wide User.find.
  const user = await User.findOne({ orgId, firebaseUid: userId }).select('wageType').lean() as any
  return toResolved(r, resolveWageType(user?.wageType))
}

/** How this worker is PAID — straight off `User.wageType`, with no WorkerWage row required.
 *
 *  Separate from `wageForWorkerMonth` on purpose. That one answers "what is their rate", and
 *  returns null for anyone who has no wage row yet; this one answers "which pay model are they on",
 *  which is a property of the PERSON and is knowable before anybody has typed a rate for them.
 *  Overtime eligibility (services/otApproval.ts otEligible) needs the second question, and reading
 *  it off a nullable wage row would have made "no rate on file yet" silently mean "monthly".
 *
 *  Unset resolves to 'monthly', the same default `resolveWageType` applies everywhere else. */
export async function wageTypeForWorker(orgId: string, userId: string): Promise<WageType> {
  if (!userId) return 'monthly'
  const user = await User.findOne({ orgId, firebaseUid: userId }).select('wageType').lean() as any
  return resolveWageType(user?.wageType)
}

/** The BATCH form of wageTypeForWorker: userId -> pay model, in one query.
 *
 *  Wage type is a property of the PERSON (`User.wageType`), not effective-dated on WorkerWage the
 *  way a RATE is — so unlike `wageForMonth` this takes no month and is valid across any window the
 *  caller happens to be rendering (the 45-day queue straddles months routinely). That is why it can
 *  be a flat map without the per-month resolution `offDaysForMonth` needs.
 *
 *  Exists for the SCREENS: what a leave day is called depends on how the worker is paid (a daily
 *  wager's leave pays nothing, so it must never be labelled "Paid leave" — see
 *  frontend/src/attendance/api.ts dispositionLabel). Anyone missing from the result is 'monthly',
 *  the same default resolveWageType applies everywhere else. */
export async function wageTypesForWorkers(
  orgId: string, userIds: string[],
): Promise<Map<string, WageType>> {
  const out = new Map<string, WageType>()
  const ids = [...new Set(userIds.filter(Boolean))]
  if (!ids.length) return out
  const users = await User.find({ orgId, firebaseUid: { $in: ids } })
    .select('firebaseUid wageType').lean() as any[]
  for (const u of users) out.set(String(u.firebaseUid), resolveWageType(u.wageType))
  return out
}

interface BaseEmployedWage { worker: EnrolledWorker; amount: number }

/** Per-worker monthly-equivalent wage for `month`, bounded by EMPLOYMENT — the roster is `Users
 *  employed at any point in the month` (enrolledWorkers + employedInRange, the single Phase 1
 *  definition — see attendanceCalendar.ts), not "every active WorkerWage row". Design doc §5.
 *
 *  PRICING is `monthlyWage` for BOTH types. A daily worker earns `monthlyWage / workingDays ×
 *  daysPresent`, so a full month of work IS `monthlyWage` and that is the right monthly-equivalent
 *  estimate — the estimate deliberately does not read attendance (that is the closed-month ACTUAL's
 *  job, computeMonth's real `present` days).
 *
 *  Returns each employed worker's FULL amount, UNSCALED by any elapsed-of-month fraction — this is
 *  the shared foundation both `sumWagePool` (a flat, wall-clock-independent register total — see its
 *  own docstring for why it must stay that way) and `employmentBoundedWagePool` (the time-weighted
 *  MIS ESTIMATE, below) are built from, so the two never drift on WHO is in the pool or HOW MUCH they
 *  are worth before any time-of-month weighting is applied.
 *
 *  A wage row with a `userId` that does NOT resolve to an employed User (no User doc, no
 *  `joinedOn`, or genuinely outside [joinedOn, leftOn] for this month) is excluded — that is exactly
 *  the bug this task fixes, not a case to special-case around.
 *
 *  Deliberately NOT filtered on `WorkerWage.active`: Phase 4 removed the deactivate/activate route
 *  and UI entirely, so `active: false` is now a state that can never be written or cleared through
 *  the app — only a relic on rows from before that removal. `computeMonth` (services/payroll.ts),
 *  the ACTUAL payout, has never read `active` and pays such a worker in full; this estimate/pool
 *  view used to disagree with that by silently excluding them. It no longer does.
 */
async function baseEmployedWages(
  orgId: string, month: string,
): Promise<{ perWorker: Map<string, BaseEmployedWage>; unmigratedTotal: number }> {
  const rows = await effectiveRows(orgId, month)

  // Rows with no userId at all (a legacy WorkerWage not yet migrated to a User account — see
  // migrate-worker-wages-to-users.ts) have no User to check employment against. They still cost the
  // mill money every month regardless of migration progress, so they are kept unconditionally, same
  // as sumWagePool always has — this is NOT the employment gate, it is a separate, deliberate
  // exception to it (see wageForMonth's docstring for the payability-vs-cost distinction).
  const unmigratedTotal = rows.filter(w => !w.userId).reduce((s, w) => s + (w.monthlyWage ?? 0), 0)
  const userRows = rows.filter(w => w.userId)

  const perWorker = new Map<string, BaseEmployedWage>()
  if (userRows.length) {
    const { first, last } = monthBounds(month)
    const roster = await enrolledWorkers(orgId)
    const rosterByUid = new Map(roster.map(w => [w.userId, w]))

    for (const w of userRows) {
      const worker = rosterByUid.get(w.userId)
      if (!worker || !employedInRange(worker, first, last)) continue
      // BOTH types price off `monthlyWage` now. A daily worker's pay is `monthlyWage / workingDays ×
      // daysPresent`, so their monthly-equivalent cost IS `monthlyWage` — the old
      // `dailyRate × workingDaysInMonth` conversion existed only to reach that same figure from a
      // stored per-day rate, and `dailyRate` is no longer an input. A legacy daily row that still
      // carries only `dailyRate` contributes 0 here rather than being converted on a guess; it is
      // already blocking close via openItems.workersWithoutWage, which is where it gets fixed.
      const amount = w.monthlyWage ?? 0
      perWorker.set(w.userId, { worker, amount })
    }
  }
  return { perWorker, unmigratedTotal }
}

/** The month's labour pool for MIS — Σ of every EMPLOYED worker's monthly-equivalent wage, the
 *  COST view. Deliberately FLAT — no `now` parameter, no elapsed-of-month weighting — this is the
 *  wage REGISTER total for `month`, a deterministic function of the wage rows and the roster alone.
 *  (The time-weighted open-month MIS ESTIMATE is `employmentBoundedWagePool`/`labourCostForMonth`
 *  below — a different question: "what does the register say" vs "how much of that is MTD cost".)
 *
 *  Once a month is closed MIS prefers the frozen PayrollMonth total over this estimate
 *  (services/payroll.ts labourCostForMonth), and this must never be double-counted against a
 *  payroll Expense posting — see the design doc's double-count hazard.
 */
export async function sumWagePool(orgId: string, month: string): Promise<number> {
  const { perWorker, unmigratedTotal } = await baseEmployedWages(orgId, month)
  let total = unmigratedTotal
  for (const { amount } of perWorker.values()) total += amount
  return total
}

/** 1-based day-of-month for a 'YYYY-MM-DD' string, if it falls within `month` — else null (an
 *  earlier or later month; the caller decides what that means for its own bound). */
const dayOfMonth = (dateStr: string, month: string): number | null =>
  dateStr.slice(0, 7) === month ? Number(dateStr.slice(8, 10)) : null

/** How much of the MONTH-TO-DATE window this ONE worker was actually employed for — pure date
 *  arithmetic against joinedOn/leftOn, never attendance (keeps the estimate cheap, per design §5).
 *
 *  Controller ruling 2026-08-18 (Task 6 review): a flat ORG-WIDE `elapsed.fraction` applied to every
 *  employed worker's full monthly-equivalent overstates a mid-month joiner/leaver — e.g. joining on
 *  the 16th with 20 of 30 days elapsed credited 20/30 of a month's wage for only 5 actually-employed
 *  days, a ~4x overstatement. That reproduces, in miniature, the exact "visible month-to-month jump
 *  for no real-world reason" bug this whole phase exists to eliminate.
 *
 *  Fix: clamp EACH worker's own employed window to [1, elapsed.day] (never past today, never before
 *  the month starts) before dividing by elapsed.days. A worker employed for the whole elapsed period
 *  gets exactly `elapsed.fraction` back — no regression for the common case (everyone who joined
 *  before this month and hasn't left). A mid-month joiner/leaver gets proportionally less. */
function workerElapsedFraction(
  worker: { joinedOn: string; leftOn?: string },
  month: string,
  elapsed: { day: number; days: number; fraction: number },
): number {
  if (elapsed.day <= 0) return 0   // future month — nothing has elapsed for anyone yet
  const joinedDay = dayOfMonth(worker.joinedOn, month)
  // joinedOn falls in an EARLIER month (the common case) → employed since day 1 of this month.
  // joinedOn can never fall in a LATER month here — employedInRange already excluded that worker.
  const effectiveStart = joinedDay ?? 1
  const leftDay = worker.leftOn ? dayOfMonth(worker.leftOn, month) : null
  // leftOn unset, or falls in a LATER month → still employed through the elapsed portion.
  // leftOn can never fall in an EARLIER month here — employedInRange already excluded that worker.
  const effectiveEnd = leftDay != null ? Math.min(leftDay, elapsed.day) : elapsed.day
  return Math.max(0, effectiveEnd - effectiveStart + 1) / elapsed.days
}

/** The open-month MIS ESTIMATE, per worker — `baseEmployedWages` (above) weighted by EACH worker's
 *  OWN `workerElapsedFraction` (above), not a flat org-wide one. Built once here so `labourCostForMonth`
 *  (the CM figure) and `labourByRole` (the detailed P&L role split) can never disagree about who is
 *  in the labour pool or how much of their wage counts as month-to-date — both are thin wrappers over
 *  this same resolution. Values here are FINAL — a caller must NOT multiply by `monthElapsed(...)
 *  .fraction` again, that would double-apply the weighting this function already did per-worker.
 *
 *  Unmigrated rows (no `userId`, see `baseEmployedWages`) have no employment window to weight by, so
 *  they fall back to the ORG-WIDE `elapsed.fraction` — the best available approximation when there is
 *  no person to check dates against.
 */
export interface EmploymentBoundedPool {
  /** userId -> monthly-equivalent wage, already weighted by THIS worker's own elapsed fraction. */
  perWorker: Map<string, number>
  /** Σ of active rows with NO userId, weighted by the org-wide elapsed fraction. */
  unmigratedTotal: number
}

export async function employmentBoundedWagePool(
  orgId: string, month: string, now: Date = new Date(),
): Promise<EmploymentBoundedPool> {
  const { perWorker: base, unmigratedTotal: unmigratedRaw } = await baseEmployedWages(orgId, month)
  const elapsed = monthElapsed(month, now)

  const perWorker = new Map<string, number>()
  for (const [uid, { worker, amount }] of base) {
    perWorker.set(uid, amount * workerElapsedFraction(worker, month, elapsed))
  }
  return { perWorker, unmigratedTotal: unmigratedRaw * elapsed.fraction }
}
