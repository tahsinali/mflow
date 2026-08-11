import WorkerWage from '../models/WorkerWage'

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

export interface ResolvedWage {
  userId: string
  userName: string
  monthlyWage: number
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
 *  have to agree — two hand-rolled mappings is how the pair silently drifts apart. */
const toResolved = (r: any): ResolvedWage => ({
  userId: r.userId ?? '',
  userName: r.userName || r.workerName || '',
  monthlyWage: Number(r.monthlyWage) || 0,
  dailyHours: Number(r.dailyHours) || 8,
  dailyHoursExplicit: Number.isFinite(Number(r.dailyHours)) && Number(r.dailyHours) > 0,
  active: r.active !== false,
  effectiveMonth: r.effectiveMonth,
})

/** Every wage row in force for `month`, one per worker, INCLUDING rows not yet keyed to a user.
 *  Internal — callers pick the view they need via wageForMonth or sumWagePool below. */
async function effectiveRows(orgId: string, month: string): Promise<ResolvedWage[]> {
  // 'YYYY-MM' sorts lexicographically in chronological order, so a plain string sort is a date
  // sort here. Tie-break on _id is unreachable (unique index on orgId+userId+effectiveMonth) but
  // makes the pick deterministic if that index is ever dropped.
  const rows = await WorkerWage.find({ orgId, effectiveMonth: { $lte: month } })
    .sort({ effectiveMonth: -1, _id: -1 }).lean() as any[]

  const latest = new Map<string, ResolvedWage>()
  for (const r of rows) {
    // A row still awaiting migration has no userId; dedupe it on its raw name instead so it is
    // counted exactly once rather than dropped or double-counted.
    const key = r.userId || `name:${String(r.workerName ?? '').trim().toLowerCase()}`
    if (!key || key === 'name:' || latest.has(key)) continue   // first hit per worker is the latest
    latest.set(key, toResolved(r))
  }
  return [...latest.values()]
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
  return r ? toResolved(r) : null
}

/** The month's labour pool for MIS — Σ of every ACTIVE wage row, the COST view.
 *
 *  Unlike wageForMonth this deliberately COUNTS rows with no userId. A worker whose MFlow account
 *  hasn't been created yet still costs the mill their wage every month; dropping them here would
 *  understate labour cost by exactly their pay and make the MIS labour line depend on how far along
 *  account creation happens to be. Payability and cost are different questions.
 *
 *  Once a month is closed MIS prefers the frozen PayrollMonth total over this estimate
 *  (services/payroll.ts labourCostForMonth), and this must never be double-counted against a
 *  payroll Expense posting — see the design doc's double-count hazard. */
export async function sumWagePool(orgId: string, month: string): Promise<number> {
  let total = 0
  for (const w of await effectiveRows(orgId, month)) if (w.active) total += w.monthlyWage
  return total
}
