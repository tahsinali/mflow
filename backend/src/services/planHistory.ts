// Milling Plan History/Yield: date-range resolution shared by GET /plan/history and GET /plan/yield.
// Distinct from routes/demand.ts's resolveRange — that resolves a [from,to) createdAt/dispatch-target
// WINDOW; this resolves a list of IST DAY-KEYS (yyyy-mm-dd), because every input here (ProductionPlan,
// SubLot, MillingDailySnapshot) is keyed by day string, not timestamp. `last7`/`last30` include TODAY
// (matching resolveRange's own last7 convention) — Target/Actual are always live-queryable per day
// regardless of whether it's today or the past, so there's no reason to exclude it from a range.

import { istDayKey } from './coverageDigest'
import { ProductionPlan } from '../models/ProductionPlan'
import SubLot from '../models/SubLot'
import MillingDailySnapshot from '../models/MillingDailySnapshot'
import Organization from '../models/Organization'
import { computeMillingPlan } from './millingDemand'

export const PLAN_RANGE_KEYS = ['today', 'yesterday', 'last7', 'last30', 'custom'] as const
export type PlanRangeKey = (typeof PLAN_RANGE_KEYS)[number]
export const DEFAULT_PLAN_RANGE: PlanRangeKey = 'yesterday'

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/
const isYmd = (s: unknown): s is string => typeof s === 'string' && DAY_RE.test(s)

export function addDaysToYmd(ymd: string, n: number): string {
  const d = new Date(`${ymd}T00:00:00Z`)
  d.setUTCDate(d.getUTCDate() + n)
  return d.toISOString().slice(0, 10)
}

// [fromYmd, toYmd] inclusive, ascending.
function daysBetweenInclusive(fromYmd: string, toYmd: string): string[] {
  const days: string[] = []
  let cur = fromYmd
  // Loop bound: callers only ever pass ranges up to a few hundred days (custom, user-picked) — no
  // realistic input approaches this, it's just a backstop against a malformed/reversed date pair
  // looping indefinitely.
  for (let i = 0; i < 3660 && cur <= toYmd; i++) { days.push(cur); cur = addDaysToYmd(cur, 1) }
  return days
}

export interface PlanRangeResult {
  range: PlanRangeKey
  days: string[]       // ascending IST day-keys, always at least 1
  isSingleDay: boolean  // true for today/yesterday/a single custom day — gates whether Demand/Stock show
}

export function resolvePlanRange(rangeParam: string, fromYmd: unknown, toYmd: unknown, now: Date): PlanRangeResult {
  const today = istDayKey(now)
  switch (rangeParam) {
    case 'today': return { range: 'today', days: [today], isSingleDay: true }
    case 'yesterday': return { range: 'yesterday', days: [addDaysToYmd(today, -1)], isSingleDay: true }
    case 'last7': return { range: 'last7', days: daysBetweenInclusive(addDaysToYmd(today, -6), today), isSingleDay: false }
    case 'last30': return { range: 'last30', days: daysBetweenInclusive(addDaysToYmd(today, -29), today), isSingleDay: false }
    case 'custom':
      if (isYmd(fromYmd) && isYmd(toYmd) && fromYmd <= toYmd) {
        const days = daysBetweenInclusive(fromYmd, toYmd)
        return { range: 'custom', days, isSingleDay: days.length === 1 }
      }
      return resolvePlanRange(DEFAULT_PLAN_RANGE, null, null, now) // malformed custom → sensible default
    default: return resolvePlanRange(DEFAULT_PLAN_RANGE, null, null, now)
  }
}

// Shared by the History tab's per-row highlight AND the EOD variance-alert email (services/
// millingSnapshot.ts) — single source of truth so a row painted red/green on screen is exactly the
// condition that would (or did) trigger an email, never a display-only judgment that quietly disagrees.
export type VarianceStatus = 'shortfall' | 'excess' | 'on_target'
export interface VarianceResult { status: VarianceStatus; deltaPct: number | null }

export function computeVarianceStatus(actualKg: number, targetKg: number, thresholdPct: number, floorKg = 100): VarianceResult {
  if (!(targetKg > 0)) return { status: 'on_target', deltaPct: null } // nothing committed — no verdict to render
  const delta = actualKg - targetKg
  const deltaPct = (delta / targetKg) * 100
  const pctOff = Math.abs(deltaPct)
  if (pctOff >= thresholdPct && Math.abs(delta) >= floorKg) {
    return { status: delta < 0 ? 'shortfall' : 'excess', deltaPct }
  }
  return { status: 'on_target', deltaPct }
}

export interface HistoryRow {
  variety: string
  demandKg?: number   // present only for a single-day view — see HistoryReport.isSingleDay
  stockKg?: number
  targetKg: number
  actualKg: number
  deltaPct: number | null
  status: VarianceStatus
}

// The all-varieties total. Computed HERE rather than summed in the browser so its verdict comes from
// the same computeVarianceStatus + org threshold as every row (and as the EOD variance email) — a
// client-side total would have to guess the threshold, which isn't sent, and could contradict the rows
// above it. Note deltaPct is derived from the SUMMED target vs actual, never an average of the rows'
// percentages: averaging percentages weights a 50 kg variety the same as a 5,000 kg one.
export interface HistoryTotals {
  demandKg?: number
  stockKg?: number
  targetKg: number
  actualKg: number
  deltaPct: number | null
  status: VarianceStatus
}

export interface HistoryReport {
  range: PlanRangeKey
  days: string[]
  isSingleDay: boolean
  rows: HistoryRow[]
  totals: HistoryTotals
}

// DB wiring: Target (ProductionPlan) and Actual (SubLot) are summed across every day in the range —
// both are day-keyed and live-queryable for any day, past or present, no snapshot needed. Demand/Stock
// only render for a single-day view (range aggregation would double-count outstanding orders — see the
// plan doc) and come from computeMillingPlan() when the day is TODAY (no snapshot exists yet) or from
// MillingDailySnapshot for a closed past day.
export async function buildHistoryReport(orgId: string, rangeParam: string, fromYmd: unknown, toYmd: unknown, now: Date): Promise<HistoryReport> {
  const { range, days, isSingleDay } = resolvePlanRange(rangeParam, fromYmd, toYmd, now)
  const today = istDayKey(now)

  const [plans, lots, org] = await Promise.all([
    ProductionPlan.find({ orgId, day: { $in: days } }).select('lines').lean(),
    SubLot.find({ orgId, plannedForDay: { $in: days }, jobId: { $exists: false }, reversedAt: { $exists: false } }).select('variety kg').lean(),
    Organization.findOne({ slug: orgId }).select('settings').lean() as any,
  ])
  const thresholdPct = org?.settings?.millingVarianceThresholdPct ?? 10

  const targetByVariety = new Map<string, number>()
  for (const p of plans) for (const l of (p.lines ?? []) as { variety: string; targetKg: number }[]) {
    targetByVariety.set(l.variety, (targetByVariety.get(l.variety) ?? 0) + l.targetKg)
  }
  const actualByVariety = new Map<string, number>()
  for (const l of lots) {
    const variety = l.variety as string | undefined
    if (!variety) continue
    actualByVariety.set(variety, (actualByVariety.get(variety) ?? 0) + ((l.kg as number) ?? 0))
  }

  const demandByVariety = new Map<string, number>()
  const stockByVariety = new Map<string, number>()
  if (isSingleDay) {
    const day = days[0]
    if (day === today) {
      const plan = await computeMillingPlan(orgId, now)
      for (const c of plan.campaigns) demandByVariety.set(c.variety, c.demandKg)
      for (const m of plan.millable) stockByVariety.set(m.variety, m.poolKg)
    } else {
      const snaps = await MillingDailySnapshot.find({ orgId, day }).select('variety demandKg poolKg').lean()
      for (const s of snaps) {
        demandByVariety.set(s.variety as string, s.demandKg as number)
        stockByVariety.set(s.variety as string, s.poolKg as number)
      }
    }
  }

  const varieties = new Set([...targetByVariety.keys(), ...actualByVariety.keys()])
  const rows: HistoryRow[] = [...varieties].sort().map(variety => {
    const targetKg = targetByVariety.get(variety) ?? 0
    const actualKg = actualByVariety.get(variety) ?? 0
    const { status, deltaPct } = computeVarianceStatus(actualKg, targetKg, thresholdPct)
    const row: HistoryRow = { variety, targetKg, actualKg, deltaPct, status }
    if (isSingleDay) {
      row.demandKg = demandByVariety.get(variety) ?? 0
      row.stockKg = stockByVariety.get(variety) ?? 0
    }
    return row
  })

  const sum = (pick: (r: HistoryRow) => number | undefined) => rows.reduce((s, r) => s + (pick(r) ?? 0), 0)
  const totalTarget = sum(r => r.targetKg)
  const totalActual = sum(r => r.actualKg)
  const totalVariance = computeVarianceStatus(totalActual, totalTarget, thresholdPct)
  const totals: HistoryTotals = {
    targetKg: totalTarget, actualKg: totalActual,
    deltaPct: totalVariance.deltaPct, status: totalVariance.status,
  }
  if (isSingleDay) {
    totals.demandKg = sum(r => r.demandKg)
    totals.stockKg = sum(r => r.stockKg)
  }

  return { range, days, isSingleDay, rows, totals }
}
