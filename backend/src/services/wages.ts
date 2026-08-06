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
  active: boolean
  effectiveMonth: string
}

/** Every worker's effective wage for `month` ('YYYY-MM'), keyed by userId. Inactive rows are
 *  included — callers decide whether an inactive worker is in scope, because "inactive" means
 *  different things to a payout run and to the MIS pool. */
export async function wageForMonth(orgId: string, month: string): Promise<Map<string, ResolvedWage>> {
  // 'YYYY-MM' sorts lexicographically in chronological order, so a plain string sort is a date
  // sort here. Tie-break on _id is unreachable (unique index on orgId+userId+effectiveMonth) but
  // makes the pick deterministic if that index is ever dropped.
  const rows = await WorkerWage.find({ orgId, effectiveMonth: { $lte: month } })
    .sort({ effectiveMonth: -1, _id: -1 }).lean() as any[]

  const latest = new Map<string, ResolvedWage>()
  for (const r of rows) {
    if (!r.userId || latest.has(r.userId)) continue   // first hit per worker is the latest row
    latest.set(r.userId, {
      userId: r.userId,
      userName: r.userName ?? '',
      monthlyWage: Number(r.monthlyWage) || 0,
      dailyHours: Number(r.dailyHours) || 8,
      active: r.active !== false,
      effectiveMonth: r.effectiveMonth,
    })
  }
  return latest
}

/** The month's labour pool for MIS — Σ of every ACTIVE worker's effective wage.
 *
 *  NOTE for the payroll build: once a month is closed, MIS should prefer the frozen PayrollMonth
 *  total over this estimate, and this must never be double-counted against a payroll Expense
 *  posting. See the design doc's "double-count hazard". */
export async function sumWagePool(orgId: string, month: string): Promise<number> {
  const wages = await wageForMonth(orgId, month)
  let total = 0
  for (const w of wages.values()) if (w.active) total += w.monthlyWage
  return total
}
