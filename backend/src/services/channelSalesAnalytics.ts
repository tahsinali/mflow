import ChannelSale from '../models/ChannelSale'

// Analytics over channel sell-through. Everything here is computed from the channel's own export and
// nothing else — no join to our POs, jobs or dispatch.
//
// Two rules this module keeps:
//  1. Group by `productName`, never by `channelSku`. The channel re-lists one physical product under
//     a fresh listing id over time; grouping by id shows a healthy product as a dying one plus a
//     newborn one. Name-grouping merges those automatically.
//  2. `gmv` is the channel's RETAIL value, not our revenue. Field names say `gmv` everywhere so it
//     can't quietly become "sales ₹" in a UI.

export interface DayPoint {
  date: string; units: number; gmv: number
  /** Per-city split for this day, so the daily chart can stack without a second round trip. */
  byCity: Record<string, { units: number; gmv: number }>
}
export interface CitySplit { city: string; units: number; gmv: number }

export interface ProductStat {
  productName: string
  channelSkus: string[]      // every listing id seen for this name (>1 ⇒ the channel re-listed it)
  units: number
  gmv: number
  unitsShare: number         // 0..1 of total units in the window
  gmvShare: number
  avgPrice: number           // gmv/units — the channel's realised retail price
  activeDays: number         // days with at least one sale
  unitsPerActiveDay: number
  firstSale: string
  lastSale: string
  cities: CitySplit[]
}

// A product's recent run-rate against its own earlier run-rate inside the same window. Compared on
// units/DAY, not totals, so an uneven split (a 31-day window halves 15/16) can't fake a trend.
export interface Mover {
  productName: string
  recentPerDay: number
  priorPerDay: number
  changePct: number | null   // null when it had no prior sales — a genuine new listing, not ∞% growth
  recentUnits: number
  priorUnits: number
}

export interface ChannelSalesAnalytics {
  window: { from: string; to: string; days: number } | null
  summary: {
    units: number; gmv: number; avgPrice: number
    unitsPerDay: number; products: number; channelSkus: number
    /** Share of units held by the top 5 products — how concentrated the channel is. */
    top5UnitsShare: number
  }
  daily: DayPoint[]
  cities: CitySplit[]
  products: ProductStat[]
  movers: { risers: Mover[]; fallers: Mover[]; split: { priorFrom: string; priorTo: string; recentFrom: string; recentTo: string } | null }
}

const iso = (d: Date) => new Date(d).toISOString().slice(0, 10)
const round = (n: number, p = 2) => Math.round(n * 10 ** p) / 10 ** p
const DAY = 86400000

export interface SaleRowLite {
  saleDate: Date; channelSku: string; productName: string; city: string; units: number; gmv: number
}

// PURE — unit-tested directly, no DB.
export function computeChannelSalesAnalytics(rows: SaleRowLite[]): ChannelSalesAnalytics {
  const empty: ChannelSalesAnalytics = {
    window: null,
    summary: { units: 0, gmv: 0, avgPrice: 0, unitsPerDay: 0, products: 0, channelSkus: 0, top5UnitsShare: 0 },
    daily: [], cities: [], products: [], movers: { risers: [], fallers: [], split: null },
  }
  if (!rows.length) return empty

  const ts = rows.map(r => new Date(r.saleDate).getTime())
  const from = new Date(Math.min(...ts))
  const to = new Date(Math.max(...ts))
  // Inclusive span. Rate denominators use the CALENDAR window, not the count of days that happen to
  // carry a row — a zero-sales day is a real zero and must drag the average down, not vanish from it.
  const days = Math.round((to.getTime() - from.getTime()) / DAY) + 1

  const totalUnits = rows.reduce((s, r) => s + r.units, 0)
  const totalGmv = rows.reduce((s, r) => s + r.gmv, 0)

  // Daily series — every calendar day in the window, including silent ones.
  const dayAgg = new Map<string, { units: number; gmv: number; byCity: Map<string, { units: number; gmv: number }> }>()
  for (const r of rows) {
    const k = iso(r.saleDate)
    let a = dayAgg.get(k)
    if (!a) { a = { units: 0, gmv: 0, byCity: new Map() }; dayAgg.set(k, a) }
    a.units += r.units; a.gmv += r.gmv
    const c = a.byCity.get(r.city) ?? { units: 0, gmv: 0 }
    c.units += r.units; c.gmv += r.gmv
    a.byCity.set(r.city, c)
  }
  const allCities = [...new Set(rows.map(r => r.city))].sort()
  const daily: DayPoint[] = []
  for (let t = from.getTime(); t <= to.getTime(); t += DAY) {
    const k = iso(new Date(t))
    const a = dayAgg.get(k)
    // Every city gets an explicit entry on every day — a city that sold nothing is a real zero, and
    // an absent key would make the stacked chart drop a segment rather than draw it flat.
    const byCity: Record<string, { units: number; gmv: number }> = {}
    for (const city of allCities) {
      const c = a?.byCity.get(city)
      byCity[city] = { units: c?.units ?? 0, gmv: round(c?.gmv ?? 0) }
    }
    daily.push({ date: k, units: a?.units ?? 0, gmv: round(a?.gmv ?? 0), byCity })
  }

  const cityAgg = new Map<string, CitySplit>()
  for (const r of rows) {
    const c = cityAgg.get(r.city) ?? { city: r.city, units: 0, gmv: 0 }
    c.units += r.units; c.gmv += r.gmv
    cityAgg.set(r.city, c)
  }
  const cities = [...cityAgg.values()].map(c => ({ ...c, gmv: round(c.gmv) })).sort((a, b) => b.units - a.units)

  // Per-product rollup, keyed on productName.
  interface Acc {
    units: number; gmv: number; skus: Set<string>; days: Set<string>
    first: number; last: number; cities: Map<string, CitySplit>
  }
  const prod = new Map<string, Acc>()
  for (const r of rows) {
    let a = prod.get(r.productName)
    if (!a) {
      a = { units: 0, gmv: 0, skus: new Set(), days: new Set(), first: Infinity, last: -Infinity, cities: new Map() }
      prod.set(r.productName, a)
    }
    const t = new Date(r.saleDate).getTime()
    a.units += r.units; a.gmv += r.gmv
    a.skus.add(r.channelSku); a.days.add(iso(r.saleDate))
    a.first = Math.min(a.first, t); a.last = Math.max(a.last, t)
    const c = a.cities.get(r.city) ?? { city: r.city, units: 0, gmv: 0 }
    c.units += r.units; c.gmv += r.gmv
    a.cities.set(r.city, c)
  }

  const products: ProductStat[] = [...prod.entries()].map(([productName, a]) => ({
    productName,
    channelSkus: [...a.skus].sort(),
    units: a.units,
    gmv: round(a.gmv),
    unitsShare: totalUnits ? round(a.units / totalUnits, 4) : 0,
    gmvShare: totalGmv ? round(a.gmv / totalGmv, 4) : 0,
    avgPrice: a.units ? round(a.gmv / a.units) : 0,
    activeDays: a.days.size,
    unitsPerActiveDay: a.days.size ? round(a.units / a.days.size) : 0,
    firstSale: iso(new Date(a.first)),
    lastSale: iso(new Date(a.last)),
    cities: [...a.cities.values()].map(c => ({ ...c, gmv: round(c.gmv) })).sort((x, y) => y.units - x.units),
  })).sort((x, y) => y.units - x.units)

  const top5UnitsShare = totalUnits
    ? round(products.slice(0, 5).reduce((s, p) => s + p.units, 0) / totalUnits, 4) : 0

  return {
    window: { from: iso(from), to: iso(to), days },
    summary: {
      units: totalUnits,
      gmv: round(totalGmv),
      avgPrice: totalUnits ? round(totalGmv / totalUnits) : 0,
      unitsPerDay: round(totalUnits / days),
      products: products.length,
      channelSkus: new Set(rows.map(r => r.channelSku)).size,
      top5UnitsShare,
    },
    daily, cities, products,
    movers: computeMovers(rows, from, to),
  }
}

// Split the window into two equal halves and compare each product's units/day across them. Needs at
// least 4 days to say anything honest; below that a "trend" is noise.
export function computeMovers(rows: SaleRowLite[], from: Date, to: Date): ChannelSalesAnalytics['movers'] {
  const days = Math.round((to.getTime() - from.getTime()) / DAY) + 1
  if (days < 4) return { risers: [], fallers: [], split: null }

  const priorDays = Math.floor(days / 2)
  const cut = from.getTime() + priorDays * DAY   // first instant of the recent half
  const recentDays = days - priorDays

  const agg = new Map<string, { prior: number; recent: number }>()
  for (const r of rows) {
    const a = agg.get(r.productName) ?? { prior: 0, recent: 0 }
    if (new Date(r.saleDate).getTime() < cut) a.prior += r.units
    else a.recent += r.units
    agg.set(r.productName, a)
  }

  const movers: Mover[] = [...agg.entries()].map(([productName, a]) => {
    const priorPerDay = a.prior / priorDays
    const recentPerDay = a.recent / recentDays
    return {
      productName,
      recentPerDay: round(recentPerDay), priorPerDay: round(priorPerDay),
      // No prior sales ⇒ a new listing. Reporting ∞% or 100% would rank noise above real movement.
      changePct: priorPerDay > 0 ? round((recentPerDay - priorPerDay) / priorPerDay * 100, 1) : null,
      recentUnits: a.recent, priorUnits: a.prior,
    }
  })

  // Rank by absolute units/day moved, so a 300% jump on 1 unit/day never outranks a real decline.
  const ranked = movers.filter(m => m.changePct !== null)
  const byDelta = (m: Mover) => m.recentPerDay - m.priorPerDay
  return {
    risers: [...ranked].filter(m => byDelta(m) > 0).sort((a, b) => byDelta(b) - byDelta(a)).slice(0, 8),
    fallers: [...ranked].filter(m => byDelta(m) < 0).sort((a, b) => byDelta(a) - byDelta(b)).slice(0, 8),
    split: {
      priorFrom: iso(from), priorTo: iso(new Date(cut - DAY)),
      recentFrom: iso(new Date(cut)), recentTo: iso(to),
    },
  }
}

export async function getChannelSalesAnalytics(
  orgId: string, channel: string, opts: { from?: Date; to?: Date; city?: string } = {},
): Promise<ChannelSalesAnalytics> {
  const q: any = { orgId, channel }
  if (opts.from || opts.to) {
    q.saleDate = {}
    if (opts.from) q.saleDate.$gte = opts.from
    if (opts.to) q.saleDate.$lte = opts.to
  }
  if (opts.city) q.city = opts.city
  const rows = await ChannelSale.find(q).select('saleDate channelSku productName city units gmv').lean() as any[]
  return computeChannelSalesAnalytics(rows)
}

// What windows exist at all — drives the page's date/city pickers without a full fetch.
export async function getChannelSalesCoverage(orgId: string, channel: string) {
  const rows = await ChannelSale.find({ orgId, channel }).select('saleDate city').lean() as any[]
  if (!rows.length) return { from: null, to: null, days: 0, cities: [], rows: 0 }
  const ts = rows.map(r => new Date(r.saleDate).getTime())
  return {
    from: iso(new Date(Math.min(...ts))),
    to: iso(new Date(Math.max(...ts))),
    days: new Set(rows.map(r => iso(r.saleDate))).size,
    cities: [...new Set(rows.map(r => r.city))].sort(),
    rows: rows.length,
  }
}
