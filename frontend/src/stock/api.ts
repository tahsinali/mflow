import { apiGet, apiPost } from '../api/client'

export interface VarietyStock { produced: number; consumed: number; adjustments: number; onHand: number; qcPassedOnHand: number; expiredKg?: number }
export interface VarietyProjection { onHand: number; minStockKg: number; shortfallDay: string | null; points: { day: string; balance: number }[] }
export interface StockResponse {
  horizonDays: number
  stock: Record<string, VarietyStock>
  projection: Record<string, VarietyProjection>
  // Every variety adjustable from the UI — includes configured/blend-component varieties with no
  // stock history yet, so a manager can seed one (e.g. a blend input that's never been produced).
  knownVarieties?: string[]
}

export const getStock = () => apiGet<StockResponse>('/stock')
export const addAdjustment = (grainVariety: string, deltaKg: number, reason: string) =>
  apiPost('/stock/adjustments', { grainVariety, deltaKg, reason })

// Manager reconciliation: write book on-hand down to a physical count, oldest lots first.
export interface ReconcileWriteOff { subLotId: string; kg: number; expiresAt: string | null; expired: boolean }
export interface ReconcilePlan {
  variety: string; onHand: number; physicalKg: number; gap: number
  writeOffs: ReconcileWriteOff[]; residual: number; resultingOnHand: number; shortfall: number
}
export const reconcilePreview = (variety: string, physicalKg: number) =>
  apiPost<ReconcilePlan>('/stock/reconcile', { variety, physicalKg })
export const reconcileCommit = (variety: string, physicalKg: number) =>
  apiPost<ReconcilePlan>('/stock/reconcile/commit', { variety, physicalKg })

// Floor: per-variety on-hand + low-stock alerts.
export const getOnHand = () => apiGet<Record<string, number>>('/stock/on-hand')
export interface StockAlert { grainVariety: string; shortfallDay: string | null; onHand: number }
export interface MaterialAlert { name: string; category: string; unit: string; onHand: number; status: string }
export interface AlertsResponse { flour: StockAlert[]; materials: MaterialAlert[] }
export const getAlerts = () => apiGet<AlertsResponse>('/stock/alerts')

// Consolidated alerts across all stock types for the Stock Alerts page (open to all users).
// `coverageShort` = materials that can't fill firm open-order demand (a quantity gap, not a threshold dip).
export interface CoverageShortRow { inputId: string; name: string; typeLabel: string; category: string; onHand: number; committed: number; shortfall: number; shortedPos: string[] }
export interface AllAlertsResponse { flour: StockAlert[]; rawMaterials: MaterialAlert[]; packingMaterials: MaterialAlert[]; coverageShort?: CoverageShortRow[] }
export const getAllAlerts = () => apiGet<AllAlertsResponse>('/stock/alerts-all')

// Declared-empty cross-check (packer) + supervisor flag resolution.
export const declareEmpty = (grainVariety: string) =>
  apiPost<{ flagged: boolean; onHand: number }>('/stock/declared-empty', { grainVariety })
export interface StockFlag { _id: string; grainVariety: string; declaredByName?: string; systemOnHandKg: number; createdAt: string }
export const getFlags = () => apiGet<StockFlag[]>('/stock/flags')
export const resolveFlag = (id: string) => apiPost(`/stock/flags/${id}/resolve`)
