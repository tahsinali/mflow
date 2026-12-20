import { apiGet, apiPost, apiPatch } from '../api/client'

export interface CashflowWeek { weekStart: string; in: number; out: number; net: number; running: number }
export interface Cashflow {
  openingBalance: number
  currentBalance: number            // openingBalance − expenseSpentSinceAnchor
  expenseSpentSinceAnchor: number   // business expenses logged after the anchor date
  asOf: string
  overdue: { in: number; out: number }
  committed: number
  weeks: CashflowWeek[]
  totals: { arOutstanding: number; apDue: number }
}
export interface AccountEntryRow {
  _id: string
  type: 'receivable' | 'payable'
  party?: { gstin?: string; name?: string }
  source?: { kind: string; ref?: string }
  amount: number
  expectedAmount?: number   // open receivables: what should still come in (GRN value less TDS, credit notes, payments); credits are 0 — already inside their invoice
  issuedAt?: string
  dueDate?: string          // open receivables: when the money is expected (the client's actual payment days, if set)
  agreedDueDate?: string    // set only when dueDate is such an expected date: the date by the agreed terms
  termsDays?: number
  status: 'committed' | 'open' | 'settled' | 'cancelled'
  // Receivables only: joined-in dispatch context from the source challan (date, qty, customer POs), or for an invoice
  // imported from the old sheet its invoice no., PO and dispatch date (dispatchDateAssumed ⇒ the invoice date).
  dispatch?: { dispatchedAt: string | null; dispatchDateAssumed?: boolean; invoiceNo?: string | null; poNumbers: string[]; units: number; cartons: number; weightKg: number }
  // credit_note only: the bill the client's deduction landed on (spec D7).
  appliesTo?: { invoiceNo?: string | null; challanId?: string | null }
  note?: string
}

export const fetchCashflow = (weeks = 8) => apiGet<Cashflow>(`/accounts/cashflow?weeks=${weeks}`)
export const fetchReceivables = () => apiGet<{ entries: AccountEntryRow[] }>('/accounts/receivables')
export const fetchPayables = () => apiGet<{ entries: AccountEntryRow[] }>('/accounts/payables')
export const settleEntry = (id: string) => apiPost(`/accounts/${id}/settle`)
export const unsettleEntry = (id: string) => apiPost(`/accounts/${id}/unsettle`)
export const setOpeningBalance = (cashOnHand: number, asOf?: string) => apiPatch('/accounts/opening-balance', { cashOnHand, asOf })
