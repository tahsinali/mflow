import { apiGet, apiPost, apiPatch } from '../api/client'
export interface MisLine {
  channel: string; clientName: string
  netRevenue: number; rawMaterial: number; packing: number; labour: number
  cm1: number; channelDirect: number; cm2: number; overhead: number; ebitda: number
  cm1Pct: number; cm2Pct: number; ebitdaPct: number
}
export interface BlendFlag { channel: string; clientName: string; sku: string; units: number; netRevenue: number }
export interface CostGapFlag { channel: string; clientName: string; sku: string; units: number; netRevenue: number; reason: 'unpriced' | 'uncosted' }
export interface MisReport { channels: MisLine[]; company: MisLine; blendFlags?: BlendFlag[]; costGapFlags?: CostGapFlag[] }
export const fetchMis = (month: string) => apiGet<MisReport>(`/reports/mis?month=${month}`)
export const fetchIncomeStatement = (month: string) => apiGet<{ company: MisLine; month: string }>(`/reports/income-statement?month=${month}`)

export interface WageRow { _id: string; workerName: string; monthlyWage: number; effectiveMonth: string; active: boolean }
export const fetchWages = (month: string) => apiGet<{ wages: WageRow[]; pool: number }>(`/reports/wages?month=${month}`)
export const addWage = (workerName: string, monthlyWage: number, effectiveMonth: string) => apiPost('/reports/wages', { workerName, monthlyWage, effectiveMonth })
export const updateWage = (id: string, patch: Partial<Pick<WageRow, 'monthlyWage' | 'active' | 'workerName'>>) => apiPatch(`/reports/wages/${id}`, patch)
