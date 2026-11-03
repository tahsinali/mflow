import { apiGet, apiPost, apiPatch, apiPostLong } from '../api/client'

export interface ResolvedLine {
  index: number; date: string | null; description: string; counterparty: string | null
  direction: 'in' | 'out'; amount: number; sourceCategory: string | null
  categoryKey: string | null; categoryLabel: string | null; referenceNo: string | null
}
export interface ResolveResult {
  fileHash: string; fileUrl: string | null; month: string | null; accountLabel: string | null
  openingBalance: number | null; closingBalance: number | null; lines: ResolvedLine[]
  // Labels the user had tagged locally that don't map to any category in the MFlow chart.
  unrecognizedCategories: string[]
  // True when this parse was served from the cache (identical re-upload) — no AI call was made.
  cached?: boolean
}
// Days with rows + running-balance breaks (break = transactions provably missing before that day).
export interface MonthCoverage {
  days: Record<string, number>; firstDay: string | null; lastDay: string | null
  breaks: { day: string; after: string | null; expected: number; found: number }[]
  balanceChecked: boolean
}
export interface MonthAggregate {
  month: string
  accounts: { id: string; accountLabel: string; openingBalance: number; closingBalance: number; lineCount: number; coverage?: MonthCoverage }[]
  byCategory: { in: Record<string, { label: string; amount: number }>; out: Record<string, { label: string; amount: number }> }
  untagged: { in: { count: number; amount: number }; out: { count: number; amount: number } }
  inSum: number; outSum: number; bankNet: number; mflowNet: number; delta: number; match: boolean; closingSum: number
}

// A committed statement's stored transaction rows (GET /bank-statements/:id). Read-only view so a
// user can see the data they uploaded + tagged after they've navigated away or committed.
export interface CommittedLine {
  date: string | null; description: string; counterparty: string | null
  direction: 'in' | 'out'; amount: number
  categoryKey: string | null; categoryLabel: string | null; isTransfer: boolean; source: 'parsed' | 'manual'
  referenceNo: string | null
}
export interface CommittedStatement {
  _id: string; month: string; accountLabel: string
  openingBalance: number; closingBalance: number; lines: CommittedLine[]
}

export interface BankStatementCategory { key: string; label: string; isTransfer?: boolean }

export const fetchCategories = () =>
  apiGet<{ income: BankStatementCategory[]; expense: BankStatementCategory[] }>('/bank-statements/categories')
// Declared bank accounts (active) for the upload dropdown.
export const fetchBankAccounts = () =>
  apiGet<{ accounts: { label: string }[] }>('/bank-statements/accounts')
// The parse runs the statement through Claude (~60–120s for a full month), so it goes direct to
// Cloud Run via apiPostLong — the same-origin path would be killed by Firebase Hosting's 60s cap.
export const resolveStatement = (dataBase64: string, mediaType: string, fileUrl?: string | null) =>
  apiPostLong<ResolveResult>('/bank-statements/resolve', { dataBase64, mediaType, fileUrl })
// No "month" in the request — the server files each line under its OWN transaction date, which can
// split one upload across several months (returned in `statements`).
// A file ADDS to each month it touches: it replaces only the days it covers, so weekly pieces build up the month.
// `kept`: transactions already in the month (outside this file's dates) that stay.
export const commitStatement = (body: { fileHash: string; accountLabel: string; lines: { index: number; categoryKey: string }[] }) =>
  apiPost<{ ok: boolean; statements: { id: string; month: string; lineCount: number; added?: number; kept?: number }[] }>('/bank-statements/commit', body)
export const fetchMonthAggregate = (month: string) => apiGet<MonthAggregate>(`/bank-statements?month=${month}`)
export const fetchStatement = (id: string) => apiGet<{ statement: CommittedStatement }>(`/bank-statements/${id}`)
export const retagStatement = (id: string, lines: { index: number; categoryKey: string }[]) =>
  apiPatch(`/bank-statements/${id}/lines`, { lines })
// Correct a committed statement's opening/closing balance (e.g. parser missed the opening balance).
export const updateBalances = (id: string, openingBalance: number, closingBalance: number) =>
  apiPatch<{ ok: boolean; openingBalance: number; closingBalance: number }>(`/bank-statements/${id}/balances`, { openingBalance, closingBalance })
export const runHandshake = (month: string) => apiPost<{ ok: boolean; cashOnHand: number; asOf: string }>(`/bank-statements/handshake?month=${month}`)
export const exportUrl = (month: string, kind: 'summary' | 'ledger', format: 'pdf' | 'csv') =>
  `/bank-statements/export?month=${month}&kind=${kind}&format=${format}`
