import { apiGet, apiPatch, apiPost } from '../api/client'
import type { Disposition, UnauthorisedReason, OtStatus, LeaveType } from '../attendance/api'

// Payroll — the ops-manager surface. The supervisor's daily queue lives in ../attendance; this is
// the monthly review, overtime approval, and the payout that freezes it all.

export interface GridCell {
  _id: string
  date: string
  disposition: Disposition | null
  unauthorisedReason: UnauthorisedReason | null
  dispositionSource: 'auto' | 'human'
  dispositionByName: string
  status: 'present' | 'absent' | 'half_day' | 'irregular'
  workedMinutes: number
  otMinutes: number
  otSource: 'auto' | 'human'
  otStatus: OtStatus
  otApprovedMinutes: number
  reviewState: 'clean' | 'open' | 'resolved'
}

export interface GridRow {
  userId: string
  userName: string
  // How this worker is PAID. Present so the grid can label their leave days truthfully — a daily
  // wager's leave pays nothing and must never read "Paid leave" (attendance/api.ts dispositionLabel).
  // Per row, not per screen: one grid holds a roster of mixed wage types.
  wageType: 'daily' | 'monthly'
  joinedOn: string | null
  leftOn: string | null
  cells: GridCell[]
  unresolved: number
  pendingOt: number
}

// Everything that stops a month being closed. Each is a real hole in the payout, not a warning.
export interface Blockers {
  unresolvedDays: number
  pendingOt: number
  openIrregularities: number
  /** Work-from-home claims nobody has decided. Blocks close, like pending overtime. */
  pendingWfh: number
  /** Leave applications nobody has decided. Blocks close for the same reason. */
  pendingLeave: number
  workersWithoutWage: string[]
  /** Warnings, NOT blockers — see backend services/payroll.ts OpenItems. A negative balance is
   *  allowed by design, and an unconfigured accrual start is a setup gap, not a hole in the payout. */
  negativeLeaveBalances: string[]
  leaveAccrualUnconfigured: boolean
}

export interface MonthGrid {
  month: string
  first: string
  last: string
  today: string
  dates: string[]
  /** Whether paid leave draws on a balance in this org (backend services/leave.ts
   *  leaveTrackingEnabled). False ⇒ paid leave is recorded with no type and costs no balance,
   *  exactly as it did before leave balances existed. */
  leaveTracking: boolean
  rows: GridRow[]
  blockers: Blockers
}

export interface PayrollLine {
  userId: string
  userName: string
  wageType: 'daily' | 'monthly'
  monthlyWage: number
  dailyRate?: number
  dailyHours: number
  /** This worker's own weekly off day (0=Sun), and the working days the month held for them —
   *  the month minus that day minus holidays. `workingDays` is the DENOMINATOR of the payout grid's
   *  `worked / possible` Days column and of `dailyRate`. Optional: a closed month frozen before
   *  2026-09 has neither, and a worker with no off day set has no working-day count at all. */
  weeklyOffDay?: number
  workingDays?: number
  /** The payout's Days DENOMINATOR — how many days this worker was expected this month.
   *
   *  NOT `workingDays` above: a MONTHLY employee's planned days are the org's absence divisor (a
   *  salaried month is a fixed length whatever the calendar holds), a DAILY wager's are their real
   *  per-worker working days. Both clipped to the employment window on a part-month line.
   *  Absent on a line frozen before 2026-09, and on an unpriceable one. */
  plannedDays?: number
  /** The payout's Days NUMERATOR — `plannedDays − unauthorisedDays`.
   *
   *  Days PAID, not days attended: approved leave and work-from-home are inside it because they are
   *  paid. So the gap between this and `plannedDays` is always exactly the Unpaid column, which is
   *  what lets the row be read left to right. */
  paidDays?: number
  /** Days credited, counted over that worker's WORKING days only — a day they turned up on their
   *  own weekly off is never in here (see offDayWorkedDays). */
  payableDays: number
  // Only meaningful when wageType === 'daily' — the present-day count that produced `earned`
  // (earned = dailyRate × presentDays). Unset for a monthly line. Working days only.
  presentDays?: number
  /** Working days approved as PAID leave — a daily worker earns a full day for these, same as a
   *  worked day. 0 for a monthly worker, whose salary already covers them. */
  paidLeaveDays?: number
  /** Days worked on a non-working day — their weekly off, or (monthly only) a holiday. Never counted
   *  as a day and never priced as one: the hours are overtime, already inside approvedOtMinutes. */
  offDayWorkedDays?: number
  offDayOtMinutes?: number
  unauthorisedDays: number
  approvedOtMinutes: number
  /** Unauthorised days absorbed before docking, and the days actually charged after it. Without
   *  both, a row showing 3 unpaid days beside a 1-day deduction looks like an arithmetic error. */
  absenceGraceDays?: number
  chargeableAbsenceDays?: number
  /** The Salary column: the full monthly figure, pro-rated only for a part month. The row reads
   *  `salary − deduction + otPay − advance = net`. */
  salary: number
  earned: number
  deduction: number
  otPay: number
  advanceRecovered: number
  netPayable: number
  partialMonth: boolean
  missingWage?: boolean
}

export interface Payout {
  month: string
  status: 'open' | 'closed'
  lines: PayrollLine[]
  policy: { absenceDivisor: number; otMultiplier: number; otThresholdMinutes: number }
  totals: { salary: number; earned: number; deduction: number; otPay: number; advanceRecovered: number; netPayable: number }
  blockers: Blockers | null
  canClose?: boolean
  outstanding: Record<string, number>
  /** What each worker's advance plans say to recover this month — pre-filled on the sheet. */
  due?: Record<string, number>
  closedByName?: string
  closedAt?: string
}

export interface OtDay {
  _id: string
  userId: string
  userName: string
  date: string
  otMinutes: number
  workedMinutes: number
  // First punch-in / last punch-out of the day. Null on a typed-in day with no punches.
  firstInAt: string | null
  lastOutAt: string | null
  // 'auto' — derived from the punches. 'human' — typed in by HR / a supervisor / a manager.
  // Both need approving; neither is paid on its own.
  otSource: 'auto' | 'human'
  otStatus: OtStatus
  sendBackReason: string
  submittedByName: string
  // Set when this caller is an approver but may not decide THIS day: a supervisor's own day, or one they marked.
  decideBlock: 'own_ot' | 'own_submission' | null
  decision: { action: string; minutes: number; note: string; byName: string; at: string } | null
}

export interface Advance {
  _id: string
  userId: string
  userName: string
  amount: number
  outstanding: number
  status: 'outstanding' | 'cleared' | 'written_off'
  paidOn: string
  paidVia: string
  note: string
  /** Recovery plan: equal parts over `installments` salary months from `startMonth`. No startMonth = an
   *  advance recorded before plans existed, recovered by hand at close. */
  installments: number
  startMonth: string | null
  schedule: { month: string; planned: number; recovered: number }[]
  dueThisMonth: number
  recoveries: { month: string; amount: number; at: string }[]
  history: { action: 'edited' | 'voided'; changes: string; byName: string; at: string }[]
}

export const fetchGrid = (month: string) => apiGet<MonthGrid>(`/payroll/${month}/grid`)

export const bulkDisposition = (
  month: string,
  body: {
    dates: string[]; userIds?: string[]; disposition: Disposition
    unauthorisedReason?: UnauthorisedReason
    leaveType?: LeaveType
    note?: string
  },
) => apiPost<{ updated: number }>(`/payroll/${month}/bulk-disposition`, body)

// `canApprove` is the server telling this screen whether the caller may DECIDE, as opposed to merely
// watch: marking overtime and approving it are deliberately different permissions. The server gate is
// the real one — this only decides which controls are worth rendering.
export const fetchOt = (month: string) =>
  apiGet<{ month: string; canApprove: boolean; days: OtDay[] }>(`/payroll/${month}/ot`)

// The decision half of the workflow. `send_back` is NOT terminal — it returns the day to whoever
// marked it, with a required reason, and keeps blocking month close.
export const decideOt = (
  id: string,
  body: { action: 'approve' | 'send_back' | 'reject'; minutes?: number; note?: string; reason?: string },
) => apiPost<{ ok: true; otStatus: OtStatus }>(`/payroll/ot/${id}`, body)

export const fetchPayout = (month: string) => apiGet<Payout>(`/payroll/${month}`)

export const closeMonth = (month: string, recoveries: { userId: string; amount: number }[]) =>
  apiPost<Payout>(`/payroll/${month}/close`, { recoveries })

export const reopenMonth = (month: string, note: string) =>
  apiPost<{ ok: true; advanceRecoveryReversed: number }>(`/payroll/${month}/reopen`, { note })

export const fetchAdvances = () => apiGet<{ advances: Advance[] }>('/payroll/advances/list')

export const addAdvance = (body: { userId: string; amount: number; paidOn: string; paidVia?: string; note?: string; installments?: number; startMonth?: string }) =>
  apiPost<{ _id: string; outstanding: number }>('/payroll/advances', body)
export const editAdvance = (id: string, body: Partial<{ userId: string; amount: number; paidOn: string; paidVia: string; note: string; installments: number; startMonth: string }>) =>
  apiPatch<{ ok: true; changed: boolean; outstanding?: number }>(`/payroll/advances/${id}`, body)
export const voidAdvance = (id: string, reason: string) => apiPost<{ ok: true }>(`/payroll/advances/${id}/void`, { reason })

export const rupees = (n: number) => `₹${Math.round(Number(n) || 0).toLocaleString('en-IN')}`

export const fmtHours = (mins: number) => `${Math.floor(mins / 60)}h ${String(Math.round(mins) % 60).padStart(2, '0')}m`

// Grid cell colours. Deliberately loud for the unresolved state: an undecided day is the one thing
// on this screen that has to be acted on.
export const CELL_STYLE: Record<string, string> = {
  present: 'bg-teal-100 text-teal-800',
  // Payable like present, but distinctly so — a reviewer scanning the grid should be able to see at
  // a glance which payable days had nobody on the floor.
  wfh: 'bg-teal-50 text-teal-600',
  weekly_off: 'bg-gray-100 text-gray-400',
  holiday: 'bg-blue-50 text-blue-500',
  approved_leave: 'bg-blue-100 text-blue-800',
  unauthorised_leave: 'bg-amber-200 text-amber-900',
  unset: 'bg-red-100 text-red-700 ring-1 ring-red-300',
}

// Cell letters live with the labels, in attendance/api.ts `dispositionAbbr` — they depend on the
// worker's wage type, so they can no longer be a flat record. CELL_STYLE above stays here and stays
// flat: colour keys off the STORED disposition and is the same whoever is being paid.

// ── my wage (the worker's own view) ──────────────────────────────────────────

export interface MyWageMonth {
  month: string
  earned: number
  deduction: number
  otPay: number
  otMinutes: number
  advanceRecovered: number
  netPayable: number
  payableDays: number
  unauthorisedDays: number
  paidOn: string | null
}

export interface MyWageCurrent {
  wageType: 'daily' | 'monthly'
  monthlyWage: number
  earned: number
  deduction: number
  approvedOtPay: number
  approvedOtMinutes: number
  pendingOtMinutes: number
  pendingOtPay: number
  advanceOutstanding: number
  /** This month's advance repayment per the recovery plans (no plan = the whole balance). */
  advanceDue?: number
  /** The month's working days for this worker and what one of them is worth — the SAME numbers the
   *  payout grid prices them on (`dailyRate = monthlyWage / workingDays`). Optional so a frontend
   *  deployed ahead of the backend degrades to the bare day count instead of rendering "/ undefined". */
  workingDays?: number
  dailyRate?: number
  /** Days worked on a week-off or holiday — paid as overtime, not counted in payableDays. */
  offDayWorkedDays?: number
  projectedEarned: number
  projectedTakeHome: number
  payableDays: number
  unauthorisedDays: number
  remainingWorkingDays: number
  partialMonth: boolean
}

export interface MyWage {
  month: string
  status: 'open' | 'closed'
  history: MyWageMonth[]
  // null when the caller has no wage row on file — they are not enrolled, which is a different
  // thing from earning nothing.
  current: MyWageCurrent | null
}

export const fetchMyWage = () => apiGet<MyWage>('/payroll/me/wage')

export const fmtMonth = (m: string) =>
  new Date(`${m}-01T00:00:00Z`).toLocaleDateString('en-IN', { month: 'long', year: 'numeric', timeZone: 'UTC' })

/**
 * The month the mill is currently in, 'YYYY-MM'. The default month for the attendance grid, the
 * payout sheet and the overtime queue.
 *
 * These three used to open on the month just ENDED, each with its own copy of a `lastMonth()`
 * helper doing `d.setDate(0)`. The reasoning was that a payout is a month-end job — but these
 * screens are opened all month long to check attendance, and landing on a finished month made the
 * current month's data look missing (Shobhit, 2026-09-25: "i would much rather see current
 * month"). Closing the previous month is now one click of the month picker, which is the rarer
 * action of the two.
 *
 * Asia/Kolkata, not the browser's zone: a payroll month is the MILL's month, and a laptop set to
 * another timezone must not change which month somebody is looking at on the 1st or the 31st.
 */
export const currentMonth = () =>
  new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }).slice(0, 7)
