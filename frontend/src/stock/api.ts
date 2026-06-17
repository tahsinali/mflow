import { apiGet, apiPost } from '../api/client'

export interface VarietyStock { produced: number; consumed: number; adjustments: number; onHand: number }
export interface VarietyProjection { onHand: number; shortfallDay: string | null; points: { day: string; balance: number }[] }
export interface StockResponse {
  horizonDays: number
  stock: Record<string, VarietyStock>
  projection: Record<string, VarietyProjection>
}

export const getStock = () => apiGet<StockResponse>('/stock')
export const addAdjustment = (grainVariety: string, deltaKg: number, reason: string) =>
  apiPost('/stock/adjustments', { grainVariety, deltaKg, reason })
