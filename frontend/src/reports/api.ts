import { apiGet, apiPost, apiPut } from '../api/client'

// ── Detailed common-size MIS (per-channel P&L waterfall) ─────────────────────
export interface PnlChannel { key: string; name: string }
export interface PnlLineOut {
  key: string; label: string
  tier: 'cm1' | 'cm2' | 'overhead' | 'subtotal'
  kind: 'line' | 'subtotal'
  manual: boolean
  credit: boolean                 // income line (By-product Sales): adds instead of subtracts
  cells: Record<string, number>   // channelKey -> ₹
  combined: number                // Σ channels
  pct: number                     // combined / combined revenue
  bps: number                     // (pct − comparePct) × 100
}
// Data-gap disclosure (mirrors backend mis.ts). costGapFlags = lines EXCLUDED from the waterfall for
// missing price/cost; costWarnings = lines counted but with a zero-packing-cost gap.
export interface CostGapFlag { channel: string; clientName: string; sku: string; units: number; netRevenue: number; reason: 'unpriced' | 'uncosted' | 'zero_raw_cost' }
export interface CostWarning { channel: string; clientName: string; sku: string; units: number; reason: 'zero_packing' }
// Expense/reimbursement spend that reaches no P&L line by accident (unknown category, or a category
// whose MIS line was never chosen) — dropped from the P&L until re-tagged/mapped.
export interface UnmappedExpense { categoryKey: string; categoryLabel: string; amount: number; count: number; reason: 'unknown_category' | 'unmapped_misline' }
export interface PnlReport {
  month: string; compareMonth: string | null
  channels: PnlChannel[]
  revenue: { cells: Record<string, number>; combined: number }
  lines: PnlLineOut[]
  savedOverrides: Record<string, Record<string, number>>
  labourSource: 'actual' | 'estimate'
  wageProRata?: { day: number; days: number }   // present mid-month: wages pro-rated to day/days elapsed
  costGapFlags?: CostGapFlag[]
  costWarnings?: CostWarning[]
  unmappedExpenses?: UnmappedExpense[]
}
export type PnlOverrides = Record<string, Record<string, number>>   // lineKey -> channelKey -> ₹

export const fetchPnl = (month: string, compare?: string | null) =>
  apiGet<PnlReport>(`/reports/pnl?month=${month}` + (compare === undefined ? '' : `&compare=${compare ?? ''}`))
export const savePnlOverrides = (month: string, overrides: PnlOverrides) =>
  apiPut<{ ok: boolean; overrides: PnlOverrides }>('/reports/pnl/overrides', { month, overrides })

// A wage row is keyed on a worker (userId), not a typed name. `inherited` means the effective rate
// for the viewed month comes from an EARLIER month's row — editing it ALWAYS adds/corrects the row
// for the VIEWED month (never rewrites the older one, which may govern months already paid). There
// is no deactivate/activate — `active` is a dormant field, never written by this page.
export type WageType = 'daily' | 'monthly'
export interface WageRow {
  _id: string; userId: string; userName: string
  monthlyWage?: number; dailyRate?: number; dailyHours: number
  // Minutes since local midnight this worker's fixed shift starts, or undefined — falls back to
  // the org-wide shift window for late-arrival detection when not set (no per-worker default).
  shiftStart?: number
  effectiveMonth: string; active: boolean; inherited: boolean; wageType: WageType
}
export interface WageWorker {
  userId: string; name: string; roles: string[]
  joinedOn: string | null; leftOn: string | null; hasWage: boolean; wageType: WageType
}
// ── Cash Flow Statement (direct method, bank-authoritative) — mirrors backend CashFlowStatement ──
export interface CashSubtotalLine { key: string; label: string; amount: number }
export interface CashSection { inflows: CashSubtotalLine[]; outflows: CashSubtotalLine[]; totalIn: number; totalOut: number; net: number }
export interface CashFlowFlag { categoryLabel: string; direction: 'in' | 'out'; amount: number; reason: string; description?: string; counterparty?: string }
export interface CashFlowStatement {
  operating: CashSection; investing: CashSection; financing: CashSection
  ocf: number; capex: number; fcf: number
  netChange: number; balanceDelta: number; discrepancy: number
  flags: CashFlowFlag[]; month: string; accountsIncluded: string[]; accountsMissing: string[]
  // set only for the analyst view — income or in-mixed figures were stripped server-side, never
  // trust ocf/fcf/netChange/balanceDelta/discrepancy or any section's inflows/totalIn/net when true.
  redacted?: boolean
}
export const fetchCashFlow = (month: string) => apiGet<CashFlowStatement>(`/reports/cash-flow?month=${month}`)

export const fetchWages = (month: string) => apiGet<{ wages: WageRow[]; pool: number }>(`/reports/wages?month=${month}`)
export const fetchWageWorkers = () => apiGet<{ workers: WageWorker[] }>('/reports/wages/workers')
// `rate` carries exactly the field the worker's wageType calls for — the route rejects the wrong
// one. Upserts by (userId, effectiveMonth): this is ALSO how an edit is saved, inherited row or
// not — there is no separate "correct an existing row" call anymore (PATCH /:id is gone). Called
// from the Employees page — the standalone Wages page was retired once the employee master could
// hold the rate itself, so there's no reason to make a plant manager visit two pages for one answer.
// `shiftStart` (minutes since midnight): omit to leave whatever the row already has untouched,
// `null` to explicitly clear it back to the org-wide default, a number to set it.
export const addWage = (
  userId: string, rate: { monthlyWage?: number; dailyRate?: number }, effectiveMonth: string, dailyHours: number,
  shiftStart?: number | null,
) => apiPost('/reports/wages', { userId, ...rate, effectiveMonth, dailyHours, shiftStart })

// ── SKU Profit Opportunity (demand-based, per-SKU ranked) ────────────────────
export interface SkuProfitClientRow {
  clientGstin: string; clientName: string
  units: number; revenue: number; rawCost: number; packingCost: number; profit: number; marginPct: number
}
export interface SkuProfitRow {
  clientSku: string; productLabel: string; packSizeGrams: number
  units: number; revenue: number; rawCost: number; packingCost: number; profit: number; marginPct: number
  clients: SkuProfitClientRow[]
}
export interface SkuProfitTotals { units: number; revenue: number; rawCost: number; packingCost: number; profit: number; marginPct: number }
export interface SkuProfitClientOption { clientGstin: string; clientName: string }
export interface SkuProfitReport {
  range: string; from: string; to: string
  skus: SkuProfitRow[]; totals: SkuProfitTotals; costGapFlags: CostGapFlag[]; costWarnings: CostWarning[]
  clients: SkuProfitClientOption[]
}
export const fetchSkuProfit = (range: string, from?: string, to?: string, clientGstin?: string) => {
  const q = new URLSearchParams({ range })
  if (range === 'custom' && from && to) { q.set('from', from); q.set('to', to) }
  if (clientGstin) q.set('clientGstin', clientGstin)
  return apiGet<SkuProfitReport>(`/reports/sku-profit?${q.toString()}`)
}
