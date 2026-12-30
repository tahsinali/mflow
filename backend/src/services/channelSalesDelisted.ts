import ChannelSale from '../models/ChannelSale'

// "Potentially delisted" for the daily channel-sales receipt. The rule is Tahsin's (2026-12-30): a
// product with zero sales in a city on BOTH of the report's last two days (one day flagged too much by chance). The export has no zero rows — a product
// that sold nothing is simply absent — so "zero" is judged against what that city bought in the 30
// days before those two; without that, products never sold in a city would be listed there every day.
// Grouped by product NAME, like all channel analytics: a relist under a new listing id is not a miss.
export const DELISTED_ZERO_DAYS = 2
export const DELISTED_LOOKBACK_DAYS = 30
const DAY_MS = 86400000

export interface DelistedItem {
  productName: string
  lastSold: Date
  /** Units sold in this city over the lookback, i.e. before the zero days. */
  priorUnits: number
}
export interface DelistedCity {
  city: string
  /** False when the report has no sales at all for this city on one of the zero days: a gap in the report, not delistings. */
  reported: boolean
  items: DelistedItem[]
}
/** `from`..`asOf` are the zero days. */
export interface DelistedReport { from: Date; asOf: Date; cities: DelistedCity[] }

interface Row { saleDate: Date; productName: string; city: string; units: number }

export function computePotentiallyDelisted(rows: Row[], asOf: Date): DelistedReport {
  const end = asOf.getTime()
  const zeroFrom = end - (DELISTED_ZERO_DAYS - 1) * DAY_MS
  const start = zeroFrom - DELISTED_LOOKBACK_DAYS * DAY_MS
  const cities = new Map<string, { days: Set<number>; sold: Set<string>; prior: Map<string, DelistedItem> }>()
  for (const r of rows) {
    const t = new Date(r.saleDate).getTime()
    if (r.units <= 0 || t < start || t > end) continue
    let c = cities.get(r.city)
    if (!c) cities.set(r.city, c = { days: new Set(), sold: new Set(), prior: new Map() })
    // The channel re-cases names ("Drink Mix" / "drink mix"); that is one product, not a delisting.
    const key = r.productName.trim().toLowerCase()
    if (t >= zeroFrom) { c.days.add(t); c.sold.add(key); continue }
    const p = c.prior.get(key)
    if (!p) c.prior.set(key, { productName: r.productName, lastSold: new Date(t), priorUnits: r.units })
    else {
      p.priorUnits += r.units
      if (t > p.lastSold.getTime()) p.lastSold = new Date(t)
    }
  }
  return {
    from: new Date(zeroFrom),
    asOf,
    cities: [...cities].sort(([a], [b]) => a.localeCompare(b)).map(([city, c]) => ({
      city,
      reported: c.days.size === DELISTED_ZERO_DAYS,
      // Biggest sellers first: a zero there is the least likely to be chance.
      items: c.days.size < DELISTED_ZERO_DAYS ? [] : [...c.prior]
        .filter(([key]) => !c.sold.has(key)).map(([, p]) => p)
        .sort((a, b) => b.priorUnits - a.priorUnits || a.productName.localeCompare(b.productName)),
    })),
  }
}

export async function getPotentiallyDelisted(orgId: string, channel: string, asOf: Date): Promise<DelistedReport> {
  const rows = await ChannelSale.find({
    orgId, channel,
    saleDate: { $gte: new Date(asOf.getTime() - (DELISTED_LOOKBACK_DAYS + DELISTED_ZERO_DAYS - 1) * DAY_MS), $lte: asOf },
  }).select('saleDate productName city units').lean() as unknown as Row[]
  return computePotentiallyDelisted(rows, asOf)
}
