// Milling Yield tab: grain-level + aggregate byproduct/extraction-yield reporting over a date range.
// Pure aggregator (aggregateYield) + DB wiring (computeYieldReport), mirroring millingDemand.ts's split
// so the math is unit-testable without touching Mongo. All three inputs (grain in, flour out, choker
// out) already exist per-run on SubLot — no new data capture needed, this is reporting only.

import SubLot from '../models/SubLot'
import { resolvePlanRange, addDaysToYmd, type PlanRangeResult } from './planHistory'

export interface YieldRunInput { variety: string; grainUsedKg: number; flourKg: number; chokerKg: number }

export interface YieldRow {
  variety: string
  grainInKg: number
  flourOutKg: number
  chokerOutKg: number
  yieldPct: number
  byproductPct: number
  runs: number
  avgKgPerRun: number       // grain-input basis — see plan doc's "Open minor picks"
  yieldTrendBps: number | null
  byproductTrendBps: number | null
}

function pct(numerator: number, denominator: number): number {
  return denominator > 0 ? (numerator / denominator) * 100 : 0
}

function bpsTrend(currentPct: number, previousDenominator: number, previousPct: number): number | null {
  if (previousDenominator <= 0) return null // no prior-period grain volume to compare against
  return Math.round((currentPct - previousPct) * 100)
}

function fold(runs: YieldRunInput[]): Map<string, { grainInKg: number; flourOutKg: number; chokerOutKg: number; runs: number }> {
  const byVariety = new Map<string, { grainInKg: number; flourOutKg: number; chokerOutKg: number; runs: number }>()
  for (const r of runs) {
    if (!r.variety) continue
    const acc = byVariety.get(r.variety) ?? { grainInKg: 0, flourOutKg: 0, chokerOutKg: 0, runs: 0 }
    acc.grainInKg += r.grainUsedKg
    acc.flourOutKg += r.flourKg
    acc.chokerOutKg += r.chokerKg
    acc.runs += 1
    byVariety.set(r.variety, acc)
  }
  return byVariety
}

// Pure: fold current + previous-period runs into per-grain rows (+ an implicit aggregate the caller can
// derive by folding all `current` rows under one key, if wanted — kept out of this function so the
// per-grain rows stay the single source of truth and the caller decides how to present the total).
export function aggregateYield(current: YieldRunInput[], previous: YieldRunInput[]): YieldRow[] {
  const curByVariety = fold(current)
  const prevByVariety = fold(previous)

  const rows: YieldRow[] = []
  for (const [variety, c] of curByVariety) {
    const yieldPct = pct(c.flourOutKg, c.grainInKg)
    const byproductPct = pct(c.chokerOutKg, c.grainInKg)
    const p = prevByVariety.get(variety)
    const prevYieldPct = p ? pct(p.flourOutKg, p.grainInKg) : 0
    const prevByproductPct = p ? pct(p.chokerOutKg, p.grainInKg) : 0
    rows.push({
      variety,
      grainInKg: c.grainInKg, flourOutKg: c.flourOutKg, chokerOutKg: c.chokerOutKg,
      yieldPct, byproductPct,
      runs: c.runs, avgKgPerRun: c.runs > 0 ? c.grainInKg / c.runs : 0,
      yieldTrendBps: bpsTrend(yieldPct, p?.grainInKg ?? 0, prevYieldPct),
      byproductTrendBps: bpsTrend(byproductPct, p?.grainInKg ?? 0, prevByproductPct),
    })
  }
  rows.sort((a, b) => a.variety.localeCompare(b.variety))
  return rows
}

// The "All grains" aggregate row — yield%/byproduct% from the SUM of totals across every grain, not an
// average of each grain's percentage (a low-volume grain's noisy ratio would otherwise skew the total
// as much as a high-volume one).
export function aggregateAllGrains(rows: YieldRow[]): YieldRow {
  const grainInKg = rows.reduce((s, r) => s + r.grainInKg, 0)
  const flourOutKg = rows.reduce((s, r) => s + r.flourOutKg, 0)
  const chokerOutKg = rows.reduce((s, r) => s + r.chokerOutKg, 0)
  const runs = rows.reduce((s, r) => s + r.runs, 0)
  // Trend for the aggregate row is left null here — combining per-grain bps deltas into one meaningful
  // aggregate trend needs the same sum-of-totals treatment on the PREVIOUS period, which the caller
  // (computeYieldReport) has and this pure summarizer doesn't; see computeYieldReport for the real value.
  return {
    variety: 'All grains',
    grainInKg, flourOutKg, chokerOutKg,
    yieldPct: pct(flourOutKg, grainInKg), byproductPct: pct(chokerOutKg, grainInKg),
    runs, avgKgPerRun: runs > 0 ? grainInKg / runs : 0,
    yieldTrendBps: null, byproductTrendBps: null,
  }
}

export interface YieldReport {
  range: PlanRangeResult['range']
  days: string[]
  rows: YieldRow[]
  aggregate: YieldRow
}

async function runsForDays(orgId: string, days: string[]): Promise<YieldRunInput[]> {
  if (days.length === 0) return []
  const lots = await SubLot.find({
    orgId, plannedForDay: { $in: days }, jobId: { $exists: false }, reversedAt: { $exists: false },
  }).select('variety grainUsedKg kg chokerKg').lean()
  return lots
    .filter(l => l.variety)
    .map(l => ({ variety: l.variety as string, grainUsedKg: (l.grainUsedKg as number) ?? 0, flourKg: (l.kg as number) ?? 0, chokerKg: (l.chokerKg as number) ?? 0 }))
}

// Previous period = the immediately preceding window of EQUAL LENGTH to the selected range (e.g.
// selected = this week → compare to last week) — the trend baseline confirmed during design.
function previousPeriodDays(days: string[]): string[] {
  if (days.length === 0) return []
  const n = days.length
  const firstDay = days[0]
  const prevLast = addDaysToYmd(firstDay, -1)
  const prevFirst = addDaysToYmd(firstDay, -n)
  const out: string[] = []
  let cur = prevFirst
  for (let i = 0; i < n; i++) { out.push(cur); cur = addDaysToYmd(cur, 1) }
  void prevLast // (prevLast === out[out.length-1] by construction; kept only for the comment's clarity)
  return out
}

export async function computeYieldReport(orgId: string, rangeParam: string, fromYmd: unknown, toYmd: unknown, now: Date): Promise<YieldReport> {
  const { range, days } = resolvePlanRange(rangeParam, fromYmd, toYmd, now)
  const [current, previous] = await Promise.all([
    runsForDays(orgId, days),
    runsForDays(orgId, previousPeriodDays(days)),
  ])
  const rows = aggregateYield(current, previous)
  const aggregate = aggregateAllGrains(rows)
  // Aggregate trend: sum-of-totals on both periods, same ratio-of-totals treatment as any per-grain row.
  const prevAgg = aggregateAllGrains(aggregateYield(previous, []))
  aggregate.yieldTrendBps = bpsTrend(aggregate.yieldPct, prevAgg.grainInKg, prevAgg.yieldPct)
  aggregate.byproductTrendBps = bpsTrend(aggregate.byproductPct, prevAgg.grainInKg, prevAgg.byproductPct)
  return { range, days, rows, aggregate }
}
