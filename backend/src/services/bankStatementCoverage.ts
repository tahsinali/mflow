// Which days of a month an account's committed statement actually covers, and where transactions are
// provably MISSING. A day with no rows is not evidence of a gap (Sundays, quiet days) — only a break in
// the bank's own running balance is: if the balance a day ends on doesn't equal the balance the next
// day-with-rows starts from, money moved in between that isn't in MFlow.
//
// Dates are the bank's own (IST) wall-clock digits stored as UTC (see mflow_bank_statement_dates_tz),
// so a line's day is its toISOString() date part.

export interface CoverageLine { date: Date | string | null; direction: string; amount: number; balanceAfter?: number | null }

export interface MonthCoverage {
  // Rows per day (YYYY-MM-DD) for days that have any.
  days: Record<string, number>
  firstDay: string | null
  lastDay: string | null
  // Days whose start balance doesn't connect to the previous day-with-rows' end balance (or, for the
  // first day, to the month's opening balance): transactions are missing just before this day.
  breaks: { day: string; after: string | null; expected: number; found: number }[]
  // False when rows carry no running balance at all — gaps can't be detected, only empty days shown.
  balanceChecked: boolean
}

const TOL = 1 // rupee rounding tolerance
const near = (a: number, b: number) => Math.abs(a - b) <= TOL
const dayOf = (d: Date | string) => new Date(d).toISOString().slice(0, 10)
const signed = (l: CoverageLine) => (l.direction === 'in' ? 1 : -1) * (Number(l.amount) || 0)

// A day's start and end balance, worked out from its rows WITHOUT trusting their order (bank exports
// are often newest-first, and date-only rows tie). Each row's "before" = balanceAfter − signed amount.
// The start is the one "before" no row ends on; the end is the one balanceAfter no row starts from.
// Returns null when the rows don't chain cleanly (missing balances, duplicates) — then skip the check.
export function dayEnds(rows: CoverageLine[]): { start: number; end: number } | null {
  if (!rows.length || rows.some(r => r.balanceAfter === null || r.balanceAfter === undefined)) return null
  const afters = rows.map(r => Number(r.balanceAfter))
  const befores = rows.map((r, i) => afters[i] - signed(r))
  const starts = befores.filter(b => !afters.some(a => near(a, b)))
  const ends = afters.filter(a => !befores.some(b => near(a, b)))
  if (starts.length !== 1 || ends.length !== 1) return null
  return { start: starts[0], end: ends[0] }
}

export function monthCoverage(lines: CoverageLine[], openingBalance: number | null): MonthCoverage {
  const byDay = new Map<string, CoverageLine[]>()
  for (const l of lines) {
    if (!l.date) continue
    const d = dayOf(l.date)
    if (!byDay.has(d)) byDay.set(d, [])
    byDay.get(d)!.push(l)
  }
  const dayKeys = [...byDay.keys()].sort()
  const days: Record<string, number> = {}
  for (const d of dayKeys) days[d] = byDay.get(d)!.length
  const balanceChecked = lines.some(l => l.balanceAfter !== null && l.balanceAfter !== undefined)

  const breaks: MonthCoverage['breaks'] = []
  if (balanceChecked) {
    // Opening balance anchors the first day — a month that starts mid-way (first piece not uploaded)
    // shows as a break on its first day. A ₹0 opening is usually a parser miss, so it isn't trusted.
    let prevEnd: number | null = openingBalance ? Number(openingBalance) : null
    let prevDay: string | null = null
    for (const d of dayKeys) {
      const e = dayEnds(byDay.get(d)!)
      if (!e) { prevEnd = null; prevDay = d; continue } // can't tell — don't guess across this day
      if (prevEnd !== null && !near(prevEnd, e.start)) breaks.push({ day: d, after: prevDay, expected: prevEnd, found: e.start })
      prevEnd = e.end; prevDay = d
    }
  }
  return { days, firstDay: dayKeys[0] ?? null, lastDay: dayKeys[dayKeys.length - 1] ?? null, breaks, balanceChecked }
}
