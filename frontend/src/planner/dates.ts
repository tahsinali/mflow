// Local date keys ('YYYY-MM-DD') are calendar dates, not instants: format them in UTC so the viewer's
// own timezone can never shift a day.
const at = (key: string) => new Date(`${key}T00:00:00Z`)
const fmt = (key: string, o: Intl.DateTimeFormatOptions) => at(key).toLocaleDateString('en-GB', { ...o, timeZone: 'UTC' }).replace(',', '')

export const addDays = (key: string, n: number) => new Date(at(key).getTime() + n * 864e5).toISOString().slice(0, 10)
export const fmtDay = (key: string) => fmt(key, { weekday: 'short', day: 'numeric' })                     // Thu 15
export const fmtDayMonth = (key: string) => fmt(key, { weekday: 'short', day: 'numeric', month: 'short' }) // Thu 15 Oct
export const fmtWeekday = (key: string) => fmt(key, { weekday: 'short' })                                  // Thu
export const fmtDateMonth = (key: string) => fmt(key, { day: 'numeric', month: 'short' })                  // 15 Oct

// Days a line or task can be moved to: today and the next 13 (carry over, or pull earlier), not its own day.
export const moveDays = (today: string, from: string) => Array.from({ length: 14 }, (_, i) => addDays(today, i)).filter(d => d !== from)
