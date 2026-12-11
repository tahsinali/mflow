import { addDays } from './dates'

// Incoming demand's date range (Tahsin 2026-12-11): Last 7 / 15 / 30 days, or month to date. Every window ends today
// (counted in full). The comparison is the window just before it: the N days before, or for MTD the same days of last
// month (LMTD: 1st up to today's day, clamped to that month's length). The server builds the trend's windows with the
// same rule (backend services/plannerDemandTrend.ts trendWindows) — keep the two in step.
export type DemandRange = '7' | '15' | '30' | 'mtd'
export const DEMAND_RANGES: [DemandRange, string][] = [['7', 'Last 7 days'], ['15', 'Last 15 days'], ['30', 'Last 30 days'], ['mtd', 'MTD']]
export interface Win { from: string; to: string }

const daysIn = (y: number, m: number) => new Date(Date.UTC(y, m + 1, 0)).getUTCDate()   // m 0-based

/** The window `back` steps before the current one (0 = current), for `range`, ending `today`. */
export function demandWindow(range: DemandRange, today: string, back = 0): Win {
  if (range !== 'mtd') {
    const n = Number(range)
    const to = addDays(today, -n * back)
    return { from: addDays(to, -(n - 1)), to }
  }
  const [y, m, d] = today.split('-').map(Number)
  const first = new Date(Date.UTC(y, m - 1 - back, 1))
  const fy = first.getUTCFullYear(), fm = first.getUTCMonth()
  const from = first.toISOString().slice(0, 10)
  return { from, to: addDays(from, Math.min(d, daysIn(fy, fm)) - 1) }
}

/** What the window is called in headings: "Last 15 days" / "MTD" and, for the one before, "previous 15 days" / "LMTD". */
export const rangeName = (range: DemandRange, prev = false) =>
  range === 'mtd' ? (prev ? 'LMTD' : 'MTD') : prev ? `Previous ${range} days` : `Last ${range} days`
