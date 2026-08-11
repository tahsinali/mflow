const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000

// Half-open [start, end) UTC instants bounding an IST 'YYYY-MM'.
export function istMonthRange(month: string): { start: Date; end: Date } {
  const [y, m] = month.split('-').map(Number)
  const start = new Date(Date.UTC(y, m - 1, 1) - IST_OFFSET_MS)
  const end = new Date(Date.UTC(m === 12 ? y + 1 : y, m === 12 ? 0 : m, 1) - IST_OFFSET_MS)
  return { start, end }
}

const DAY_MS = 24 * 60 * 60 * 1000

// How much of an IST 'YYYY-MM' has elapsed as of `now`, in whole IST days.
//   - a fully-past month → { day: days, days, fraction: 1 }
//   - the in-progress current month → day = today's IST day-of-month, fraction = day/days
//   - a future month → { day: 0, days, fraction: 0 }
// Used to pro-rate the open-month wage ESTIMATE so a mid-month P&L compares MTD costs with MTD
// revenue instead of booking a whole month's salaries against a partial month's sales.
export function monthElapsed(month: string, now: Date = new Date()): { day: number; days: number; fraction: number } {
  const { start, end } = istMonthRange(month)
  const days = Math.round((end.getTime() - start.getTime()) / DAY_MS)   // 28..31 (India has no DST)
  if (now.getTime() >= end.getTime()) return { day: days, days, fraction: 1 }
  if (now.getTime() < start.getTime()) return { day: 0, days, fraction: 0 }
  const day = Math.min(days, Math.floor((now.getTime() - start.getTime()) / DAY_MS) + 1)  // 1-based, inclusive of today
  return { day, days, fraction: day / days }
}
