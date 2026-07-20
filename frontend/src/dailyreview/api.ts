import { apiGet } from '../api/client'

export type Stage = 'milled' | 'sieved' | 'batch_coded' | 'labeled' | 'packed' | 'dispatched'
export interface ThroughputContributor { label: string; client: string | null; shortId: string | null; target: number; qty: number }
export interface ThroughputTile { stage: Stage; value: number; unit: 'kg' | 'units'; count: number; countLabel: string; deltaPct: number | null; lastAt: string | null; breakdown: ThroughputContributor[] }
export interface OrderLine { product: string; targetKg: number; milledKg: number; sievedKg: number; codedKg: number; labeledKg: number; packedKg: number; shippedKg: number; targetUnits: number; codedUnits: number; labeledUnits: number }
// `id` = PoDraft _id. soCode is NOT unique (same customer + same dispatch date collide) — key and
// look orders up on `id`.
export interface OrderCard { id: string; soCode: string; customer: string; dispatchDate: string; poNumbers: string[]; bucket: 'past' | 'today' | 'future'; status: string; lines: OrderLine[]; totals: { requiredUnits: number; shippedUnits: number; requiredKg: number; shippedKg: number } }
export interface ProductRollup { product: string; targetKg: number; milledKg: number; sievedKg: number; codedKg: number; labeledKg: number; packedKg: number; shippedKg: number; openSoCount: number; targetUnits: number; codedUnits: number; labeledUnits: number }
export interface LaggedLine { soCode: string; customer: string; product: string; dueDate: string; reason: 'late' | 'short' | 'expired'; gapKg: number }
export interface OutcomeSection { onTimeRate: number | null; onTimeRateKg: number | null; lines: { onTime: number; total: number }; sparkline7d: number[]; lagged: LaggedLine[] }
export type CoverageStatus = 'short' | 'below_floor' | 'ok'
// Per-material fulfilment of firm (open-PO) demand from current stock. Pure quantity — no dates.
export interface CoverageMaterialRow {
  inputId: string; name: string; category: 'grain' | 'repack' | 'additive' | 'packing'; typeLabel: string
  onHand: number; floor: number; leadTimeDays: number
  committed: number; allocated: number; shortfall: number
  status: CoverageStatus; shortedPos: string[]
  // Incoming supply already ordered (placed material POs, not yet received) + the PO numbers.
  onOrder?: number; onOrderPos?: string[]
}
export interface CoverageShortLine { inputId: string; name: string; typeLabel: string; required: number; shortfall: number }
export interface CoveragePoRow { poNumber: string; dueDate: string; fulfillable: boolean; shortLines: CoverageShortLine[] }
export interface ExceptionRow { soCode: string; customer: string; product: string; detail: string }
export interface IntermediateStockRow { productKey: string; name: string; onHandKg: number; floorKg: number; belowFloor: boolean }
export interface RiskSection { coverage: CoverageMaterialRow[]; uncoverablePos: CoveragePoRow[]; notReadySoon: ExceptionRow[]; overdueBacklog: ExceptionRow[]; producedNotDispatched: ExceptionRow[]; shortfallExpiring: ExceptionRow[] }
export interface CashTile {
  arOutstanding: number; apDue: number; committed: number
  in7: number; out7: number; net7: number; overdueIn: number
  projectedBalance: number | null
}
// Compliance standup tile. NOT value-gated — compliance is not ₹.
export interface ComplianceTile {
  notDone: number; awaiting: number; awaitingStale: number; failed: number; incidents: number
}
export interface DailyReviewPayload {
  date: string
  production: { throughput24h: ThroughputTile[]; orders: OrderCard[]; allOpenByProduct: ProductRollup[] }
  outcome7d: OutcomeSection
  intermediateStock: IntermediateStockRow[]
  risks: RiskSection
  value?: { currency: string }
  cash?: CashTile
  compliance?: ComplianceTile
}

export function fetchDailyReview(): Promise<DailyReviewPayload> {
  return apiGet<DailyReviewPayload>('/daily-review')
}

// Throughput tiles for an arbitrary [from, to) window — powers the section's range selector.
export function fetchThroughput(from: Date, to: Date): Promise<{ tiles: ThroughputTile[] }> {
  const qs = `from=${encodeURIComponent(from.toISOString())}&to=${encodeURIComponent(to.toISOString())}`
  return apiGet<{ tiles: ThroughputTile[] }>(`/daily-review/throughput?${qs}`)
}
