import DemandWeek from '../models/DemandWeek'
import PlannerProduct from '../models/PlannerProduct'
import { windowOrders } from './plannerDemand'
import { shippedLines } from './plannerShipped'
import { plannerToday } from './plannerBoard'
import { shiftDate } from './attendanceCalendar'

// The demand and fulfilment trend: units and kg ordered (by due date) and dispatched (by the day it left, from
// challans) in each of the WEEKS 7-day windows ending with `start`'s. Stored per
// window (DemandWeek) and read back; a window is counted again only when stale — past ones after a day, the current
// one after 10 minutes. Whatever is missing or stale is counted with ONE orders query over the whole span, then stored.
export const WEEKS = 8
const DAY_MS = 24 * 60 * 60 * 1000
const CURRENT_MS = 10 * 60 * 1000

export interface TrendChannel { key: string; label: string; units: number; kg: number }
export interface TrendShipped { units: number; kg: number; unsizedUnits: number; byChannel: TrendChannel[] }
export interface TrendWeek { start: string; end: string; units: number; kg: number; unsizedUnits: number; partial: boolean; byChannel: TrendChannel[]; shipped: TrendShipped; shippedByDue: TrendShipped }
// A company's name from one of its brands: the city a short name ends with goes ("FirstClub Bangalore" → "FirstClub").
const CITY = /\s+(bangalore|bengaluru|blr|hyderabad|hyd|mumbai|delhi|ncr|gurgaon|gurugram|noida|chennai|pune|kolkata|ahmedabad)$/i
export const channelLabel = (brand: string) => brand.replace(CITY, '').trim() || brand

export async function demandTrend(orgId: string, start: string, now: Date = new Date()): Promise<TrendWeek[]> {
  const { tz, today } = await plannerToday(orgId, now)
  const starts = Array.from({ length: WEEKS }, (_, i) => shiftDate(start, (i - (WEEKS - 1)) * 7))
  const stored = new Map((await DemandWeek.find({ orgId, start: { $in: starts } }).lean() as any[]).map(w => [w.start as string, w]))
  const fresh = (s: string) => {
    const w = stored.get(s)
    if (!w || !w.byChannel || !w.shipped || !w.shippedByDue) return false
    const age = now.getTime() - new Date(w.computedAt).getTime()
    return shiftDate(s, 6) < today ? age < DAY_MS : age < CURRENT_MS
  }
  const need = starts.filter(s => !fresh(s))
  if (need.length) {
    const from = need[0], to = shiftDate(need[need.length - 1], 6)
    const [{ rows }, prods, shipped] = await Promise.all([
      windowOrders(orgId, tz, from, to),
      PlannerProduct.find({ orgId }).select('ourSku packSizeGrams').lean() as Promise<any[]>,
      shippedLines(orgId, tz, from, to),
    ])
    const size = new Map(prods.map(p => [p.ourSku as string, p.packSizeGrams as number | null]))
    const tally = new Map(need.map(s => [s, { units: 0, kg: 0, unsizedUnits: 0, ch: new Map<string, TrendChannel>() }]))
    const byDue = new Map(need.map(s => [s, { units: 0, kg: 0, unsizedUnits: 0, ch: new Map<string, TrendChannel>() }]))
    for (const r of rows) {
      const g = size.get(r.ourSku) ?? r.packSizeGrams ?? null
      for (const so of r.sos) {
        const s = need.find(x => so.target! >= x && so.target! <= shiftDate(x, 6))
        if (!s) continue
        const t = tally.get(s)!
        t.units += so.orderedUnits
        if (g) t.kg += (so.orderedUnits * g) / 1000; else t.unsizedUnits += so.orderedUnits
        const key = (so.clientGstin ?? '').slice(2, 12) || so.brand
        const c = t.ch.get(key) ?? { key, label: channelLabel(so.brand), units: 0, kg: 0 }
        c.units += so.orderedUnits
        if (g) c.kg += (so.orderedUnits * g) / 1000
        t.ch.set(key, c)
        const d = byDue.get(s)!, out = so.dispatchedUnits
        d.units += out
        if (g) d.kg += (out * g) / 1000; else d.unsizedUnits += out
        const dc = d.ch.get(key) ?? { key, label: channelLabel(so.brand), units: 0, kg: 0 }
        dc.units += out
        if (g) dc.kg += (out * g) / 1000
        d.ch.set(key, dc)
      }
    }
    const out = new Map(need.map(s => [s, { units: 0, kg: 0, unsizedUnits: 0, ch: new Map<string, TrendChannel>() }]))
    for (const l of shipped) {
      const s = need.find(x => l.date >= x && l.date <= shiftDate(x, 6))
      if (!s) continue
      const g = size.get(l.key) ?? l.packSizeGrams
      const t = out.get(s)!
      t.units += l.units
      if (g) t.kg += (l.units * g) / 1000; else t.unsizedUnits += l.units
      const key = l.gstin.slice(2, 12) || l.brand
      const c = t.ch.get(key) ?? { key, label: channelLabel(l.brand), units: 0, kg: 0 }
      c.units += l.units
      if (g) c.kg += (l.units * g) / 1000
      t.ch.set(key, c)
    }
    const channels = (ch: Map<string, TrendChannel>) => [...ch.values()].map(c => ({ ...c, kg: Math.round(c.kg * 10) / 10 })).sort((a, b) => a.label.localeCompare(b.label))
    const doc = (s: string) => {
      const t = tally.get(s)!, o = out.get(s)!, d = byDue.get(s)!
      return { units: t.units, kg: Math.round(t.kg * 10) / 10, unsizedUnits: t.unsizedUnits, computedAt: now, byChannel: channels(t.ch),
        shipped: { units: o.units, kg: Math.round(o.kg * 10) / 10, unsizedUnits: o.unsizedUnits, byChannel: channels(o.ch) },
        shippedByDue: { units: d.units, kg: Math.round(d.kg * 10) / 10, unsizedUnits: d.unsizedUnits, byChannel: channels(d.ch) } }
    }
    await DemandWeek.bulkWrite(need.map(s => ({ updateOne: { filter: { orgId, start: s }, update: { $set: doc(s) as any }, upsert: true } })), { ordered: false })
    for (const s of need) stored.set(s, { start: s, ...doc(s) })
  }
  return starts.map(s => {
    const w = stored.get(s)!
    return { start: s, end: shiftDate(s, 6), units: w.units ?? 0, kg: w.kg ?? 0, unsizedUnits: w.unsizedUnits ?? 0, partial: shiftDate(s, 6) >= today,
      byChannel: (w.byChannel ?? []).map((c: any) => ({ key: c.key, label: c.label, units: c.units ?? 0, kg: c.kg ?? 0 })),
      shipped: { units: w.shipped?.units ?? 0, kg: w.shipped?.kg ?? 0, unsizedUnits: w.shipped?.unsizedUnits ?? 0,
        byChannel: (w.shipped?.byChannel ?? []).map((c: any) => ({ key: c.key, label: c.label, units: c.units ?? 0, kg: c.kg ?? 0 })) },
      shippedByDue: { units: w.shippedByDue?.units ?? 0, kg: w.shippedByDue?.kg ?? 0, unsizedUnits: w.shippedByDue?.unsizedUnits ?? 0,
        byChannel: (w.shippedByDue?.byChannel ?? []).map((c: any) => ({ key: c.key, label: c.label, units: c.units ?? 0, kg: c.kg ?? 0 })) } }
  })
}
