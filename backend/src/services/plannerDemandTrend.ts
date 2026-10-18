import DemandWeek from '../models/DemandWeek'
import PlannerProduct from '../models/PlannerProduct'
import { windowOrders } from './plannerDemand'
import { plannerToday } from './plannerBoard'
import { shiftDate } from './attendanceCalendar'

// The incoming-demand trend: units and kg ordered in each of the WEEKS 7-day windows ending with `start`'s. Stored per
// window (DemandWeek) and read back; a window is counted again only when stale — past ones after a day, the current
// one after 10 minutes. Whatever is missing or stale is counted with ONE orders query over the whole span, then stored.
export const WEEKS = 8
const DAY_MS = 24 * 60 * 60 * 1000
const CURRENT_MS = 10 * 60 * 1000

export interface TrendWeek { start: string; end: string; units: number; kg: number; unsizedUnits: number; partial: boolean }

export async function demandTrend(orgId: string, start: string, now: Date = new Date()): Promise<TrendWeek[]> {
  const { tz, today } = await plannerToday(orgId, now)
  const starts = Array.from({ length: WEEKS }, (_, i) => shiftDate(start, (i - (WEEKS - 1)) * 7))
  const stored = new Map((await DemandWeek.find({ orgId, start: { $in: starts } }).lean() as any[]).map(w => [w.start as string, w]))
  const fresh = (s: string) => {
    const w = stored.get(s)
    if (!w) return false
    const age = now.getTime() - new Date(w.computedAt).getTime()
    return shiftDate(s, 6) < today ? age < DAY_MS : age < CURRENT_MS
  }
  const need = starts.filter(s => !fresh(s))
  if (need.length) {
    const from = need[0], to = shiftDate(need[need.length - 1], 6)
    const [{ rows }, prods] = await Promise.all([
      windowOrders(orgId, tz, from, to),
      PlannerProduct.find({ orgId }).select('ourSku packSizeGrams').lean() as Promise<any[]>,
    ])
    const size = new Map(prods.map(p => [p.ourSku as string, p.packSizeGrams as number | null]))
    const tally = new Map(need.map(s => [s, { units: 0, kg: 0, unsizedUnits: 0 }]))
    for (const r of rows) {
      const g = size.get(r.ourSku) ?? r.packSizeGrams ?? null
      for (const so of r.sos) {
        const s = need.find(x => so.target! >= x && so.target! <= shiftDate(x, 6))
        if (!s) continue
        const t = tally.get(s)!
        t.units += so.orderedUnits
        if (g) t.kg += (so.orderedUnits * g) / 1000; else t.unsizedUnits += so.orderedUnits
      }
    }
    await DemandWeek.bulkWrite(need.map(s => ({ updateOne: {
      filter: { orgId, start: s },
      update: { $set: { ...tally.get(s)!, kg: Math.round(tally.get(s)!.kg * 10) / 10, computedAt: now } },
      upsert: true,
    } })), { ordered: false })
    for (const s of need) stored.set(s, { start: s, ...tally.get(s)!, kg: Math.round(tally.get(s)!.kg * 10) / 10, computedAt: now })
  }
  return starts.map(s => {
    const w = stored.get(s)!
    return { start: s, end: shiftDate(s, 6), units: w.units ?? 0, kg: w.kg ?? 0, unsizedUnits: w.unsizedUnits ?? 0, partial: shiftDate(s, 6) >= today }
  })
}
