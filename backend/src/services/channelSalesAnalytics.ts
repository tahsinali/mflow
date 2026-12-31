import ChannelSale from '../models/ChannelSale'
import { CATEGORY_ORDER, categoryOf } from './channelSalesCategories'

// Analytics over channel sell-through. Everything here is computed from the channel's own export and
// nothing else — no join to our POs, jobs or dispatch.
//
// Two rules this module keeps:
//  1. Group by `productName`, never by `channelSku`. The channel re-lists one physical product under
//     a fresh listing id over time; grouping by id shows a healthy product as a dying one plus a
//     newborn one. Name-grouping merges those automatically.
//  2. `gmv` is the channel's RETAIL value, not our revenue. Field names say `gmv` everywhere so it
//     can't quietly become "sales ₹" in a UI.

// One calendar week or month of the window. `days` counts only the period's days that actually fall
// INSIDE the window, and `complete` says whether the whole period does — because August starts and
// ends mid-week and the current month is always partial, so raw totals would show a 3-day week as a
// collapse. Growth is therefore compared on `perDay`, never on totals, whenever a period is partial.
export interface PeriodPoint {
  key: string            // '2026-W31' | '2026-08'
  label: string          // '28 Jul – 3 Aug' | 'Aug 2026'
  from: string
  to: string
  units: number
  gmv: number
  days: number
  perDay: number         // units per day across `days`
  /** GMV per day across `days` — the same rate, measured in money instead of packs. */
  gmvPerDay: number
  complete: boolean
  /** Change vs the immediately preceding period, on units/day. null when there is no prior period. */
  changePct: number | null
  /**
   * The same change on GMV/day. Deliberately a SEPARATE number, not a substitute: GMV growth folds
   * the shelf price into the rate, so a price rise on flat volume reads as growth here and as zero
   * in `changePct`. The page shows whichever one its Units/GMV toggle is on.
   */
  gmvChangePct: number | null
}

export type GrowthStatus = 'change' | 'new' | 'resumed' | 'dormant' | 'no_prior'

export interface DayPoint {
  date: string; units: number; gmv: number
  /** Per-city split for this day, so the daily chart can stack without a second round trip. */
  byCity: Record<string, { units: number; gmv: number }>
}
export interface CitySplit { city: string; units: number; gmv: number }

/** Units and GMV in the window's first and last 28 days — the two stretches "change since" compares. */
export interface EdgeTotals { firstUnits: number; lastUnits: number; firstGmv: number; lastGmv: number }
export const EDGE_DAYS = 28
/** Plain totals for the last 7 and last 30 days ending on the window's last day. */
export interface RecentTotals {
  units7: number; gmv7: number; units30: number; gmv30: number
  /** City split of the last 30 days — the tables' city columns are recent, not lifetime. */
  cities30: CitySplit[]
}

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
  /** Latest-vs-previous change on units/day, per product. null when there is no comparable prior. */
  wowPct: number | null
  momPct: number | null
  /**
   * Why a pct is null — the three cases are opposite in meaning and a bare "—" conflated them.
   *   'change'  — a real percentage; wowPct/momPct is set
   *   'new'     — this product's FIRST EVER sale (in this window) is in the latest period
   *   'resumed' — sold earlier, nothing in the prior period, selling again now
   *   'dormant'  — nothing in either the latest or the prior period; it has stopped
   *   'no_prior' — the CHANNEL has less than two of these periods on record, so nobody has a
   *                figure. Distinct from dormant, which is a fact about the product: with one
   *                month of data every product reported "dormant" month-on-month, which read as
   *                "it stopped selling" when it meant "we have not been here two months".
   */
  wowStatus: GrowthStatus
  momStatus: GrowthStatus
  /**
   * "Change since <start>": the window's LAST 28 days against its FIRST 28, as plain totals — two
   * equal stretches, so no per-day rate is needed, and four weeks a side so one odd week cannot set
   * it. Replaced a fitted trend line (2026-10-27): a number the reader can check by hand beats a
   * smoother one they cannot. null when the window is under 56 days (the stretches would overlap) or
   * nothing sold in the first 28 days (nothing to grow from — a launch since then).
   */
  sinceStartPct: number | null
  /** The totals behind sinceStartPct / gmvSinceStartPct, for the hover. null when not computable. */
  edgeTotals: EdgeTotals | null
  /** Sales in the last 7 and last 30 days of the window (see ChannelSalesAnalytics.recentWindows). */
  recent: RecentTotals
  /**
   * Units/DAY for each calendar week of the selected window, oldest first — the shape behind the
   * numbers, for a sparkline. Weekly rather than daily because a daily line for a product selling
   * 3/day is mostly weekday noise; a week is the smallest bucket where the shape means something.
   * Per day, not totals, so the clipped weeks at either edge of the window sit at their true height
   * instead of dipping. Aligned to `weekLabels` — the same buckets for every product.
   */
  weeklyPerDay: number[]
  /**
   * The same four growth figures computed on GMV/DAY, for the page's GMV view. Kept alongside the
   * units ones rather than replacing them because they answer different questions: GMV growth
   * includes the shelf price, so a price rise on flat volume shows up here and not in `wowPct`.
   * There is no gmv*Status — status is about whether anything sold, which units already answer.
   */
  gmvWowPct: number | null
  gmvMomPct: number | null
  gmvSinceStartPct: number | null
  weeklyGmvPerDay: number[]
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

/**
 * A category rollup carrying the SAME measures as a product row, computed the same way — so the
 * category table and the product table can be read against each other without a mental conversion.
 * Categories come from keyword rules on the listing name (see channelSalesCategories).
 */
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
  /** See ProductStat.sinceStartPct. */
  sinceStartPct: number | null
  edgeTotals: EdgeTotals | null
  recent: RecentTotals
  weeklyPerDay: number[]
  /** The GMV twins of unitsPerDay and the three growth figures — see ProductStat.gmvWowPct. */
  gmvPerDay: number
  gmvWowPct: number | null
  gmvMomPct: number | null
  gmvSinceStartPct: number | null
  weeklyGmvPerDay: number[]
  /** This category's own week and month totals across the window, for the category trend charts.
   *  Same calendar buckets as the page's main chart, so a category bar lines up with the channel's. */
  periods: { weekly: PeriodPoint[]; monthly: PeriodPoint[] }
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
  categories: CategoryStat[]
  movers: { risers: Mover[]; fallers: Mover[]; split: { priorFrom: string; priorTo: string; recentFrom: string; recentTo: string } | null }
  /** Week-over-week and month-over-month series for the whole channel, inside the window. */
  periods: { weekly: PeriodPoint[]; monthly: PeriodPoint[] }
  /** Labels for the weekly buckets every product's `weeklyPerDay` is aligned to, oldest first. */
  weekLabels: string[]
  /** The two 28-day stretches every sinceStartPct compares; null when the window is under 56 days. */
  edgeWindows: { first: { from: string; to: string }; last: { from: string; to: string } } | null
  /** The last 7 / 30 days ending on the newest day held — clipped to the window's start. */
  recentWindows: { d7: { from: string; to: string }; d30: { from: string; to: string } } | null
  /** The whole scope's last-7 / last-30-day totals — the denominator for every recent share. */
  recentTotals: RecentTotals
  /**
   * The same series over ALL history (city filter still applies, date range does not). WoW/MoM are
   * absolute facts about the channel — "the last week vs the week before" — so they must not move
   * when the reader changes the date filter. That was the old behaviour and it made MoM read as a
   * different number for every range.
   */
  periodsAllTime: { weekly: PeriodPoint[]; monthly: PeriodPoint[] }
  /** The week every product/category WoW reports, against the week before it. null = no pair yet. */
  wowWeek: { from: string; to: string } | null
}

const iso = (d: Date) => new Date(d).toISOString().slice(0, 10)
const round = (n: number, p = 2) => Math.round(n * 10 ** p) / 10 ** p
const DAY = 86400000

// --- period bucketing -------------------------------------------------------------------------
// Weeks are Monday-start. Everything is UTC because a sale day is a calendar day from the channel,
// not an instant, and a local-timezone boundary would shuffle rows between weeks.
const weekStart = (d: Date): Date => {
  const x = new Date(d)
  const dow = (x.getUTCDay() + 6) % 7            // Mon = 0
  return new Date(Date.UTC(x.getUTCFullYear(), x.getUTCMonth(), x.getUTCDate() - dow))
}
const weekEnd = (start: Date) => new Date(start.getTime() + 6 * DAY)
const monthStart = (d: Date) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1))
const monthEnd = (start: Date) => new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 0))

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const dayMon = (d: Date) => `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`

// ISO-ish week key. Only used for identity/sorting, never parsed back.
const weekKey = (start: Date) => {
  const jan1 = new Date(Date.UTC(start.getUTCFullYear(), 0, 1))
  const wk = Math.floor((start.getTime() - weekStart(jan1).getTime()) / (7 * DAY)) + 1
  return `${start.getUTCFullYear()}-W${String(wk).padStart(2, '0')}`
}

/**
 * Bucket rows into calendar weeks or months across [from, to].
 *
 * `days` is the count of the period's own days lying inside the window, so a period clipped by the
 * window edge (August's first week starts on a Saturday; the current month is always mid-flight)
 * reports the denominator it actually had. Growth is computed on units/day for exactly that reason —
 * comparing a 2-day week's total against a 7-day week's total invents a 70% crash.
 */
export function bucketPeriods(
  rows: SaleRowLite[], from: Date, to: Date, grain: 'week' | 'month',
): PeriodPoint[] {
  const startOf = grain === 'week' ? weekStart : monthStart
  const endOf = grain === 'week' ? weekEnd : monthEnd

  const agg = new Map<number, { units: number; gmv: number }>()
  for (const r of rows) {
    const k = startOf(new Date(r.saleDate)).getTime()
    const a = agg.get(k) ?? { units: 0, gmv: 0 }
    a.units += r.units; a.gmv += r.gmv
    agg.set(k, a)
  }

  const out: PeriodPoint[] = []
  // Walk every period the window touches, including ones with no sales — a silent week is a real
  // zero and must appear, or the trend line closes a gap that existed.
  for (let cur = startOf(from); cur.getTime() <= to.getTime(); cur = startOf(new Date(endOf(cur).getTime() + DAY))) {
    const pEnd = endOf(cur)
    const clipFrom = cur.getTime() < from.getTime() ? from : cur
    const clipTo = pEnd.getTime() > to.getTime() ? to : pEnd
    const days = Math.round((clipTo.getTime() - clipFrom.getTime()) / DAY) + 1
    const a = agg.get(cur.getTime()) ?? { units: 0, gmv: 0 }
    out.push({
      key: grain === 'week' ? weekKey(cur) : `${cur.getUTCFullYear()}-${String(cur.getUTCMonth() + 1).padStart(2, '0')}`,
      label: grain === 'week'
        ? `${dayMon(clipFrom)} – ${dayMon(clipTo)}`
        : `${MONTHS[cur.getUTCMonth()]} ${cur.getUTCFullYear()}`,
      from: iso(clipFrom),
      to: iso(clipTo),
      units: a.units,
      gmv: round(a.gmv),
      days,
      perDay: days ? round(a.units / days) : 0,
      gmvPerDay: days ? round(a.gmv / days) : 0,
      // Complete = the window covers the period end to end. A partial period is still shown; it is
      // just never compared on totals.
      complete: cur.getTime() >= from.getTime() && pEnd.getTime() <= to.getTime(),
      changePct: null,
      gmvChangePct: null,
    })
  }

  // Growth per DAY against the immediately preceding period — never on totals, or a clipped edge
  // period reads as a crash. A prior of 0 yields null rather than infinity: "new" is not "up ∞%".
  for (let i = 1; i < out.length; i++) {
    const prev = out[i - 1].perDay
    out[i].changePct = prev > 0 ? round((out[i].perDay - prev) / prev * 100, 1) : null
    const prevGmv = out[i - 1].gmvPerDay
    out[i].gmvChangePct = prevGmv > 0 ? round((out[i].gmvPerDay - prevGmv) / prevGmv * 100, 1) : null
  }
  return out
}

// A week needs at least half its days before it is worth comparing. Blinkit loads daily, so on a
// Tuesday its latest week is two days old and a product selling six a week reads as -100%.
const MIN_WEEK_DAYS = 4

/** Index of the newest period fair to compare with the one before it; -1 when there is no such pair.
 *  Weeks under MIN_WEEK_DAYS at the end are passed over; months always use the latest. */
export function latestComparable(pts: PeriodPoint[], grain: 'week' | 'month'): number {
  let i = pts.length - 1
  if (grain === 'week' && i >= 0 && pts[i].days < MIN_WEEK_DAYS) i--
  return i >= 1 ? i : -1
}

export interface SaleRowLite {
  saleDate: Date; channelSku: string; productName: string; city: string; units: number; gmv: number
}

// PURE — unit-tested directly, no DB.
export function computeChannelSalesAnalytics(
  rows: SaleRowLite[], allRows: SaleRowLite[] = rows,
): ChannelSalesAnalytics {
  const empty: ChannelSalesAnalytics = {
    window: null,
    summary: { units: 0, gmv: 0, avgPrice: 0, unitsPerDay: 0, products: 0, channelSkus: 0, top5UnitsShare: 0 },
    daily: [], cities: [], products: [], categories: [],
    movers: { risers: [], fallers: [], split: null },
    periods: { weekly: [], monthly: [] },
    periodsAllTime: { weekly: [], monthly: [] },
    wowWeek: null,
    weekLabels: [],
    edgeWindows: null,
    recentWindows: null,
    recentTotals: { units7: 0, gmv7: 0, units30: 0, gmv30: 0, cities30: [] },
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

  // Per-product growth. Bucketing each product separately (rather than sharing the channel buckets)
  // keeps each product's own partial-period denominators honest.
  //
  // Built from ALL history, not the windowed rows: "month on month" means the latest month against
  // the one before it, full stop. Bucketing inside the filter made the same product report a
  // different MoM for every range the reader picked, which is not what the column claims to say.
  const byProduct = new Map<string, SaleRowLite[]>()
  for (const r of allRows) {
    const list = byProduct.get(r.productName)
    if (list) list.push(r); else byProduct.set(r.productName, [r])
  }
  const allTs = allRows.map(r => new Date(r.saleDate).getTime())
  const allFrom = new Date(Math.min(...allTs))
  const allTo = new Date(Math.max(...allTs))
  // A null percentage has three quite different causes, and reporting all three as "—" told the
  // reader that a brand-new launch and a product dead for three months were the same thing.
  // `measure` picks which rate the percentage is computed on. The STATUS (new/back/dormant) is a
  // fact about whether anything sold at all, so it reads units either way — a product with sales
  // and no recorded value is still trading, not dormant.
  const growthOf = (
    own: SaleRowLite[], grain: 'week' | 'month', measure: 'units' | 'gmv' = 'units',
  ): { pct: number | null; status: GrowthStatus } => {
    const pts = bucketPeriods(own, allFrom, allTo, grain)
    // Buckets span ALL history regardless of this product's rows, so fewer than two means the
    // channel itself has not been recorded for two periods — not that this product went quiet.
    const at = latestComparable(pts, grain)
    if (at < 0) return { pct: null, status: 'no_prior' }
    const last = pts[at], prior = pts[at - 1]
    if (prior.units > 0) return { pct: measure === 'gmv' ? last.gmvChangePct : last.changePct, status: 'change' }
    // Includes a too-short week passed over above: a product selling only since Monday is not dormant.
    if (pts.slice(at).every(p => p.units <= 0)) return { pct: null, status: 'dormant' }
    // Selling now with no prior period: genuinely new only if its first ever sale is inside the
    // latest period. Otherwise it sold before, went quiet, and has come back — a different story.
    const firstTs = Math.min(...own.map(r => new Date(r.saleDate).getTime()))
    return { pct: null, status: firstTs >= new Date(`${last.from}T00:00:00.000Z`).getTime() ? 'new' : 'resumed' }
  }

  const byWindowProduct = new Map<string, SaleRowLite[]>()
  for (const r of rows) {
    const list = byWindowProduct.get(r.productName)
    if (list) list.push(r); else byWindowProduct.set(r.productName, [r])
  }

  // The window's own weekly buckets, computed once. Every product is bucketed across the SAME weeks
  // (via `from`/`to`, not its own first and last sale), so the sparklines are comparable and a
  // product that stopped selling shows the drop to zero rather than a shorter line.
  const windowWeeks = bucketPeriods(rows, from, to, 'week')
  // A week clipped by the window edge is a thin rate estimate, and a thin estimate at an edge is
  // exactly where a fitted line is most easily wrecked: a range starting on the 1st catches the
  // month-start spike (index 173 against an average day) as a 2-day bucket running at double rate,
  // and the fit then reads a 74% collapse that did not happen. Keep only buckets covering at least
  // half their span — the same rule the page's headline growth already uses — for BOTH the fit and
  // the drawn line, so the number and the shape are always the same points.
  const keptWeeks = windowWeeks.map((w, i) => (w.days >= MIN_WEEK_DAYS ? i : -1)).filter(i => i >= 0)
  const weekLabels = keptWeeks.map(i => windowWeeks[i].label)
  const seriesOf = (own: SaleRowLite[], measure: 'units' | 'gmv' = 'units'): number[] => {
    const pts = bucketPeriods(own, from, to, 'week')
    return keptWeeks.map(i => (measure === 'gmv' ? pts[i].gmvPerDay : pts[i].perDay))
  }
  const seriesFor = (name: string, measure: 'units' | 'gmv' = 'units'): number[] =>
    seriesOf(byWindowProduct.get(name) ?? [], measure)
  // "Change since start": last 28 days vs first 28, plain totals. Shared by products and categories
  // so the column always means the same computation.
  const DAY_MS = 86400000
  const edgeWindows = days >= 2 * EDGE_DAYS ? {
    first: { from: iso(from), to: iso(new Date(from.getTime() + (EDGE_DAYS - 1) * DAY_MS)) },
    last: { from: iso(new Date(to.getTime() - (EDGE_DAYS - 1) * DAY_MS)), to: iso(to) },
  } : null
  const firstEnd = from.getTime() + EDGE_DAYS * DAY_MS
  const lastStart = to.getTime() - (EDGE_DAYS - 1) * DAY_MS
  const edgeOf = (own: SaleRowLite[]): EdgeTotals | null => {
    if (!edgeWindows) return null
    const t: EdgeTotals = { firstUnits: 0, lastUnits: 0, firstGmv: 0, lastGmv: 0 }
    for (const r of own) {
      const ms = new Date(r.saleDate).getTime()
      if (ms < firstEnd) { t.firstUnits += r.units; t.firstGmv += r.gmv }
      if (ms >= lastStart) { t.lastUnits += r.units; t.lastGmv += r.gmv }
    }
    return { firstUnits: t.firstUnits, lastUnits: t.lastUnits, firstGmv: round(t.firstGmv), lastGmv: round(t.lastGmv) }
  }
  const changeOf = (first: number, last: number) => (first > 0 ? round((last - first) / first * 100, 1) : null)

  // "Recent 7 / 30 days": plain totals ending on the newest day held, counted back from there — not
  // from today, because reports arrive a week at a time.
  const startOf = (n: number) => Math.max(from.getTime(), to.getTime() - (n - 1) * DAY_MS)
  const start7 = startOf(7), start30 = startOf(30)
  const recentWindows = {
    d7: { from: iso(new Date(start7)), to: iso(to) },
    d30: { from: iso(new Date(start30)), to: iso(to) },
  }
  const recentOf = (own: SaleRowLite[]): RecentTotals => {
    const t = { units7: 0, gmv7: 0, units30: 0, gmv30: 0 }
    const cities = new Map<string, CitySplit>()
    for (const r of own) {
      const ms = new Date(r.saleDate).getTime()
      if (ms >= start30) {
        t.units30 += r.units; t.gmv30 += r.gmv
        const c = cities.get(r.city) ?? { city: r.city, units: 0, gmv: 0 }
        c.units += r.units; c.gmv += r.gmv
        cities.set(r.city, c)
      }
      if (ms >= start7) { t.units7 += r.units; t.gmv7 += r.gmv }
    }
    return {
      ...t, gmv7: round(t.gmv7), gmv30: round(t.gmv30),
      cities30: [...cities.values()].map(c => ({ ...c, gmv: round(c.gmv) })).sort((x, y) => y.units - x.units),
    }
  }

  const products: ProductStat[] = [...prod.entries()].map(([productName, a]) => {
    // Bucketing is the expensive part; do it once per grain rather than once per field.
    const own = byProduct.get(productName) ?? []
    const wow = growthOf(own, 'week')
    const mom = growthOf(own, 'month')
    const series = seriesFor(productName)
    const edge = edgeOf(byWindowProduct.get(productName) ?? [])
    const gmvWow = growthOf(own, 'week', 'gmv')
    const gmvMom = growthOf(own, 'month', 'gmv')
    const gmvSeries = seriesFor(productName, 'gmv')
    return {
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
    wowPct: wow.pct,
    wowStatus: wow.status,
    momPct: mom.pct,
    momStatus: mom.status,
    sinceStartPct: edge ? changeOf(edge.firstUnits, edge.lastUnits) : null,
    edgeTotals: edge,
    recent: recentOf(byWindowProduct.get(productName) ?? []),
    weeklyPerDay: series,
    // The same four figures on GMV/day, so the page's Units/GMV toggle can switch the whole row.
    // Status stays shared (it is about selling at all, not about how much).
    gmvWowPct: gmvWow.pct,
    gmvMomPct: gmvMom.pct,
    gmvSinceStartPct: edge ? changeOf(edge.firstGmv, edge.lastGmv) : null,
    weeklyGmvPerDay: gmvSeries,
    }
  }).sort((x, y) => y.units - x.units)

  // Category rollups. Growth is computed from the category's OWN rows (all history for wow/mom, the
  // window for the trend and the sparkline) rather than by averaging its products' percentages — an
  // average of percentages is not a percentage of the total, and the two disagree most exactly where
  // a category is one big product and a tail of small ones.
  const catRows = new Map<string, SaleRowLite[]>()          // all history, for wow/mom
  for (const r of allRows) {
    const k = categoryOf(r.productName)
    const list = catRows.get(k)
    if (list) list.push(r); else catRows.set(k, [r])
  }
  const catWindow = new Map<string, { units: number; gmv: number; products: Set<string>; rows: SaleRowLite[] }>()
  for (const r of rows) {
    const k = categoryOf(r.productName)
    let a = catWindow.get(k)
    if (!a) { a = { units: 0, gmv: 0, products: new Set(), rows: [] }; catWindow.set(k, a) }
    a.units += r.units; a.gmv += r.gmv; a.products.add(r.productName); a.rows.push(r)
  }
  const categories: CategoryStat[] = [...catWindow.entries()].map(([category, a]) => {
    const series = seriesOf(a.rows)
    const edge = edgeOf(a.rows)
    const own = catRows.get(category) ?? []
    const wow = growthOf(own, 'week')
    const mom = growthOf(own, 'month')
    const gmvSeries = seriesOf(a.rows, 'gmv')
    const gmvWow = growthOf(own, 'week', 'gmv')
    const gmvMom = growthOf(own, 'month', 'gmv')
    return {
      category,
      products: a.products.size,
      units: a.units,
      gmv: round(a.gmv),
      unitsShare: totalUnits ? round(a.units / totalUnits, 4) : 0,
      gmvShare: totalGmv ? round(a.gmv / totalGmv, 4) : 0,
      avgPrice: a.units ? round(a.gmv / a.units) : 0,
      unitsPerDay: round(a.units / days, 1),
      wowPct: wow.pct, wowStatus: wow.status,
      momPct: mom.pct, momStatus: mom.status,
      sinceStartPct: edge ? changeOf(edge.firstUnits, edge.lastUnits) : null,
      edgeTotals: edge,
      recent: recentOf(a.rows),
      weeklyPerDay: series,
      gmvPerDay: round(a.gmv / days, 1),
      gmvWowPct: gmvWow.pct,
      gmvMomPct: gmvMom.pct,
      gmvSinceStartPct: edge ? changeOf(edge.firstGmv, edge.lastGmv) : null,
      weeklyGmvPerDay: gmvSeries,
      periods: { weekly: bucketPeriods(a.rows, from, to, 'week'), monthly: bucketPeriods(a.rows, from, to, 'month') },
    }
  }).sort((x, y) => {
    const ix = CATEGORY_ORDER.indexOf(x.category), iy = CATEGORY_ORDER.indexOf(y.category)
    // Unlisted categories (a rule added without touching the order) fall to the bottom, by units.
    if (ix !== iy) return (ix < 0 ? 99 : ix) - (iy < 0 ? 99 : iy)
    return y.units - x.units
  })

  const top5UnitsShare = totalUnits
    ? round(products.slice(0, 5).reduce((s, p) => s + p.units, 0) / totalUnits, 4) : 0

  const allWeeks = bucketPeriods(allRows, allFrom, allTo, 'week')
  const wowAt = latestComparable(allWeeks, 'week')
  const wowWeek = wowAt < 0 ? null : { from: allWeeks[wowAt].from, to: allWeeks[wowAt].to }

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
    daily, cities, products, categories,
    movers: computeMovers(rows, from, to),
    periods: {
      weekly: windowWeeks,
      monthly: bucketPeriods(rows, from, to, 'month'),
    },
    wowWeek,
    periodsAllTime: {
      weekly: allWeeks,
      monthly: bucketPeriods(allRows, allFrom, allTo, 'month'),
    },
    weekLabels,
    edgeWindows,
    recentWindows,
    recentTotals: recentOf(rows),
  }
}

// Split the window into two equal halves and compare each product's units/day across them. Needs at
// least 4 days to say anything honest; below that a "trend" is noise.
export function splitHalves(rows: SaleRowLite[], from: Date, to: Date): {
  movers: Mover[]
  split: ChannelSalesAnalytics['movers']['split']
} {
  const days = Math.round((to.getTime() - from.getTime()) / DAY) + 1
  if (days < 4) return { movers: [], split: null }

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
  return {
    movers,
    split: {
      priorFrom: iso(from), priorTo: iso(new Date(cut - DAY)),
      recentFrom: iso(new Date(cut)), recentTo: iso(to),
    },
  }
}

export function computeMovers(rows: SaleRowLite[], from: Date, to: Date): ChannelSalesAnalytics['movers'] {
  const { movers, split } = splitHalves(rows, from, to)
  if (!split) return { risers: [], fallers: [], split: null }

  // Rank by absolute units/day moved, so a 300% jump on 1 unit/day never outranks a real decline.
  const ranked = movers.filter(m => m.changePct !== null)
  const byDelta = (m: Mover) => m.recentPerDay - m.priorPerDay
  return {
    risers: [...ranked].filter(m => byDelta(m) > 0).sort((a, b) => byDelta(b) - byDelta(a)).slice(0, 8),
    fallers: [...ranked].filter(m => byDelta(m) < 0).sort((a, b) => byDelta(a) - byDelta(b)).slice(0, 8),
    split,
  }
}

export async function getChannelSalesAnalytics(
  orgId: string, channel: string, opts: { from?: Date; to?: Date; city?: string } = {},
): Promise<ChannelSalesAnalytics> {
  // One query for all history (city-scoped), then the window is a filter in memory. WoW/MoM are
  // computed against the whole history, so a second round trip would buy nothing — this channel is
  // a few thousand rows, and coverage already reads them all.
  const q: any = { orgId, channel }
  if (opts.city) q.city = opts.city
  const allRows = await ChannelSale.find(q).select('saleDate channelSku productName city units gmv').lean() as any[]
  const fromTs = opts.from?.getTime() ?? -Infinity
  const toTs = opts.to?.getTime() ?? Infinity
  const rows = (opts.from || opts.to)
    ? allRows.filter(r => {
      const t = new Date(r.saleDate).getTime()
      return t >= fromTs && t <= toTs
    })
    : allRows
  return computeChannelSalesAnalytics(rows, allRows)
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
