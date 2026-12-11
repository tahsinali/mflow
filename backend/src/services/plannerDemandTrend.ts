import DemandWeek from '../models/DemandWeek'
import PlannerProduct from '../models/PlannerProduct'
import { windowOrders } from './plannerDemand'
import { plannerToday } from './plannerBoard'
import { shiftDate } from './attendanceCalendar'

// The demand and fulfilment trend: units and kg ordered, and shipped against those same POs, in each of WEEKS windows (7-day weeks, or a range's windows). Stored per
// window (DemandWeek) and read back; a window is counted again only when stale — past ones after a day, the current
// one after 10 minutes. Whatever is missing or stale is counted with ONE orders query over the whole span, then stored.
export const WEEKS = 8
const DAY_MS = 24 * 60 * 60 * 1000
const CURRENT_MS = 10 * 60 * 1000

// rs = ₹ at PO line prices (ex-GST), unpricedUnits = units with no price — plant manager only: the route strips both.
export interface TrendChannel { key: string; label: string; units: number; kg: number; rs?: number }
export interface TrendShipped { units: number; kg: number; unsizedUnits: number; rs?: number; unpricedUnits?: number; byChannel: TrendChannel[] }
export interface TrendWeek { start: string; end: string; units: number; kg: number; unsizedUnits: number; rs?: number; unpricedUnits?: number; partial: boolean; byChannel: TrendChannel[]; shippedByDue: TrendShipped }

/** Drop every ₹ figure from a trend (for anyone but a plant manager). */
export function withoutRupees(weeks: TrendWeek[]): TrendWeek[] {
  const ch = (c: TrendChannel) => ({ key: c.key, label: c.label, units: c.units, kg: c.kg })
  return weeks.map(({ rs: _r, unpricedUnits: _u, ...w }) => {
    const { rs: _sr, unpricedUnits: _su, ...s } = w.shippedByDue
    return { ...w, byChannel: w.byChannel.map(ch), shippedByDue: { ...s, byChannel: s.byChannel.map(ch) } }
  })
}
// A company's name from one of its brands: the city a short name ends with goes ("FirstClub Bangalore" → "FirstClub").
const CITY = /\s+(bangalore|bengaluru|blr|hyderabad|hyd|mumbai|delhi|ncr|gurgaon|gurugram|noida|chennai|pune|kolkata|ahmedabad)$/i
export const channelLabel = (brand: string) => brand.replace(CITY, '').trim() || brand

// Incoming demand's date range (Tahsin 2026-12-11): Last 7 / 15 / 30 days, or month to date — each window ends today.
// The same rule as the page's frontend/src/planner/demandRange.ts (its tables compare the last two windows): keep in step.
export type DemandRange = '7' | '15' | '30' | 'mtd'
export const isDemandRange = (v: unknown): v is DemandRange => v === '7' || v === '15' || v === '30' || v === 'mtd'
export interface TrendWindow { from: string; to: string }
export function trendWindows(range: DemandRange, today: string): TrendWindow[] {
  return Array.from({ length: WEEKS }, (_, i) => {
    const back = WEEKS - 1 - i
    if (range !== 'mtd') {
      const n = Number(range), to = shiftDate(today, -n * back)
      return { from: shiftDate(to, -(n - 1)), to }
    }
    const [y, m, d] = today.split('-').map(Number)
    const first = new Date(Date.UTC(y, m - 1 - back, 1))
    const len = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate()
    const from = first.toISOString().slice(0, 10)
    return { from, to: shiftDate(from, Math.min(d, len) - 1) }
  })
}

// The 8 windows of 7 days ending with `start`'s (the original weekly trend).
export async function demandTrend(orgId: string, start: string, now: Date = new Date()): Promise<TrendWeek[]> {
  const wins = Array.from({ length: WEEKS }, (_, i) => { const from = shiftDate(start, (i - (WEEKS - 1)) * 7); return { from, to: shiftDate(from, 6) } })
  return trendOver(orgId, wins, now)
}

// The 8 windows of a range, ending today.
export async function demandTrendRange(orgId: string, range: DemandRange, now: Date = new Date()): Promise<TrendWeek[]> {
  const { today } = await plannerToday(orgId, now)
  return trendOver(orgId, trendWindows(range, today), now)
}

// A window's stored key: a 7-day window keeps its first day (as ever); any other length is `from~to`, so a 15-day and a
// 7-day window starting the same day never share a row (one field, no new unique index).
const keyOf = (w: TrendWindow) => (shiftDate(w.from, 6) === w.to ? w.from : `${w.from}~${w.to}`)

async function trendOver(orgId: string, wins: TrendWindow[], now: Date): Promise<TrendWeek[]> {
  const { tz, today } = await plannerToday(orgId, now)
  const keys = wins.map(keyOf)
  const winOf = new Map(wins.map((w, i) => [keys[i], w]))
  const stored = new Map((await DemandWeek.find({ orgId, start: { $in: keys } }).lean() as any[]).map(w => [w.start as string, w]))
  const fresh = (s: string) => {
    const w = stored.get(s)
    if (!w || !w.byChannel || !w.shippedByDue || w.rs == null) return false
    const age = now.getTime() - new Date(w.computedAt).getTime()
    return winOf.get(s)!.to < today ? age < DAY_MS : age < CURRENT_MS
  }
  const need = keys.filter(s => !fresh(s))
  if (need.length) {
    const from = need.map(k => winOf.get(k)!.from).sort()[0], to = need.map(k => winOf.get(k)!.to).sort().pop()!
    const [{ rows }, prods] = await Promise.all([
      windowOrders(orgId, tz, from, to, true),   // ₹ stored; the route hands it to a plant manager only
      PlannerProduct.find({ orgId }).select('ourSku packSizeGrams').lean() as Promise<any[]>,
    ])
    const size = new Map(prods.map(p => [p.ourSku as string, p.packSizeGrams as number | null]))
    const blank = () => ({ units: 0, kg: 0, unsizedUnits: 0, rs: 0, unpricedUnits: 0, ch: new Map<string, TrendChannel>() })
    const tally = new Map(need.map(s => [s, blank()]))
    const byDue = new Map(need.map(s => [s, blank()]))
    for (const r of rows) {
      const g = size.get(r.ourSku) ?? r.packSizeGrams ?? null
      for (const so of r.sos) {
        const s = need.find(x => so.target! >= winOf.get(x)!.from && so.target! <= winOf.get(x)!.to)
        if (!s) continue
        const t = tally.get(s)!
        t.units += so.orderedUnits
        if (g) t.kg += (so.orderedUnits * g) / 1000; else t.unsizedUnits += so.orderedUnits
        t.rs += so.orderedValue ?? 0; t.unpricedUnits += so.unpricedUnits ?? 0
        const key = (so.clientGstin ?? '').slice(2, 12) || so.brand
        const c = t.ch.get(key) ?? { key, label: channelLabel(so.brand), units: 0, kg: 0, rs: 0 }
        c.units += so.orderedUnits
        if (g) c.kg += (so.orderedUnits * g) / 1000
        c.rs! += so.orderedValue ?? 0
        t.ch.set(key, c)
        const d = byDue.get(s)!, out = so.dispatchedUnits
        d.units += out
        if (g) d.kg += (out * g) / 1000; else d.unsizedUnits += out
        d.rs += so.dispatchedValue ?? 0
        const dc = d.ch.get(key) ?? { key, label: channelLabel(so.brand), units: 0, kg: 0, rs: 0 }
        dc.units += out
        if (g) dc.kg += (out * g) / 1000
        dc.rs! += so.dispatchedValue ?? 0
        d.ch.set(key, dc)
      }
    }
    const channels = (ch: Map<string, TrendChannel>) => [...ch.values()].map(c => ({ ...c, kg: Math.round(c.kg * 10) / 10, rs: Math.round(c.rs ?? 0) })).sort((a, b) => a.label.localeCompare(b.label))
    const doc = (s: string) => {
      const t = tally.get(s)!, d = byDue.get(s)!
      return { units: t.units, kg: Math.round(t.kg * 10) / 10, unsizedUnits: t.unsizedUnits, rs: Math.round(t.rs), unpricedUnits: t.unpricedUnits, computedAt: now, byChannel: channels(t.ch),
        shippedByDue: { units: d.units, kg: Math.round(d.kg * 10) / 10, unsizedUnits: d.unsizedUnits, rs: Math.round(d.rs), unpricedUnits: d.unpricedUnits, byChannel: channels(d.ch) } }
    }
    await DemandWeek.bulkWrite(need.map(s => ({ updateOne: { filter: { orgId, start: s }, update: { $set: doc(s) as any }, upsert: true } })), { ordered: false })
    for (const s of need) stored.set(s, { start: s, ...doc(s) })
  }
  return keys.map(s => {
    const w = stored.get(s)!, win = winOf.get(s)!
    return { start: win.from, end: win.to, units: w.units ?? 0, kg: w.kg ?? 0, unsizedUnits: w.unsizedUnits ?? 0, rs: w.rs ?? 0, unpricedUnits: w.unpricedUnits ?? 0, partial: win.to > today,   // a window ending today counts in full (Incoming demand: last 7 days to today, Tahsin 2026-11-20)
      byChannel: (w.byChannel ?? []).map((c: any) => ({ key: c.key, label: c.label, units: c.units ?? 0, kg: c.kg ?? 0, rs: c.rs ?? 0 })),
      shippedByDue: { units: w.shippedByDue?.units ?? 0, kg: w.shippedByDue?.kg ?? 0, unsizedUnits: w.shippedByDue?.unsizedUnits ?? 0, rs: w.shippedByDue?.rs ?? 0, unpricedUnits: w.shippedByDue?.unpricedUnits ?? 0,
        byChannel: (w.shippedByDue?.byChannel ?? []).map((c: any) => ({ key: c.key, label: c.label, units: c.units ?? 0, kg: c.kg ?? 0, rs: c.rs ?? 0 })) } }
  })
}
