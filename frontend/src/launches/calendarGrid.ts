import { istDayKey } from './itemState'

// Pure date maths for the month grid, kept out of the component so it can be exercised directly.
// Calendar code is where off-by-one errors live: the Monday-first lead offset, month boundaries,
// and whether a month needs five or six rows.

export interface MonthCell { key: string; dayOfMonth: number; inMonth: boolean }

/** First day of the IST month containing `d`, as a UTC-midnight anchor. */
export const monthAnchor = (d: Date | string): Date =>
  new Date(`${istDayKey(d).slice(0, 7)}-01T00:00:00Z`)

export const addMonths = (anchor: Date, n: number): Date =>
  new Date(Date.UTC(anchor.getUTCFullYear(), anchor.getUTCMonth() + n, 1))

/**
 * Whole weeks covering the anchor's month, MONDAY-FIRST — this is a work calendar, so the working
 * week should read as one block. Always 35 or 42 cells: a trailing week that is entirely next
 * month is dropped rather than drawn blank, but a month that genuinely needs six rows keeps them.
 */
export function monthCells(anchor: Date): MonthCell[] {
  const first = new Date(Date.UTC(anchor.getUTCFullYear(), anchor.getUTCMonth(), 1))
  const lead = (first.getUTCDay() + 6) % 7            // Sun=0 -> 6, Mon=1 -> 0
  const start = new Date(first.getTime() - lead * 86400000)
  const all: MonthCell[] = []
  for (let i = 0; i < 42; i++) {
    const date = new Date(start.getTime() + i * 86400000)
    all.push({
      key: date.toISOString().slice(0, 10),
      dayOfMonth: date.getUTCDate(),
      inMonth: date.getUTCMonth() === anchor.getUTCMonth() && date.getUTCFullYear() === anchor.getUTCFullYear(),
    })
  }
  return all.slice(35).some(c => c.inMonth) ? all : all.slice(0, 35)
}
