import { startOfIstDay } from './fgValueReport'
import { computeStockoutForecast } from './stockoutForecastDb'
import { computeThroughput24h, computeProductFill, computeOrders } from './productionProgressDb'
import { computeOutcome7d } from './deliveryOutcomeDb'
import { computeIntermediateStock } from './intermediateStockDb'

export interface ThroughputTile {
  stage: 'milled' | 'sieved' | 'batch_coded' | 'labeled' | 'packed' | 'dispatched'
  value: number
  unit: 'kg' | 'units'
  count: number
  countLabel: string
  deltaPct: number | null
  // per-job contributors that make up `value` this window (for the tile drill-down), largest first
  breakdown: { label: string; client: string | null; shortId: string | null; target: number; qty: number }[]
}
export interface OrderLine { product: string; targetKg: number; milledKg: number; sievedKg: number; codedKg: number; labeledKg: number; packedKg: number; shippedKg: number; targetUnits: number; codedUnits: number; labeledUnits: number }
export interface OrderCard {
  soCode: string; customer: string; dispatchDate: string; poNumbers: string[]
  bucket: 'past' | 'today' | 'future'; status: string; lines: OrderLine[]
  // whole-SO roll-up for the card header: shipped-vs-required in both units (packs) and kg
  totals: { requiredUnits: number; shippedUnits: number; requiredKg: number; shippedKg: number }
}
export interface ProductRollup { product: string; targetKg: number; milledKg: number; sievedKg: number; codedKg: number; labeledKg: number; packedKg: number; shippedKg: number; openSoCount: number; targetUnits: number; codedUnits: number; labeledUnits: number }
export interface LaggedLine { soCode: string; customer: string; product: string; dueDate: string; reason: 'late' | 'short' | 'expired'; gapKg: number }
export interface OutcomeSection { onTimeRate: number | null; onTimeRateKg: number | null; lines: { onTime: number; total: number }; sparkline7d: number[]; lagged: LaggedLine[] }
export interface StockoutRow {
  inputId: string; name: string; category: 'grain' | 'repack' | 'additive' | 'packing'
  typeLabel: string // granular material type shown as sublabel (e.g. 'front label', 'jar', 'raw grain')
  onHand: number; breachDate: string | null; daysToBreach: number | null
  leadTimeDays: number; color: 'red' | 'amber' | 'green'; triggerPo: string | null
}
// Intermediate goods = milled/sieved flour held in stock (pooled by variety). Levels only — no
// breach forecast (units-led; visible to all daily-review roles).
export interface IntermediateStockRow { productKey: string; name: string; onHandKg: number; floorKg: number; belowFloor: boolean }
export interface ExceptionRow { soCode: string; customer: string; product: string; detail: string }
export interface RiskSection {
  stockouts: StockoutRow[]; notReadySoon: ExceptionRow[]; overdueBacklog: ExceptionRow[]
  producedNotDispatched: ExceptionRow[]; shortfallExpiring: ExceptionRow[]
}
export interface DailyReviewPayload {
  date: string
  production: { throughput24h: ThroughputTile[]; orders: OrderCard[]; allOpenByProduct: ProductRollup[] }
  outcome7d: OutcomeSection
  intermediateStock: IntermediateStockRow[]
  risks: RiskSection
  value?: { currency: 'INR' }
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
    risks: { stockouts: [], notReadySoon: [], overdueBacklog: [], producedNotDispatched: [], shortfallExpiring: [] },
  }
  payload.risks.stockouts = await computeStockoutForecast(orgId, now)
  payload.intermediateStock = await computeIntermediateStock(orgId)
  payload.production.throughput24h = await computeThroughput24h(orgId, now)
  payload.production.orders = await computeOrders(orgId, now)
  payload.production.allOpenByProduct = await computeProductFill(orgId)
  payload.outcome7d = await computeOutcome7d(orgId, now)
  if (opts.includeValue) payload.value = { currency: 'INR' }
  return payload
}
