import { apiGet } from '../api/client'

export type WasteCategory = 'grain' | 'additive' | 'packing' | 'consumable'
export type WasteFlagType = 'overbuy' | 'overconsume' | 'stale'

export interface WasteFlag {
  type: WasteFlagType
  qty: number
  value: number | null
  detail?: string
}
export interface MaterialWasteRow {
  materialId: string
  name: string
  category: WasteCategory
  unit: string
  purchased: number
  consumed: number
  onHand: number
  onOrder: number
  daysOfCover: number | null
  flags: WasteFlag[]
  wasteValue: number | null
  rankQty: number
  purchaseValue?: number | null
}
export interface WasteKpis {
  excessPurchasingValue: number | null
  excessPurchasingCount: number
  deadStockValue: number | null
  staleCount: number
  overConsumeValue: number | null
  overConsumeCount: number
  onOrderValue: number | null
  onOrderQty: number
  totalPurchasedValue: number | null
  purchasedCount: number
}
export type ReportView = 'waste' | 'purchases'
export interface MaterialsWasteReport {
  windowDays: number
  category: WasteCategory | 'all'
  view: ReportView
  moneyVisible: boolean
  generatedAt: string
  rows: MaterialWasteRow[]
  kpis: WasteKpis
  scanned: number
}

export interface TrendBucket { weekStart: string; purchased: number; consumed: number; cumPurchased: number; cumConsumed: number }
export interface MaterialTrend { materialId: string; name: string; unit: string; category: WasteCategory; buckets: TrendBucket[] }

export function fetchMaterialsWaste(windowDays: number, category: string): Promise<MaterialsWasteReport> {
  const params = new URLSearchParams({ windowDays: String(windowDays) })
  if (category !== 'all') params.set('category', category)
  return apiGet<MaterialsWasteReport>(`/materials-analytics?${params.toString()}`)
}

export function fetchMaterialTrend(materialId: string, weeks = 12): Promise<MaterialTrend> {
  return apiGet<MaterialTrend>(`/materials-analytics/trend/${materialId}?weeks=${weeks}`)
}
