import { apiDownloadFile, apiGet, apiPost } from '../api/client'

export interface DayPoint {
  date: string; units: number; gmv: number
  byCity: Record<string, { units: number; gmv: number }>
}
export type GrowthStatus = 'change' | 'new' | 'resumed' | 'dormant' | 'no_prior'

export interface PeriodPoint {
  key: string; label: string; from: string; to: string
  units: number; gmv: number
  days: number; perDay: number; gmvPerDay: number
  complete: boolean
  changePct: number | null; gmvChangePct: number | null
}
export interface RecentTotals { units7: number; gmv7: number; units30: number; gmv30: number; cities30: CitySplit[] }
export interface EdgeTotals { firstUnits: number; lastUnits: number; firstGmv: number; lastGmv: number }
export interface CitySplit { city: string; units: number; gmv: number }
export interface ProductStat {
  productName: string
  channelSkus: string[]
  units: number
  gmv: number
  unitsShare: number
  gmvShare: number
  avgPrice: number
  wowPct: number | null
  momPct: number | null
  wowStatus: GrowthStatus
  momStatus: GrowthStatus
  /** Last 28 days vs first 28 of the window, units — see backend ProductStat.sinceStartPct. */
  sinceStartPct: number | null
  edgeTotals: EdgeTotals | null
  /** Plain totals for the last 7 / 30 days held — see Analytics.recentWindows. */
  recent: RecentTotals
  weeklyPerDay: number[]
  // GMV/day twins of the four growth figures, for the page's GMV view. No gmv*Status — status is
  // about whether anything sold, which the units one already answers.
  gmvWowPct: number | null
  gmvMomPct: number | null
  gmvSinceStartPct: number | null
  weeklyGmvPerDay: number[]
  activeDays: number
  unitsPerActiveDay: number
  firstSale: string
  lastSale: string
  cities: CitySplit[]
}
export interface CategoryStat {
  category: string
  products: number
  units: number
  gmv: number
  unitsShare: number
  gmvShare: number
  avgPrice: number
  unitsPerDay: number
  wowPct: number | null
  wowStatus: GrowthStatus
  momPct: number | null
  momStatus: GrowthStatus
  sinceStartPct: number | null
  edgeTotals: EdgeTotals | null
  /** Plain totals for the last 7 / 30 days held — see Analytics.recentWindows. */
  recent: RecentTotals
  weeklyPerDay: number[]
  gmvPerDay: number
  gmvWowPct: number | null
  gmvMomPct: number | null
  gmvSinceStartPct: number | null
  weeklyGmvPerDay: number[]
  /** This category's own week/month totals across the window — same buckets as the main chart. */
  periods: { weekly: PeriodPoint[]; monthly: PeriodPoint[] }
}
export interface Mover {
  productName: string
  recentPerDay: number
  priorPerDay: number
  changePct: number | null
  recentUnits: number
  priorUnits: number
}
export interface Analytics {
  window: { from: string; to: string; days: number } | null
  summary: {
    units: number; gmv: number; avgPrice: number
    unitsPerDay: number; products: number; channelSkus: number; top5UnitsShare: number
  }
  daily: DayPoint[]
  cities: CitySplit[]
  products: ProductStat[]
  categories: CategoryStat[]
  movers: {
    risers: Mover[]; fallers: Mover[]
    split: { priorFrom: string; priorTo: string; recentFrom: string; recentTo: string } | null
  }
  periods: { weekly: PeriodPoint[]; monthly: PeriodPoint[] }
  periodsAllTime: { weekly: PeriodPoint[]; monthly: PeriodPoint[] }
  /** The week the WoW columns report, against the week before it. */
  wowWeek: { from: string; to: string } | null
  weekLabels: string[]
  edgeWindows: { first: { from: string; to: string }; last: { from: string; to: string } } | null
  recentWindows: { d7: { from: string; to: string }; d30: { from: string; to: string } } | null
  /** Scope-wide last-7/30-day totals — the denominator for recent shares. */
  recentTotals: RecentTotals
}
export interface Coverage {
  from: string | null; to: string | null; days: number; cities: string[]; rows: number
}
export interface UploadResult {
  ok: true
  inserted: number; updated: number; unchanged: number
  rejected: { line: number; reason: string }[]
  rejectedCount: number
  restatements: { saleDate: string; channelSku: string; city: string; from: [number, number]; to: [number, number] }[]
  window: { from: string; to: string } | null
  /** Renamed columns the server identified by their contents. */
  inferred?: { field: string; header: string }[]
}
export interface SaleRow {
  saleDate: string; channelSku: string; city: string; units: number; gmv: number; sourceLabel: string
}

const qs = (o: Record<string, string | undefined>) => {
  const p = new URLSearchParams()
  for (const [k, v] of Object.entries(o)) if (v) p.set(k, v)
  const s = p.toString()
  return s ? `?${s}` : ''
}

export type Channel = 'firstclub' | 'blinkit'
type ScopeQuery = { channel?: Channel; from?: string; to?: string; city?: string }

export const fetchCoverage = (channel: Channel) => apiGet<Coverage>(`/channel-sales/coverage${qs({ channel })}`)

export const fetchAnalytics = (o: ScopeQuery) =>
  apiGet<Analytics>(`/channel-sales/analytics${qs(o)}`)

export const fetchProductRows = (productName: string, o: ScopeQuery) =>
  apiGet<{ rows: SaleRow[] }>(`/channel-sales/rows${qs({ productName, ...o })}`)

export const downloadPdf = (o: ScopeQuery) =>
  apiDownloadFile(`/channel-sales/pdf${qs(o)}`, 'channel-sales.pdf')

export const uploadCsv = (csv: string, filename: string) =>
  apiPost<UploadResult>('/channel-sales/upload', { csv, filename })

export interface Insights {
  text: string
  generatedAt: string | null
  fromModel?: boolean
  stale: boolean
  empty: boolean
}

export const fetchInsights = (o: ScopeQuery) =>
  apiGet<Insights>(`/channel-sales/insights${qs(o)}`)

export const makeInsights = (o: ScopeQuery) =>
  apiPost<Insights>('/channel-sales/insights', o)
