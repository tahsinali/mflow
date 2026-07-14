import { apiGet } from '../api/client'

export type Stage = 'milled' | 'sieved' | 'batch_coded' | 'labeled' | 'packed' | 'dispatched'
export interface ThroughputContributor { label: string; client: string | null; shortId: string | null; target: number; qty: number }
export interface ThroughputTile { stage: Stage; value: number; unit: 'kg' | 'units'; count: number; countLabel: string; deltaPct: number | null; breakdown: ThroughputContributor[] }
export interface OrderLine { product: string; targetKg: number; milledKg: number; sievedKg: number; codedKg: number; labeledKg: number; packedKg: number; shippedKg: number; targetUnits: number; codedUnits: number; labeledUnits: number }
export interface OrderCard { soCode: string; customer: string; dispatchDate: string; poNumbers: string[]; bucket: 'past' | 'today' | 'future'; status: string; lines: OrderLine[]; totals: { requiredUnits: number; shippedUnits: number; requiredKg: number; shippedKg: number } }
export interface ProductRollup { product: string; targetKg: number; milledKg: number; sievedKg: number; codedKg: number; labeledKg: number; packedKg: number; shippedKg: number; openSoCount: number; targetUnits: number; codedUnits: number; labeledUnits: number }
export interface LaggedLine { soCode: string; customer: string; product: string; dueDate: string; reason: 'late' | 'short' | 'expired'; gapKg: number }
export interface OutcomeSection { onTimeRate: number | null; onTimeRateKg: number | null; lines: { onTime: number; total: number }; sparkline7d: number[]; lagged: LaggedLine[] }
export type StockoutColor = 'red' | 'amber' | 'green'
export interface StockoutRow { inputId: string; name: string; category: 'grain' | 'repack' | 'additive' | 'packing'; typeLabel: string; onHand: number; breachDate: string | null; daysToBreach: number | null; leadTimeDays: number; color: StockoutColor; triggerPo: string | null }
export interface ExceptionRow { soCode: string; customer: string; product: string; detail: string }
export interface IntermediateStockRow { productKey: string; name: string; onHandKg: number; floorKg: number; belowFloor: boolean }
export interface RiskSection { stockouts: StockoutRow[]; notReadySoon: ExceptionRow[]; overdueBacklog: ExceptionRow[]; producedNotDispatched: ExceptionRow[]; shortfallExpiring: ExceptionRow[] }
export interface DailyReviewPayload {
  date: string
  production: { throughput24h: ThroughputTile[]; orders: OrderCard[]; allOpenByProduct: ProductRollup[] }
  outcome7d: OutcomeSection
  intermediateStock: IntermediateStockRow[]
  risks: RiskSection
  value?: { currency: string }
}

export function fetchDailyReview(): Promise<DailyReviewPayload> {
  return apiGet<DailyReviewPayload>('/daily-review')
}
