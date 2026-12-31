import { apiGet, apiPost, apiPut, apiDownloadFile } from '../api/client'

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
export interface CostGapFlag { channel: string; clientName: string; sku: string; productLabel?: string; packSizeGrams?: number; units: number; netRevenue: number; reason: 'unpriced' | 'uncosted' | 'zero_raw_cost' | 'unconfirmed_mapping' }
export interface CostWarning { channel: string; clientName: string; sku: string; productLabel?: string; packSizeGrams?: number; units: number; reason: 'zero_packing' }
// Expense/reimbursement spend that reaches no P&L line by accident (unknown category, or a category
// whose MIS line was never chosen) — dropped from the P&L until re-tagged/mapped.
export interface UnmappedExpense { categoryKey: string; categoryLabel: string; amount: number; count: number; reason: 'unknown_category' | 'unmapped_misline' }
// Bank spend the team never logged as an Expense. Netted PER CATEGORY (bank total − logged total,
// clamped at zero) against the month's committed statements, and folded into that category's MIS line
// only once `applied` is true. `statementsFound: 0` means there is nothing to compare against yet.
export interface UnloggedExpense {
  categoryKey: string; categoryLabel: string; misLine: string
  bankTotal: number; loggedTotal: number; adjustment: number
}
export interface UnloggedBlock {
  statementsFound: number; accounts: string[]
  applied: boolean
  total: number; rows: UnloggedExpense[]
}
// A GRN-backed line whose GRN price differs from the price we invoiced (revenue stays at ours — this is the
// cross-check). grnShowsGst false ⇒ the GRN printed no GST %, so its rate was also tried as GST-inclusive.
export interface PriceCheckFlag {
  clientGstin: string; clientName: string; poNumber: string; clientSku: string
  productLabel?: string; packSizeGrams?: number
  units: number; invoicePrice: number; grnRates: number[]; grnShowsGst: boolean; grnNumbers: string[]
}
export interface PnlReport {
  month: string; compareMonth: string | null
  channels: PnlChannel[]
  // Ex-GST. `gst` = GST charged on it; optional so the page renders against an older API.
  inclGst?: boolean   // revenue (and every % off it) includes GST
  revenue: { cells: Record<string, number>; combined: number; gst?: { cells: Record<string, number>; combined: number } }
  lines: PnlLineOut[]
  savedOverrides: Record<string, Record<string, number>>
  // Staff cost = what the bank paid staff in the month. `rows` is empty for people who may not see wages.
  // Optional so the page still renders against an older API.
  staffPay?: { statementsFound: number; rows: { payee: string; line: 'contract' | 'management'; amount: number; payments: number }[] }
  // Bank payments tagged Reimbursement; noClaim rows matched no claim and sit under Others.
  reimbursements?: { total: number; noClaim: { date: string; payee: string; amount: number }[] }
  costGapFlags?: CostGapFlag[]
  costWarnings?: CostWarning[]
  unmappedExpenses?: UnmappedExpense[]
  // Optional so the page still renders against an older API that does not send it yet.
  unlogged?: UnloggedBlock
  // GRN-basis revenue: this month's dispatches held out (revenue AND cost) because their PO has no GRN yet.
  awaitingGrn?: { lines: number; value: number }
  priceChecks?: PriceCheckFlag[]
}
export type PnlOverrides = Record<string, Record<string, number>>   // lineKey -> channelKey -> ₹

// POs due to dispatch in the month with NO GRN on file (MIS callout).
export interface MissingGrnPo {
  poNumber: string; clientGstin: string; clientName: string; dispatchTargetDate: string; runStatus: string
  dispatches: number; dispatchedValue: number; sharedChallan: boolean; lastDispatchedAt: string | null
  closeNote?: string | null; closedAt?: string | null   // why / when it was closed
  dismissed?: boolean   // taken off the alarm by a person (and not dispatched since)
}
export const dismissMissingGrn = (poNumber: string, clientGstin: string, dismissed: boolean) =>
  apiPost<{ ok: boolean }>('/reports/pnl/missing-grn/dismiss', { poNumber, clientGstin, dismissed })
export const fetchMissingGrn = (month: string) =>
  apiGet<{ month: string; pos: MissingGrnPo[] }>(`/reports/pnl/missing-grn?month=${month}`)

export const downloadPnlXlsx = (from: string, to: string, inclGst: boolean) =>
  apiDownloadFile(`/reports/pnl/xlsx?from=${from}&to=${to}` + (inclGst ? '' : '&gst=excl'), `MIS ${from === to ? from : `${from} to ${to}`}.xlsx`)
export const fetchPnl = (month: string, compare?: string | null, inclGst = true) =>
  apiGet<PnlReport>(`/reports/pnl?month=${month}` + (compare === undefined ? '' : `&compare=${compare ?? ''}`) + (inclGst ? '' : '&gst=excl'))
export const savePnlOverrides = (month: string, overrides: PnlOverrides) =>
  apiPut<{ ok: boolean; overrides: PnlOverrides }>('/reports/pnl/overrides', { month, overrides })
/** Pull the month's unlogged bank spend into the MIS cost lines (or take it back out). */
export const setPnlUnlogged = (month: string, applied: boolean) =>
  apiPut<{ ok: boolean; applied: boolean }>('/reports/pnl/unlogged', { month, applied })

// A wage row is keyed on a worker (userId), not a typed name. `inherited` means the effective rate
// for the viewed month comes from an EARLIER month's row — editing it ALWAYS adds/corrects the row
// for the VIEWED month (never rewrites the older one, which may govern months already paid). There
// is no deactivate/activate — `active` is a dormant field, never written by this page.
export type WageType = 'daily' | 'monthly'
export interface WageRow {
  _id: string; userId: string; userName: string
  // BOTH wage types price off monthlyWage: a daily worker earns monthlyWage / workingDays ×
  // daysPresent. `dailyRate` is the RETIRED stored field — still typed so a legacy row round-trips,
  // never written, and never read to price anything.
  monthlyWage?: number; dailyRate?: number; dailyHours: number
  // Minutes since local midnight this worker's fixed shift starts, or undefined — falls back to
  // the org-wide shift window for late-arrival detection when not set (no per-worker default).
  shiftStart?: number
  // This worker's weekly off day, 0-6 (Sun=0), or undefined when never set. There is NO org-level
  // fallback: undefined means the worker cannot be priced at all (it is the divisor behind every
  // rate), so the UI must flag it rather than showing a number.
  weeklyOffDay?: number
  // Unauthorised-leave days absorbed before a monthly worker's pay is docked. Ignored for daily.
  absenceGraceDays: number
  // Per-worker leave accrual override, or null when this worker follows the org default. Null and 0
  // are different: 0 is an explicit "accrues nothing" that must survive an org-wide rate being set
  // later. Monthly employees only.
  // Per-worker leave accrual overrides, one `<type>PerMonth` per leave type (backend
  // services/leave.ts rateField). null = follow the org default.
  casualPerMonth: number | null
  annualPerMonth: number | null
  sickPerMonth: number | null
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

// `holidays` are the org holidays falling inside `month`, so the client can compute each worker's
// working-day count EXACTLY as services/attendanceCalendar.ts workingDaysForWorker does. Sent from
// the server rather than derived here because the divisor is the number the grid displays next to
// every rate, and an approximation of it would be worse than not showing it.
export const fetchWages = (month: string) =>
  apiGet<{ wages: WageRow[]; pool: number; holidays: string[] }>(`/reports/wages?month=${month}`)
export const fetchWageWorkers = () => apiGet<{ workers: WageWorker[] }>('/reports/wages/workers')
// One wage-row write. Upserts by (userId, effectiveMonth): this is ALSO how an edit is saved,
// inherited row or not — there is no separate "correct an existing row" call (PATCH /:id is gone).
//
// THREE-STATE fields (`shiftStart`, `weeklyOffDay`): omit the key to leave whatever the row already
// has, send `null` to clear it, send a number to set it. Getting this wrong silently rewrites
// somebody's shift or off day, so the server enforces the same three states.
//
// `wageType` is optional and writes `User.wageType` — sent by the rate grid, which edits the type
// and the rate together, and omitted by any caller that only means to touch the rate.
export interface WageWrite {
  userId: string
  wageType?: WageType
  /** `null` = no salary agreed yet. Stores the rest of the row (week off, shift, hours, grace) and
   *  leaves the worker explicitly unpriced — named by `workersWithoutWage`, blocking month close.
   *  NEVER send 0 for "unknown": 0 is a real salary that pays ₹0 and passes that blocker. */
  monthlyWage: number | null
  dailyHours: number
  shiftStart?: number | null
  weeklyOffDay?: number | null
  absenceGraceDays?: number
  /** Three-state, like shiftStart / weeklyOffDay: omit to leave alone, `null` to fall back to the
   *  org default, a number to pin this worker's own rate. Halves allowed, nothing finer. */
  casualPerMonth?: number | null
  annualPerMonth?: number | null
  sickPerMonth?: number | null
}
export const addWage = (row: WageWrite, effectiveMonth: string) =>
  apiPost('/reports/wages', { ...row, effectiveMonth })

// The rate grid's Save — the whole roster in one round trip. Deliberately per-row results rather
// than one pass/fail: rows are independent, so a bad row is reported and the rest still save.
export interface BulkWageResult { userId: string; ok: boolean; error?: string }
export const bulkSaveWages = (rows: WageWrite[], effectiveMonth: string) =>
  apiPost<{ saved: number; results: BulkWageResult[] }>('/reports/wages/bulk', { effectiveMonth, rows })

// ── SKU Profit Contribution (ordered or dispatched basis, per-SKU ranked) ─────
export type SkuProfitBasis = 'ordered' | 'dispatched'
// Dispatched basis only. shippedPct is a 0-1 ratio, null when nothing was ordered in the window.
export interface SkuProfitShipped { orderedUnits?: number; shippedUnits?: number; shippedPct?: number | null }
export interface SkuProfitClientRow extends SkuProfitShipped {
  clientGstin: string; clientName: string; clientShortName: string | null
  units: number; revenue: number; rawCost: number; packingCost: number; profit: number; marginPct: number
}
export interface SkuProfitRow extends SkuProfitShipped {
  // clientSku = the row's main code; clientSkus = every code of ONE client's merged into it (same product of ours).
  clientSku: string; clientSkus: string[]; productLabel: string; packSizeGrams: number
  units: number; revenue: number; rawCost: number; packingCost: number; profit: number; marginPct: number
  clients: SkuProfitClientRow[]
}
export interface SkuProfitTotals extends SkuProfitShipped { units: number; revenue: number; rawCost: number; packingCost: number; profit: number; marginPct: number }
export interface SkuProfitClientOption { clientGstin: string; clientName: string; clientShortName: string | null }
export interface SkuProfitUnshipped { clientSku: string; productLabel: string; packSizeGrams: number; orderedUnits: number }
// Profit grouped by the Task Planner family each product is planned in; sums to the report totals.
export interface SkuProfitCategory { category: string; units: number; revenue: number; rawCost: number; packingCost: number; profit: number; marginPct: number; skuCount: number }
export interface SkuProfitReport {
  basis: SkuProfitBasis
  range: string; from: string; to: string
  skus: SkuProfitRow[]; categories?: SkuProfitCategory[]; totals: SkuProfitTotals; costGapFlags: CostGapFlag[]; costWarnings: CostWarning[]
  clients: SkuProfitClientOption[]
  orderedNotShipped?: SkuProfitUnshipped[]
}
export const fetchSkuProfit = (range: string, from?: string, to?: string, clientGstin?: string, basis: SkuProfitBasis = 'dispatched') => {
  const q = new URLSearchParams({ range, basis })
  if (range === 'custom' && from && to) { q.set('from', from); q.set('to', to) }
  if (clientGstin) q.set('clientGstin', clientGstin)
  return apiGet<SkuProfitReport>(`/reports/sku-profit?${q.toString()}`)
}
