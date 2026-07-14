import type { OutcomeSection, LaggedLine } from './dailyReview'
import { startOfIstDay } from './fgValueReport'
import { soCode } from './productionProgress'

export interface LineOutcome { onTime: boolean; reason: 'late' | 'short' | 'expired' | null }

export function classifyLine(args: {
  qty: number
  dispatchedByDue: number
  finalDispatched: number
  poExpired: boolean
}): LineOutcome {
  if (args.dispatchedByDue >= args.qty) return { onTime: true, reason: null }
  if (args.poExpired) return { onTime: false, reason: 'expired' }
  if (args.finalDispatched >= args.qty) return { onTime: false, reason: 'late' }
  return { onTime: false, reason: 'short' }
}

const DAY_MS = 24 * 60 * 60 * 1000

export interface EnrichedLine {
  customer: string
  product: string
  dueDate: Date
  qty: number
  packSizeGrams: number
  dispatchedByDue: number
  finalDispatched: number
  poExpired: boolean
}

const kgOf = (l: EnrichedLine) => (l.qty * l.packSizeGrams) / 1000

export function buildOutcome7d(lines: EnrichedLine[], now: Date): OutcomeSection {
  // A line whose due day hasn't ENDED yet is still in flight — not a delivery failure. It only counts
  // as short/late once its deadline has passed (an already-fully-shipped line stays an on-time win even
  // early; an expired-PO line stays a failure). `pending` lines are excluded from the rate, the
  // sparkline and the lagged/"short" list — so e.g. a job due today doesn't read as short mid-day.
  const dueEnd = (l: EnrichedLine) => startOfIstDay(l.dueDate).getTime() + DAY_MS
  const classified = lines
    .map((l) => ({ l, c: classifyLine(l) }))
    .filter((x) => !(!x.c.onTime && x.c.reason !== 'expired' && now.getTime() < dueEnd(x.l)))
  const total = classified.length
  const onTime = classified.filter((x) => x.c.onTime).length
  const onTimeKg = classified.filter((x) => x.c.onTime).reduce((s, x) => s + kgOf(x.l), 0)
  const totalKg = classified.reduce((s, x) => s + kgOf(x.l), 0)

  // 7-day sparkline (oldest→newest), rate per IST due-day
  const today = startOfIstDay(now).getTime()
  const sparkline7d: number[] = []
  for (let i = 6; i >= 0; i--) {
    const dayStart = today - i * DAY_MS
    const dayLines = classified.filter((x) => startOfIstDay(x.l.dueDate).getTime() === dayStart)
    sparkline7d.push(dayLines.length === 0 ? 0 : Math.round((dayLines.filter((x) => x.c.onTime).length / dayLines.length) * 100))
  }

  const lagged: LaggedLine[] = classified
    .filter((x) => !x.c.onTime)
    .map((x) => ({
      soCode: soCode(x.l.customer, x.l.dueDate),
      customer: x.l.customer,
      product: x.l.product,
      dueDate: x.l.dueDate.toISOString(),
      reason: x.c.reason as 'late' | 'short' | 'expired',
      gapKg: Math.round((Math.max(0, x.l.qty - x.l.finalDispatched) * x.l.packSizeGrams) / 1000),
    }))
    .sort((a, b) => b.gapKg - a.gapKg || b.dueDate.localeCompare(a.dueDate))

  return {
    onTimeRate: total === 0 ? null : Math.round((onTime / total) * 100),
    onTimeRateKg: totalKg === 0 ? null : Math.round((onTimeKg / totalKg) * 100),
    lines: { onTime, total },
    sparkline7d,
    lagged,
  }
}
