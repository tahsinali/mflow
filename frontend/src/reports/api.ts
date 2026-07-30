import { apiGet } from '../api/client'
export interface MisLine {
  channel: string; clientName: string
  netRevenue: number; rawMaterial: number; packing: number; labour: number
  cm1: number; channelDirect: number; cm2: number; overhead: number; ebitda: number
  cm1Pct: number; cm2Pct: number; ebitdaPct: number
}
export interface BlendFlag { channel: string; clientName: string; sku: string; units: number; netRevenue: number }
export interface MisReport { channels: MisLine[]; company: MisLine; blendFlags?: BlendFlag[] }
export const fetchMis = (month: string) => apiGet<MisReport>(`/reports/mis?month=${month}`)
export const fetchIncomeStatement = (month: string) => apiGet<{ company: MisLine; month: string }>(`/reports/income-statement?month=${month}`)
