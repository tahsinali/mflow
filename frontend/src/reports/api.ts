import { apiGet, apiPost, apiPatch, apiPut } from '../api/client'
export interface MisLine {
  channel: string; clientName: string
  netRevenue: number; rawMaterial: number; packing: number; labour: number
  cm1: number; channelDirect: number; cm2: number; overhead: number; ebitda: number
  cm1Pct: number; cm2Pct: number; ebitdaPct: number
}
export interface BlendFlag { channel: string; clientName: string; sku: string; units: number; netRevenue: number }
export interface CostGapFlag { channel: string; clientName: string; sku: string; units: number; netRevenue: number; reason: 'unpriced' | 'uncosted' | 'zero_raw_cost' }
export interface CostWarning { channel: string; clientName: string; sku: string; units: number; reason: 'zero_packing' }
export interface MisReport { channels: MisLine[]; company: MisLine; blendFlags?: BlendFlag[]; costGapFlags?: CostGapFlag[]; costWarnings?: CostWarning[]
  // 'actual' once payroll for the month has been closed — the real payable computed from
  // attendance. 'estimate' while it is still open, from the wage register. The gap between the
  // two is every absence and every approved overtime hour in the month.
  labourSource?: 'actual' | 'estimate' }
export const fetchMis = (month: string) => apiGet<MisReport>(`/reports/mis?month=${month}`)
export const fetchIncomeStatement = (month: string) => apiGet<{ company: MisLine; month: string }>(`/reports/income-statement?month=${month}`)

// ── Detailed common-size P&L (the new MIS) ───────────────────────────────────
export interface PnlChannel { key: string; name: string }
export interface PnlLineOut {
  key: string; label: string
  tier: 'cogs' | 'opex' | 'sga' | 'subtotal'
  kind: 'line' | 'subtotal'
  manual: boolean
  cells: Record<string, number>   // channelKey -> ₹
  combined: number                // Σ channels
  pct: number                     // combined / combined revenue
  bps: number                     // (pct − comparePct) × 100
}
export interface PnlReport {
  month: string; compareMonth: string | null
  channels: PnlChannel[]
  revenue: { cells: Record<string, number>; combined: number }
  lines: PnlLineOut[]
  savedOverrides: Record<string, Record<string, number>>
  labourSource: 'actual' | 'estimate'
  costGapFlags?: CostGapFlag[]
  costWarnings?: CostWarning[]
}
export type PnlOverrides = Record<string, Record<string, number>>   // lineKey -> channelKey -> ₹

export const fetchPnl = (month: string, compare?: string | null) =>
  apiGet<PnlReport>(`/reports/pnl?month=${month}` + (compare === undefined ? '' : `&compare=${compare ?? ''}`))
export const savePnlOverrides = (month: string, overrides: PnlOverrides) =>
  apiPut<{ ok: boolean; overrides: PnlOverrides }>('/reports/pnl/overrides', { month, overrides })

// A wage row is keyed on a worker (userId), not a typed name. `inherited` means the effective rate
// for the viewed month comes from an EARLIER month's row — editing it should add a row for this
// month rather than rewriting the older one, which governs months that may already be paid.
export interface WageRow {
  _id: string; userId: string; userName: string
  monthlyWage: number; dailyHours: number
  effectiveMonth: string; active: boolean; inherited: boolean
}
export interface WageWorker {
  userId: string; name: string; roles: string[]
  joinedOn: string | null; leftOn: string | null; hasWage: boolean
}
export const fetchWages = (month: string) => apiGet<{ wages: WageRow[]; pool: number }>(`/reports/wages?month=${month}`)
export const fetchWageWorkers = () => apiGet<{ workers: WageWorker[] }>('/reports/wages/workers')
export const addWage = (userId: string, monthlyWage: number, effectiveMonth: string, dailyHours: number) =>
  apiPost('/reports/wages', { userId, monthlyWage, effectiveMonth, dailyHours })
export const updateWage = (id: string, patch: Partial<Pick<WageRow, 'monthlyWage' | 'active' | 'dailyHours'>>) => apiPatch(`/reports/wages/${id}`, patch)
