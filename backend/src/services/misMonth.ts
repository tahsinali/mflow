const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000

// Half-open [start, end) UTC instants bounding an IST 'YYYY-MM'.
export function istMonthRange(month: string): { start: Date; end: Date } {
  const [y, m] = month.split('-').map(Number)
  const start = new Date(Date.UTC(y, m - 1, 1) - IST_OFFSET_MS)
  const end = new Date(Date.UTC(m === 12 ? y + 1 : y, m === 12 ? 0 : m, 1) - IST_OFFSET_MS)
  return { start, end }
}
