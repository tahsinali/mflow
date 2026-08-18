import WorkerWage from '../models/WorkerWage'
import User from '../models/User'
import { enrolledWorkers, employedInRange, calendarSettings, workingDaysInMonth } from './attendanceCalendar'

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
export type WageType = 'daily' | 'monthly'
const resolveWageType = (wageType?: string | null): WageType => (wageType === 'daily' ? 'daily' : 'monthly')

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
  active: r.active !== false,
  effectiveMonth: r.effectiveMonth,
})

/** Latest raw WorkerWage doc per worker, for `month`, INCLUDING rows not yet keyed to a user.
 *  No `type` resolution here — that needs a User lookup, done once by the caller. */
async function effectiveRawRows(orgId: string, month: string): Promise<any[]> {
  // 'YYYY-MM' sorts lexicographically in chronological order, so a plain string sort is a date
  // sort here. Tie-break on _id is unreachable (unique index on orgId+userId+effectiveMonth) but
  // makes the pick deterministic if that index is ever dropped.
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
  return withResolvedTypes(orgId, await effectiveRawRows(orgId, month))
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

const DAY_MS = 86_400_000

/** First/last calendar date of a 'YYYY-MM', duplicated from services/payroll.ts's `monthBounds`.
 *  payroll.ts imports THIS file (wageForMonth, sumWagePool, employmentBoundedWagePool), so importing
 *  its monthBounds back here would be a cycle — same formula, kept in both places on purpose. */
function monthBoundsOf(month: string): { first: string; last: string } {
  const first = `${month}-01`
  const d = new Date(Date.parse(`${first}T00:00:00Z`))
  d.setUTCMonth(d.getUTCMonth() + 1)
  return { first, last: new Date(d.getTime() - DAY_MS).toISOString().slice(0, 10) }
}

/** Per-worker monthly-equivalent wage for `month`, bounded by EMPLOYMENT — the roster is `Users
 *  employed at any point in the month` (enrolledWorkers + employedInRange, the single Phase 1
 *  definition — see attendanceCalendar.ts), not "every active WorkerWage row". Design doc §5: this
 *  is the open-month MIS ESTIMATE, and it is built once here so `sumWagePool` (labourCostForMonth,
 *  the CM figure) and `labourByRole` (the detailed P&L role split) can never disagree about who is
 *  in the labour pool — both are thin wrappers over this same resolution.
 *
 *  PRICING per worker, by type:
 *    - monthly → `monthlyWage`
 *    - daily   → `dailyRate × workingDaysInMonth(calendar)` — a monthly-equivalent, since the
 *      estimate deliberately does not read attendance (that is the closed-month ACTUAL's job,
 *      computeMonth's real `present` days). NOT yet scaled by `monthElapsed.fraction` — every
 *      caller applies that uniformly afterward, exactly as before this change.
 *
 *  A mid-month joiner/leaver is included or excluded WHOLESALE by `employedInRange`, never prorated
 *  to their partial window here: the caller's elapsed-fraction multiply already scales the whole
 *  pool to month-to-date in aggregate, and prorating a single worker's window ON TOP of that would
 *  double-discount them — plus it would need attendance-shaped logic this estimate is explicitly
 *  kept free of, to stay cheap.
 *
 *  A wage row with a `userId` that does NOT resolve to an employed User (no User doc, no
 *  `joinedOn`, or genuinely outside [joinedOn, leftOn] for this month) is excluded — that is exactly
 *  the bug this task fixes, not a case to special-case around.
 */
export interface EmploymentBoundedPool {
  /** userId -> monthly-equivalent wage, pre-elapsed-fraction. */
  perWorker: Map<string, number>
  /** Σ of active rows with NO userId — see the note on `unmigratedTotal` below. */
  unmigratedTotal: number
}

export async function employmentBoundedWagePool(orgId: string, month: string): Promise<EmploymentBoundedPool> {
  const rows = (await effectiveRows(orgId, month)).filter(w => w.active)

  // Rows with no userId at all (a legacy WorkerWage not yet migrated to a User account — see
  // migrate-worker-wages-to-users.ts) have no User to check employment against. They still cost the
  // mill money every month regardless of migration progress, so they are kept unconditionally, same
  // as sumWagePool always has — this is NOT the employment gate, it is a separate, deliberate
  // exception to it (see wageForMonth's docstring for the payability-vs-cost distinction).
  const unmigratedTotal = rows.filter(w => !w.userId).reduce((s, w) => s + (w.monthlyWage ?? 0), 0)
  const userRows = rows.filter(w => w.userId)

  const perWorker = new Map<string, number>()
  if (userRows.length) {
    const { first, last } = monthBoundsOf(month)
    const [roster, cal] = await Promise.all([enrolledWorkers(orgId), calendarSettings(orgId)])
    const rosterByUid = new Map(roster.map(w => [w.userId, w]))
    const workingDays = workingDaysInMonth(cal, month)

    for (const w of userRows) {
      const worker = rosterByUid.get(w.userId)
      if (!worker || !employedInRange(worker, first, last)) continue
      perWorker.set(w.userId, w.type === 'daily' ? (w.dailyRate ?? 0) * workingDays : (w.monthlyWage ?? 0))
    }
  }
  return { perWorker, unmigratedTotal }
}

/** The month's labour pool for MIS — Σ of every EMPLOYED worker's monthly-equivalent wage, the
 *  COST view. See `employmentBoundedWagePool` above for the roster/pricing rule this wraps.
 *
 *  Once a month is closed MIS prefers the frozen PayrollMonth total over this estimate
 *  (services/payroll.ts labourCostForMonth), and this must never be double-counted against a
 *  payroll Expense posting — see the design doc's double-count hazard.
 */
export async function sumWagePool(orgId: string, month: string): Promise<number> {
  const { perWorker, unmigratedTotal } = await employmentBoundedWagePool(orgId, month)
  let total = unmigratedTotal
  for (const v of perWorker.values()) total += v
  return total
}
