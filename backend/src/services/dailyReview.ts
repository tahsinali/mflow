import { startOfIstDay } from './fgValueReport'
import { computeCoverage, type CoveragePoWire } from './stockoutForecastDb'
import type { CoverageMaterialRow } from './stockoutForecast'
import { computeThroughput24h, computeProductFill, computeOrders } from './productionProgressDb'
import { computeOutcome7d } from './deliveryOutcomeDb'
import { computeIntermediateStock } from './intermediateStockDb'
import AccountEntry from '../models/AccountEntry'
import Organization from '../models/Organization'
import { financeSnapshot } from './financeDigest'
import { complianceSummary } from './complianceDashboard'

export interface ThroughputTile {
  stage: 'milled' | 'sieved' | 'batch_coded' | 'labeled' | 'packed' | 'dispatched'
  value: number
  unit: 'kg' | 'units'
  count: number
  countLabel: string
  deltaPct: number | null
  // ISO timestamp of the most recent event that fed this stage in the current window (its own
  // "last updated"); null when the stage had no activity in the window.
  lastAt: string | null
  // per-job contributors that make up `value` this window (for the tile drill-down), largest first
  breakdown: { label: string; client: string | null; shortId: string | null; target: number; qty: number }[]
}
export interface OrderLine { product: string; targetKg: number; milledKg: number; sievedKg: number; codedKg: number; labeledKg: number; packedKg: number; shippedKg: number; targetUnits: number; codedUnits: number; labeledUnits: number }
export interface OrderCard {
  // PoDraft _id. soCode (initials+month+day) is NOT unique — two SOs for the same customer on the
  // same dispatch date share one code — so consumers must key/look up on `id`, never soCode.
  id: string
  soCode: string; customer: string; dispatchDate: string; poNumbers: string[]
  bucket: 'past' | 'today' | 'future'; status: string; lines: OrderLine[]
  // whole-SO roll-up for the card header: shipped-vs-required in both units (packs) and kg
  totals: { requiredUnits: number; shippedUnits: number; requiredKg: number; shippedKg: number }
}
export interface ProductRollup { product: string; targetKg: number; milledKg: number; sievedKg: number; codedKg: number; labeledKg: number; packedKg: number; shippedKg: number; openSoCount: number; targetUnits: number; codedUnits: number; labeledUnits: number }
export interface LaggedLine { soCode: string; customer: string; product: string; dueDate: string; reason: 'late' | 'short' | 'expired'; gapKg: number }
export interface OutcomeSection { onTimeRate: number | null; onTimeRateKg: number | null; lines: { onTime: number; total: number }; sparkline7d: number[]; lagged: LaggedLine[] }
// Re-exported so the payload's type surface lives in one place.
export type { CoverageMaterialRow, CoveragePoWire }
// Intermediate goods = milled/sieved flour held in stock (pooled by variety). Levels only — no
// breach forecast (units-led; visible to all daily-review roles).
export interface IntermediateStockRow { productKey: string; name: string; onHandKg: number; floorKg: number; belowFloor: boolean }
export interface ExceptionRow { soCode: string; customer: string; product: string; detail: string }
export interface RiskSection {
  // `coverage` = per-material fulfilment of firm orders; `uncoverablePos` = the POs you can't fill from
  // stock right now (the headline "you don't have enough to fulfil this PO" warning).
  coverage: CoverageMaterialRow[]; uncoverablePos: CoveragePoWire[]
  notReadySoon: ExceptionRow[]; overdueBacklog: ExceptionRow[]
  producedNotDispatched: ExceptionRow[]; shortfallExpiring: ExceptionRow[]
}
// Operational cash tile — plant-manager-only (bundled under the value gate). Scalars only; the full
// timeline + lists live on the Cash Flow page this links to.
export interface CashTile {
  arOutstanding: number; apDue: number; committed: number
  in7: number; out7: number; net7: number; overdueIn: number
  projectedBalance: number | null
}
// Compliance standup tile. NOT bundled under the value gate — nothing here is ₹, and a supervisor
// doing the standup needs it as much as the plant manager does.
export interface ComplianceTile {
  notDone: number; awaiting: number; awaitingStale: number; failed: number; incidents: number
}
export interface DailyReviewPayload {
  date: string
  production: { throughput24h: ThroughputTile[]; orders: OrderCard[]; allOpenByProduct: ProductRollup[] }
  outcome7d: OutcomeSection
  intermediateStock: IntermediateStockRow[]
  risks: RiskSection
  value?: { currency: 'INR' }
  cash?: CashTile
  compliance?: ComplianceTile
}

export async function computeDailyReview(
  orgId: string,
  opts: { now?: Date; includeValue?: boolean } = {},
): Promise<DailyReviewPayload> {
  const now = opts.now ?? new Date()
  const payload: DailyReviewPayload = {
    date: startOfIstDay(now).toISOString(),
    production: { throughput24h: [], orders: [], allOpenByProduct: [] },
    outcome7d: { onTimeRate: null, onTimeRateKg: null, lines: { onTime: 0, total: 0 }, sparkline7d: [], lagged: [] },
    intermediateStock: [],
    risks: { coverage: [], uncoverablePos: [], notReadySoon: [], overdueBacklog: [], producedNotDispatched: [], shortfallExpiring: [] },
  }
  const coverage = await computeCoverage(orgId, now)
  payload.risks.coverage = coverage.materials
  payload.risks.uncoverablePos = coverage.pos.filter(p => !p.fulfillable)
  payload.intermediateStock = await computeIntermediateStock(orgId)
  payload.production.throughput24h = await computeThroughput24h(orgId, now)
  payload.production.orders = await computeOrders(orgId, now)
  payload.production.allOpenByProduct = await computeProductFill(orgId)
  payload.outcome7d = await computeOutcome7d(orgId, now)
  // Trailing-24h window to match the throughput tiles above, so "compliance" reads as "since
  // yesterday's standup" like everything else on this page.
  const cw = await complianceSummary(orgId, new Date(now.getTime() - 24 * 3600 * 1000), new Date(now.getTime() + 3600 * 1000))
  payload.compliance = {
    notDone: cw.notDone, awaiting: cw.awaiting, awaitingStale: cw.awaitingStale,
    failed: cw.failed, incidents: cw.incidents.total,
  }
  if (opts.includeValue) {
    payload.value = { currency: 'INR' }
    payload.cash = await computeCashTile(orgId, now)
  }
  return payload
}

// Cash summary for the Daily Review tile (plant-manager-only). Reuses the AR/AP snapshot; projected
// balance is the manual opening cash-on-hand plus everything currently outstanding, or null if unset.
async function computeCashTile(orgId: string, now: Date): Promise<CashTile> {
  const [entries, org] = await Promise.all([
    AccountEntry.find({ orgId, status: { $in: ['open', 'committed'] } }).select('type status amount dueDate').lean(),
    Organization.findOne({ slug: orgId }).select('settings.cashOnHand').lean() as any,
  ])
  const s = financeSnapshot(
    entries.map((e: any) => ({ type: e.type, status: e.status, amount: e.amount ?? 0, dueDate: e.dueDate ? new Date(e.dueDate) : null })),
    now,
  )
  const cashOnHand = org?.settings?.cashOnHand
  return {
    arOutstanding: s.arOutstanding, apDue: s.apDue, committed: s.committed,
    in7: s.in7, out7: s.out7, net7: s.in7 - s.out7, overdueIn: s.overdueIn,
    projectedBalance: cashOnHand != null ? cashOnHand + s.arOutstanding - s.apDue : null,
  }
}
