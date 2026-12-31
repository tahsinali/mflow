import crypto from 'crypto'
import Anthropic from '@anthropic-ai/sdk'
import { channelInfo } from './channelSalesChannels'
import ChannelSalesInsight from '../models/ChannelSalesInsight'
import { latestComparable } from './channelSalesAnalytics'
import type { ChannelSalesAnalytics, PeriodPoint, SaleRowLite } from './channelSalesAnalytics'

// The AI narrative for the Channel Sales page.
//
// The division of labour is the same one the Demand dashboard uses, and it is the important part:
// EVERY NUMBER IS COMPUTED HERE, deterministically, from the rows. The model is given those facts and
// asked only to phrase them. It never sees raw data it could total up wrong, and the prompt forbids
// arithmetic. A model that quietly miscounts units would be worse than no summary at all, because it
// would look exactly as confident as a correct one.

const DAY = 86400000
const iso = (d: Date) => new Date(d).toISOString().slice(0, 10)
const round = (n: number, p = 1) => Math.round(n * 10 ** p) / 10 ** p
const mean = (a: number[]) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : 0)

export interface CycleFacts {
  /** Sat/Sun mean units/day as an index where the all-day mean = 100. null when < 14 days of data. */
  weekendIndex: number | null
  weekdayIndex: number | null
  /** Day-of-month blocks, indexed to each COMPLETE month's own average (100). null when < 1 month. */
  monthStart: number | null      // days 1-3
  monthMid: number | null        // days 8-21
  monthEnd: number | null        // days 22+
  completeMonths: string[]
}

// Field names carry their MEASURE. An earlier `sharePct` was a unit share, and the model reported it
// as "% of GMV" — on the one distinction this page exists to keep straight. Name it or lose it.
export interface CategoryFact {
  category: string
  products: number
  units: number
  unitsSharePct: number
  gmv: number
  gmvSharePct: number
  avgPriceRs: number
  unitsPerDay: number
  /** Latest week/month against the one before, across ALL history — like the product columns. */
  wowPctAllTime: number | null
  momPctAllTime: number | null
  /** The window's last 28 days against its first 28, on units (see ProductStat.sinceStartPct). */
  changeSinceStartPct: number | null
}

export interface PackSizeFact { size: string; units: number; unitsSharePct: number }

// Pack size straight off the label ("… 5kg", "100 g"). Unparseable names are simply left out rather
// than guessed at — a wrong pack size would misgroup the biggest seller.
export function packSizeOf(productName: string): string | null {
  const m = /(\d+(?:\.\d+)?)\s*(kg|g)\b/i.exec(productName)
  if (!m) return null
  const n = Number(m[1])
  const grams = m[2].toLowerCase() === 'kg' ? n * 1000 : n
  if (!Number.isFinite(grams) || grams <= 0) return null
  return grams >= 1000 ? `${grams / 1000}kg` : `${grams}g`
}

export interface InsightFacts {
  window: { from: string; to: string; days: number }
  city: string
  totals: { units: number; gmv: number; unitsPerDay: number; avgPrice: number }
  products: number
  /** wow/mom are ALL-TIME (latest week/month vs the one before, whatever the filter);
   *  changeSinceStartPct is the window's last 28 days against its first 28, on units
   *  points. Two different
   *  questions, so both are named for what they measure. */
  top: {
    name: string; units: number; unitsSharePct: number
    wowPctAllTime: number | null; momPctAllTime: number | null; changeSinceStartPct: number | null
  }[]
  top5UnitsSharePct: number
  growth: { wowPct: number | null; wowLabel: string | null; momPct: number | null; momLabel: string | null }
  risers: { name: string; changePct: number | null; recentPerDay: number }[]
  risersTotal: number
  fallers: { name: string; changePct: number | null; recentPerDay: number }[]
  fallersTotal: number
  /** Sold earlier in the window but nothing in the trailing 14 days. Named for its RULE, because
   *  the table's "dormant" chip uses a different one (empty latest AND prior period) — two numbers
   *  both called dormant that disagree is worse than either name being long.
   *  The list is truncated; the total is the full count. */
  noSaleIn14Days: { name: string; units: number; lastSale: string }[]
  noSaleIn14DaysTotal: number
  /** Counts from the table's own week-over-week status, so the note and the chips agree. */
  statusCounts: { newThisWeek: number; resumedThisWeek: number; dormantThisWeek: number }
  relisted: { name: string; listings: number }[]
  relistedTotal: number
  cities: { city: string; units: number; unitsSharePct: number }[]
  /** Computed group totals, so a category share is never something the model had to add up. */
  categories: CategoryFact[]
  packSizes: PackSizeFact[]
  cycles: CycleFacts
  /**
   * The periods behind every growth figure, worded in code so the note can quote them. A note once
   * set "+12.2% month on month" beside "fallen 37.3% recently" with nothing saying the first was
   * October-so-far vs September and the second the window's halves — both true, read as a
   * contradiction (2026-10-27). null where the figure itself cannot exist.
   */
  comparing: {
    /** product + category wowPctAllTime */
    wowAllTime: string | null
    /** product + category momPctAllTime */
    momAllTime: string | null
    /** growth.wowPct / growth.momPct (channel-wide) */
    channelWeek: string | null
    channelMonth: string | null
    /** product + category changeSinceStartPct */
    sinceStart: string | null
    /** risers / fallers changePct */
    risersFallers: string | null
  }
}

// Spelled out rather than toLocaleDateString: ICU versions disagree ("Sep" vs "Sept").
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const shortDay = (iso: string) => {
  const d = new Date(`${iso.slice(0, 10)}T00:00:00.000Z`)
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`
}
// A period as a reader should see it: a partial month says which days it holds. "so far" only for
// the month still running — a month clipped at the START of a window is not "so far" anything.
function describePeriod(p: PeriodPoint, kind: 'week' | 'month', last: boolean): string {
  const days = `${shortDay(p.from)} – ${shortDay(p.to)}`
  if (kind === 'week') return days
  if (p.complete) return p.label
  return last ? `${p.label} so far (${days})` : `${p.label} (${days} only)`
}
function latestVsPrior(pts: PeriodPoint[], kind: 'week' | 'month', at?: PeriodPoint | null): string | null {
  const i = at ? pts.indexOf(at) : latestComparable(pts, kind)
  if (i < 1) return null
  return `${describePeriod(pts[i], kind, i === pts.length - 1)} vs ${describePeriod(pts[i - 1], kind, false)}, per day`
}

// Weekend/weekday and day-of-month indices. Both are computed against a like-for-like base:
// day-of-week over the whole window (each weekday recurs equally), day-of-month only over COMPLETE
// calendar months (a part-month would bias whichever block it covers).
export function computeCycles(rows: SaleRowLite[]): CycleFacts {
  const perDay = new Map<string, number>()
  for (const r of rows) {
    const k = iso(r.saleDate)
    perDay.set(k, (perDay.get(k) ?? 0) + r.units)
  }
  const days = [...perDay.entries()].sort()
  const out: CycleFacts = { weekendIndex: null, weekdayIndex: null, monthStart: null, monthMid: null, monthEnd: null, completeMonths: [] }
  if (days.length < 14) return out

  const all = mean(days.map(([, u]) => u))
  const isWeekend = (d: string) => [0, 6].includes(new Date(`${d}T00:00:00Z`).getUTCDay())
  const wk = days.filter(([d]) => isWeekend(d)).map(([, u]) => u)
  const wd = days.filter(([d]) => !isWeekend(d)).map(([, u]) => u)
  if (wk.length && wd.length && all > 0) {
    out.weekendIndex = Math.round(mean(wk) / all * 100)
    out.weekdayIndex = Math.round(mean(wd) / all * 100)
  }

  // Day-of-month, complete months only.
  const byMonth = new Map<string, [string, number][]>()
  for (const [d, u] of days) {
    const m = d.slice(0, 7)
    if (!byMonth.has(m)) byMonth.set(m, [])
    byMonth.get(m)!.push([d, u])
  }
  const blocks: Record<'s' | 'm' | 'e', number[]> = { s: [], m: [], e: [] }
  for (const [mth, ds] of [...byMonth.entries()].sort()) {
    const lastDay = new Date(Date.UTC(Number(mth.slice(0, 4)), Number(mth.slice(5, 7)), 0)).getUTCDate()
    // Allow one missing day — a channel occasionally omits a zero-sales date.
    if (ds.length < lastDay - 1) continue
    out.completeMonths.push(mth)
    const avg = mean(ds.map(([, u]) => u))
    if (avg <= 0) continue
    for (const [d, u] of ds) {
      const dom = Number(d.slice(8, 10))
      const idx = u / avg * 100
      if (dom <= 3) blocks.s.push(idx)
      else if (dom >= 8 && dom <= 21) blocks.m.push(idx)
      else if (dom >= 22) blocks.e.push(idx)
    }
  }
  if (out.completeMonths.length) {
    out.monthStart = blocks.s.length ? Math.round(mean(blocks.s)) : null
    out.monthMid = blocks.m.length ? Math.round(mean(blocks.m)) : null
    out.monthEnd = blocks.e.length ? Math.round(mean(blocks.e)) : null
  }
  return out
}

export function buildInsightFacts(a: ChannelSalesAnalytics, rows: SaleRowLite[], city: string): InsightFacts | null {
  if (!a.window) return null
  const lastDay = new Date(`${a.window.to}T00:00:00.000Z`).getTime()
  const dormantCutoff = lastDay - 14 * DAY

  const pick = (pts: typeof a.periods.weekly, span: number) => {
    for (let i = pts.length - 1; i >= 0; i--) if (pts[i].days >= span / 2) return pts[i]
    for (let i = pts.length - 1; i >= 0; i--) if (pts[i].complete) return pts[i]
    return null
  }
  const w = pick(a.periods.weekly, 7)
  const mo = pick(a.periods.monthly, 30)
  const dormantAll = a.products
    .filter(p => new Date(`${p.lastSale}T00:00:00.000Z`).getTime() < dormantCutoff)
    .sort((x, y) => y.units - x.units)
  const relistedAll = a.products.filter(p => p.channelSkus.length > 1)

  return {
    window: a.window,
    city: city || 'all cities',
    totals: {
      units: a.summary.units, gmv: a.summary.gmv,
      unitsPerDay: a.summary.unitsPerDay, avgPrice: a.summary.avgPrice,
    },
    products: a.summary.products,
    top: a.products.slice(0, 6).map(p => ({
      name: p.productName, units: p.units,
      unitsSharePct: round(p.unitsShare * 100),
      wowPctAllTime: p.wowPct, momPctAllTime: p.momPct, changeSinceStartPct: p.sinceStartPct,
    })),
    top5UnitsSharePct: round(a.summary.top5UnitsShare * 100),
    growth: {
      wowPct: w?.changePct ?? null, wowLabel: w?.label ?? null,
      momPct: mo?.changePct ?? null, momLabel: mo?.label ?? null,
    },
    risers: a.movers.risers.slice(0, 3).map(x => ({ name: x.productName, changePct: x.changePct, recentPerDay: x.recentPerDay })),
    risersTotal: a.movers.risers.length,
    fallers: a.movers.fallers.slice(0, 3).map(x => ({ name: x.productName, changePct: x.changePct, recentPerDay: x.recentPerDay })),
    fallersTotal: a.movers.fallers.length,
    noSaleIn14Days: dormantAll.slice(0, 5).map(p => ({ name: p.productName, units: p.units, lastSale: p.lastSale })),
    noSaleIn14DaysTotal: dormantAll.length,
    statusCounts: {
      newThisWeek: a.products.filter(p => p.wowStatus === 'new').length,
      resumedThisWeek: a.products.filter(p => p.wowStatus === 'resumed').length,
      dormantThisWeek: a.products.filter(p => p.wowStatus === 'dormant').length,
    },
    relisted: relistedAll.slice(0, 5).map(p => ({ name: p.productName, listings: p.channelSkus.length })),
    relistedTotal: relistedAll.length,
    cities: a.cities.map(c => ({
      city: c.city, units: c.units,
      unitsSharePct: a.summary.units ? round(c.units / a.summary.units * 100) : 0,
    })),
    // Straight from the analytics rollup, so the note and the on-screen category table are the same
    // numbers rather than two implementations that agree until one is edited.
    categories: a.categories.map(c => ({
      category: c.category, products: c.products, units: c.units, gmv: round(c.gmv, 0),
      unitsSharePct: round(c.unitsShare * 100),
      gmvSharePct: round(c.gmvShare * 100),
      avgPriceRs: c.avgPrice,
      unitsPerDay: c.unitsPerDay,
      wowPctAllTime: c.wowPct,
      momPctAllTime: c.momPct,
      changeSinceStartPct: c.sinceStartPct,
    })),
    packSizes: rollup(a, p => packSizeOf(p.productName))
      .map(([size, v]) => ({ size, units: v.units, unitsSharePct: round(v.units / (a.summary.units || 1) * 100) })),
    cycles: computeCycles(rows),
    comparing: {
      wowAllTime: latestVsPrior(a.periodsAllTime.weekly, 'week'),
      momAllTime: latestVsPrior(a.periodsAllTime.monthly, 'month'),
      channelWeek: w ? latestVsPrior(a.periods.weekly, 'week', w) : null,
      channelMonth: mo ? latestVsPrior(a.periods.monthly, 'month', mo) : null,
      sinceStart: a.edgeWindows
        ? `last 4 weeks (${shortDay(a.edgeWindows.last.from)} – ${shortDay(a.edgeWindows.last.to)}) vs first 4 weeks (${shortDay(a.edgeWindows.first.from)} – ${shortDay(a.edgeWindows.first.to)}), units`
        : null,
      risersFallers: a.movers.split
        ? `${shortDay(a.movers.split.recentFrom)} – ${shortDay(a.movers.split.recentTo)} vs ${shortDay(a.movers.split.priorFrom)} – ${shortDay(a.movers.split.priorTo)}, per day`
        : null,
    },
  }
}

// Group the already-computed per-product totals by some key. Products whose key is null are skipped.
function rollup(a: ChannelSalesAnalytics, key: (p: ChannelSalesAnalytics['products'][number]) => string | null) {
  const m = new Map<string, { n: number; units: number; gmv: number }>()
  for (const p of a.products) {
    const k = key(p)
    if (!k) continue
    const v = m.get(k) ?? { n: 0, units: 0, gmv: 0 }
    v.n++; v.units += p.units; v.gmv += p.gmv
    m.set(k, v)
  }
  return [...m.entries()].sort((x, y) => y[1].units - x[1].units)
}

export const factSignature = (f: InsightFacts) =>
  crypto.createHash('sha256').update(JSON.stringify(f)).digest('hex').slice(0, 32)

const promptFor = (channel: string) => `You are writing a short analyst note for a flour mill's operations lead about how their
products are selling THROUGH a retail channel (${channelInfo(channel).name}). You are given PRECOMPUTED FACTS as JSON.

Hard rules:
- Use ONLY the numbers in FACTS. Never compute, estimate, extrapolate or invent a number.
- If a value is null, that means "not computable from the data available" — say so plainly or omit it.
  Never describe a null as zero or flat.
- ${channelInfo(channel).gmvPrompt} Never call it revenue,
  income, earnings or turnover. Call it GMV.
- Growth figures are already computed on units per DAY, so part-weeks and part-months are already
  handled. Do not caveat them as partial-period artefacts.
- "cycles" indices are relative to 100 = that period's own average. weekendIndex 128 means weekends
  run 28% above the average day.
- Do NOT add, subtract, average or otherwise combine numbers to produce a figure that is not already
  in FACTS. Category and pack-size totals are ALREADY COMPUTED in "categories" and "packSizes" — quote
  those directly. Never sum individual products' shares yourself to build a group figure.
- EVERY field ending in SharePct names its own measure: unitsSharePct is a share of UNITS, gmvSharePct
  a share of GMV. Never describe a units share as GMV, revenue or value, or vice versa.
- "top", "risers", "fallers", "noSaleIn14Days" and "relisted" are all TRUNCATED lists. Never state or
  imply a list's length as a count ("three products have collapsed" when three is merely how many were
  sent). Use risersTotal / fallersTotal / noSaleIn14DaysTotal / relistedTotal / statusCounts.
- "dormant" has a precise meaning here: statusCounts.dormantThisWeek counts products with no sales in
  the latest week OR the one before. noSaleIn14DaysTotal is a different, looser rule. Do not merge or
  swap them, and say which one you mean.
- A category's unitsSharePct is its share of UNITS and gmvSharePct its share of GMV; those two
  differing is normal and is driven by avgPriceRs, not by performance. A cheap 100g line MUST hold a
  larger share of units than of value — do not call that a problem in itself.
- A product's wowPctAllTime / momPctAllTime compare the LATEST week (of 4+ days)/month against the one before,
  across all history — they are NOT about the window in "window". changeSinceStartPct compares the
  window's last 4 weeks with its first 4 weeks, on units (null when the window is under 8 weeks or the
  product did not sell in its first 4 weeks). A riser's or faller's changePct is the
  window's second half against its first half. These are four DIFFERENT comparisons and can point in
  different directions at once (a month can beat the last one while sliding inside itself). Never
  describe one as another.
- EVERY percentage change you quote MUST be followed, in brackets, by the periods it compares, taken
  from "comparing": wowAllTime for any wowPctAllTime, momAllTime for any momPctAllTime, channelWeek /
  channelMonth for growth.wowPct / growth.momPct, sinceStart for any changeSinceStartPct (shorten it
  to e.g. "last 4 weeks vs first 4 weeks"), risersFallers for a riser's or faller's changePct. Example:
  "+12.2% (Oct 2026 so far vs Sep 2026)". A change quoted without its periods is wrong. Copy the
  WORDS of the "comparing" value, never its field name: "(wowAllTime)" or "(risersFallers)" is wrong,
  "(19 Oct – 25 Oct vs 12 Oct – 18 Oct)" is right. If two changes for the same product point opposite
  ways, say in the same sentence why both hold.
- NEVER assert a superlative — "the lowest price point", "the biggest category", "the fastest
  growing" — unless FACTS states that rank outright. Ranking a handful of numbers by eye is where
  this goes wrong: a note once called a Rs 144 category the lowest price point while a Rs 98 one sat
  in the same list. Describe a value, do not crown it.
- Do not recommend anything you cannot support from FACTS. No filler, no restating the obvious.

Structure, in this order:

1. Two to four CHANNEL bullets: the things that matter most across the whole channel — a cycle, a
   concentration risk, a product that moved, a product that stopped. Most important first.
2. Then ONE bullet PER CATEGORY in "categories", in the order they are given, each starting with the
   category name and a colon — e.g. "- Wheat flour: ...". Write a bullet for every category present,
   even a small one; if a category is small say so rather than skipping it. In each, say where the
   category stands (units, its share, its price point) AND which way it is moving, using that
   category's own changeSinceStartPct or wowPctAllTime rather than the channel's.

Every bullet starts "- " and is one sentence, plainly worded. Prefer a specific insight over a
generic summary. Where the data shows a genuine operational implication — demand concentrated in a
few days of the month, a category carrying a third of the units at a fraction of the value — say it
in one clause.

Return ONLY the bullet lines.
FACTS:
`

// Deterministic fallback so the section always says something true, even with no API key or a failed
// call. Kept deliberately plain — it should read as a summary, not as a failed AI attempt.
export function templateInsights(f: InsightFacts): string {
  const out: string[] = []
  out.push(`- ${f.totals.units.toLocaleString('en-IN')} units sold over ${f.window.days} days (${f.totals.unitsPerDay.toFixed(0)}/day), ₹${Math.round(f.totals.gmv).toLocaleString('en-IN')} GMV.`)
  if (f.top[0]) out.push(`- ${f.top[0].name} leads with ${f.top[0].units.toLocaleString('en-IN')} units (${f.top[0].unitsSharePct}% of all units); the top 5 are ${f.top5UnitsSharePct}%.`)
  if (f.growth.wowPct !== null) out.push(`- Week on week, units per day moved ${f.growth.wowPct > 0 ? 'up' : 'down'} ${Math.abs(f.growth.wowPct)}% (${f.comparing.channelWeek ?? f.growth.wowLabel}).`)
  if (f.cycles.weekendIndex !== null) out.push(`- Weekends run at index ${f.cycles.weekendIndex} against an average day of 100, weekdays at ${f.cycles.weekdayIndex}.`)
  if (f.cycles.monthStart !== null && f.cycles.monthMid !== null) out.push(`- Days 1-3 of the month index ${f.cycles.monthStart} versus ${f.cycles.monthMid} for days 8-21.`)
  if (f.noSaleIn14Days[0]) out.push(`- ${f.noSaleIn14DaysTotal} product(s) have not sold in the last 14 days, the largest being ${f.noSaleIn14Days[0].name} (last sold ${f.noSaleIn14Days[0].lastSale}).`)
  for (const c of f.categories) {
    const move = c.changeSinceStartPct !== null
      ? `${c.changeSinceStartPct > 0 ? 'up' : 'down'} ${Math.abs(c.changeSinceStartPct)}% (${f.comparing.sinceStart})`
      : 'with under 8 weeks of data to compare its first and last 4 weeks'
    out.push(`- ${c.category}: ${c.units.toLocaleString('en-IN')} units (${c.unitsSharePct}% of units, ${c.gmvSharePct}% of GMV) at Rs ${c.avgPriceRs} a unit, ${move}.`)
  }
  return out.join('\n')
}

export async function generateInsights(
  orgId: string, channel: string, scopeKey: string, facts: InsightFacts,
): Promise<{ text: string; fromModel: boolean; generatedAt: Date }> {
  let text = templateInsights(facts)
  let fromModel = false
  const apiKey = process.env.ANTHROPIC_API_KEY
  if (apiKey) {
    try {
      const client = new Anthropic({ apiKey })
      const resp = await client.messages.create({
        // Room for the channel bullets PLUS one per category. At 600 a ten-bullet note came back
        // at 595 output tokens — one category away from being cut off mid-sentence.
        model: 'claude-haiku-4-5', max_tokens: 1200,
        messages: [{ role: 'user', content: promptFor(channel) + JSON.stringify(facts) }],
      })
      const out = resp.content.filter((b): b is Anthropic.TextBlock => b.type === 'text').map(b => b.text).join('').trim()
      // The stored cap is a sanity bound on a runaway response, not a length target: a note with a
      // bullet per category runs ~1,900 characters, and 1,400 silently ate the last two.
      if (out) { text = out.slice(0, 4000); fromModel = true }
    } catch (e) {
      // Degrade to the template rather than failing the request — a page section that sometimes
      // 500s is worse than one that is occasionally plainer.
      console.error('[channel-sales insights] LLM failed, using template', e)
    }
  }
  const generatedAt = new Date()
  await ChannelSalesInsight.findOneAndUpdate(
    { orgId, channel, scopeKey },
    { $set: { factSignature: factSignature(facts), text, generatedAt, fromModel } },
    { upsert: true },
  )
  return { text, fromModel, generatedAt }
}
