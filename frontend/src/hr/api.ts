import { apiGet, apiPatch, apiPut, apiPost } from '../api/client'

// Employee-master API — the Employees page (plant-manager gated). Bank details never appear in the
// list response by design (backend/src/models/User.ts `bank.*` is `select: false`); they're only
// readable one employee at a time via GET /:id/profile, for the edit form.

export type WageType = 'daily' | 'hourly' | 'monthly'

// Row shape returned by GET /users — a superset (email, login code, etc.) that this page only reads
// the employee-relevant fields from.
export interface EmployeeRow {
  id: string
  firebaseUid: string
  displayName: string
  roles: string[]
  phone: string
  wageType: WageType | null
  joinedOn: string | null
  leftOn: string | null
  isActive: boolean
}

export interface EmployeeProfile {
  id: string
  phone: string
  address: string
  wageType: WageType | null
  joinedOn: string | null
  leftOn: string | null
  bank: { accountNumber: string; ifsc: string; holderName: string }
}

export const fetchEmployees = () => apiGet<EmployeeRow[]>('/users')
export const fetchEmployeeProfile = (id: string) => apiGet<EmployeeProfile>(`/users/${id}/profile`)

export const updateEmployeeProfile = (id: string, patch: {
  phone?: string | null
  address?: string | null
  wageType?: WageType | null
  bank?: { accountNumber?: string; ifsc?: string; holderName?: string } | null
}) => apiPatch<{ ok: boolean }>(`/users/${id}/profile`, patch)

export const updateEmployment = (id: string, patch: { joinedOn?: string | null; leftOn?: string | null }) =>
  apiPatch<{ ok: boolean; joinedOn: string | null; leftOn: string | null }>(`/users/${id}/employment`, patch)

// ── holiday calendar ─────────────────────────────────────────────────────────
//
// HR owns the mill's calendar, so HR enters it. This is the only editor — the bare-date list that
// used to live in System Admin is gone (backend routes/holidays.ts).
//
// A holiday is a PAY INPUT: every date here is subtracted from every worker's working days for the
// month, which is the denominator of their day rate. Adding one reprices an open month for
// everybody. The server refuses an edit that would move a date in an already-CLOSED month, because
// the payout for that month is frozen — that comes back as a 409 `month_closed`.
export interface Holiday {
  date: string    // ISO 'yyyy-mm-dd'
  label: string   // may be blank — a migrated row has no name until HR types one
}

export const fetchHolidays = () => apiGet<{ holidays: Holiday[] }>('/hr/holidays')

/** Replaces the WHOLE calendar. The grid is edited then saved, and a date is its own identity — it
 *  is what changes when a typo is fixed — so there is no per-row patch to make. */
export const saveHolidays = (holidays: Holiday[]) =>
  apiPut<{ holidays: Holiday[] }>('/hr/holidays', { holidays })


// ── leave balances ───────────────────────────────────────────────────────────
//
// Casual and annual leave, MONTHLY employees only — a daily wager earns per day present, so leave
// of any kind already pays them nothing and a balance would price nothing. The roster endpoint also
// drives accrual: opening this page credits every month that has completed since the last visit
// (backend services/leave.ts explains why that runs on read rather than on a timer).
export type LeaveKind = 'accrual' | 'debit' | 'opening' | 'adjustment' | 'lapse'

export interface LeaveBalance { casual: number; annual: number }

export interface LeaveWorker {
  userId: string
  userName: string
  joinedOn: string
  leftOn: string | null
  balance: LeaveBalance
}

export interface LeavePolicy {
  casualPerMonth: number
  annualPerMonth: number
  accrualFrom?: string
  wfhBackdateDays: number
}

export interface LeaveRoster {
  policy: LeavePolicy
  /** Rates are set but no accrual start month is — so nothing is being credited at all. */
  accrualUnconfigured: boolean
  workers: LeaveWorker[]
}

export interface LeaveEntry {
  _id: string
  type: 'casual' | 'annual'
  kind: LeaveKind
  days: number
  month: string
  date: string | null
  note: string
  at: string
}

export const fetchLeaveRoster = () => apiGet<LeaveRoster>('/hr/leave')

export const fetchLeaveLedger = (userId: string) =>
  apiGet<{ balance: LeaveBalance; entries: LeaveEntry[] }>(`/hr/leave/${userId}`)

/** The two things HR types by hand. Accruals and debits are owned by the server. */
export const postLeaveEntry = (userId: string, body: {
  type: 'casual' | 'annual'
  kind: 'opening' | 'adjustment'
  days: number
  note?: string
}) => apiPost<{ balance: LeaveBalance }>(`/hr/leave/${userId}/entry`, body)
