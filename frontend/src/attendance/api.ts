import { apiGet, apiPost } from '../api/client'

export type Verdict = 'inside' | 'outside' | 'unknown'
export type PunchType = 'in' | 'out'

export interface Punch {
  _id: string
  type: PunchType
  at: string
  verdict: Verdict
  distanceM: number | null
  accuracyM: number | null
  source: 'self' | 'supervisor' | 'system'
  note: string
}

export interface TodayState {
  state: PunchType
  lastPunch: Punch | null
  today: string
  todayPunches: Punch[]
  workedMinutes: number
  // An open punch-in old enough to be a forgotten punch-out rather than an ongoing shift.
  // Server-computed against the worker's own stipulated hours — see openSessionStaleAfterMs.
  staleOpenSession: boolean
  openSince: string | null
  // Whether the org runs attendance at all — distinct from `fence.configured`, which only says a
  // geofence centre is set. The punch-in nudge uses this to stay away entirely in an org that
  // hasn't switched attendance on.
  enabled: boolean
  fence: { configured: boolean; radiusM: number }
  // Work-from-home is a MONTHLY-employee concept: a daily wager is paid for days present, and a day
  // worked from home with no punches is a punch correction for them, not a separate category.
  wageType: 'daily' | 'monthly'
  /** How many days back a WFH claim may reach. Org config — see Organization.settings.leave. */
  wfhBackdateDays: number
  /** Whether the org runs leave balances at all. Applying for leave means choosing WHICH balance
   *  the day comes out of, so the affordance stays hidden where there is no balance to draw on. */
  leaveTracking: boolean
}

export interface DayException { code: string; detail: string }

// What a day is WORTH for pay — distinct from `status`, which is only what the punches say. Most
// days needing a decision have no punches behind them at all. `null` means nobody has decided yet,
// which is exactly the daily supervisor queue.
// No half-day: a day is worked or it isn't. Part of a day off is approved leave. Each extra option
// is another decision the supervisor makes every morning, and the daily queue works because it's fast.
export type Disposition =
  | 'present' | 'wfh' | 'weekly_off' | 'holiday' | 'approved_leave' | 'unauthorised_leave'

export type UnauthorisedReason = 'unwell' | 'family_emergency' | 'personal_leave' | 'no_intimation'

// ── what a day is CALLED ─────────────────────────────────────────────────────
//
// The portal says PAID and UNPAID. It never says "authorised" (Shobhit, 2026-08-28): whether an
// absence was cleared in advance is governed internally — it is still recorded, in
// `unauthorisedReason` — and what HR needs off a glance is whether the day costs the mill money.
//
// The STORED enum values deliberately do not change. Renaming `approved_leave` /
// `unauthorised_leave` would mean migrating every AttendanceDay and rewriting the frozen
// PayrollMonth line snapshots that exist precisely so a closed month can be reconstructed — all to
// change words on a screen. So the rename lives here, at the render boundary, and nowhere else.
//
// The label depends on WAGE TYPE, because the same stored day is worth different things to
// different people.
//
// UPDATED 2026-09-08. `approved_leave` now EARNS a daily worker a full day (Shobhit, 2026-09-07:
// "for a daily wage worker there are only 2 concepts — paid leave and unpaid leave"), so both models
// call it "Paid leave" and the split is no longer wage-dependent for that key. It briefly was not:
// this map still read "Leave — unpaid" the morning after the pay rule shipped, which is precisely
// the failure the paragraph below was written to prevent — the screen stating the opposite of what
// the payslip does. `unauthorised_leave` stays wage-dependent: for a monthly employee it is docked
// past their grace allowance, for a daily one the day is simply not earned.
export type LabelWageType = 'daily' | 'monthly'

const MONTHLY_LABELS: Record<Disposition, string> = {
  present: 'Present',
  // A worked day with no punches behind it. Payable exactly like Present — it is not a kind of
  // leave and draws on no balance.
  wfh: 'Work from home',
  weekly_off: 'Weekly off',
  holiday: 'Holiday',
  approved_leave: 'Paid leave',
  unauthorised_leave: 'Unpaid leave',
}

const DAILY_LABELS: Record<Disposition, string> = {
  ...MONTHLY_LABELS,
  unauthorised_leave: 'Absent — unpaid',
}

const MONTHLY_ABBR: Record<Disposition, string> = {
  present: 'P',
  wfh: 'W',
  weekly_off: '·',
  holiday: 'H',
  approved_leave: 'PL',
  unauthorised_leave: 'UL',
}

const DAILY_ABBR: Record<Disposition, string> = {
  ...MONTHLY_ABBR,
  unauthorised_leave: 'A',
}

// `wageType` defaults to 'monthly' throughout — the same default the backend applies for an unset
// `User.wageType` (services/wages.ts resolveWageType), and the right one for a screen with no single
// worker in view (a whole-column bulk action spans a mixed roster). It is the larger group, and the
// one for which the paid/unpaid split carries real pay meaning.
export const dispositionLabel = (d: Disposition, wageType: LabelWageType = 'monthly'): string =>
  (wageType === 'daily' ? DAILY_LABELS : MONTHLY_LABELS)[d]

/** The one- or two-letter grid cell. `unset` is not a disposition — it is the absence of one, which
 *  is the whole point of the month grid — so it is accepted here rather than forcing every caller
 *  to special-case it. */
export const dispositionAbbr = (d: Disposition | 'unset', wageType: LabelWageType = 'monthly'): string =>
  d === 'unset' ? '?' : (wageType === 'daily' ? DAILY_ABBR : MONTHLY_ABBR)[d]

/** Legend order for the month grid. An explicit list because the labels are now functions, and
 *  because `Object.keys` order is not something a legend should depend on. */
export const DISPOSITION_KEYS: Disposition[] =
  ['present', 'wfh', 'weekly_off', 'holiday', 'approved_leave', 'unauthorised_leave']

/** The dispositions whose LABEL differs between the two wage types — so a screen showing a mixed
 *  roster knows exactly which legend entries it has to render twice, instead of duplicating the
 *  whole legend. */
export const WAGE_DEPENDENT_KEYS: Disposition[] = ['unauthorised_leave']

/** Dispositions a given wage type can actually be given.
 *
 *  A DAILY worker has no holidays — a holiday is an ordinary working day for them (Shobhit,
 *  2026-09-07). Offering `holiday` on their picker offers a silent ZERO-PAY day: it is neither
 *  `present` nor `approved_leave`, so it earns nothing, while the date still counts in their
 *  working-day denominator. Their real choices are Present, Paid leave, Unpaid leave, Weekly off,
 *  and the optional note carries anything else worth recording (e.g. that the mill was shut).
 *  Nor work from home: that is a monthly-employee day (the server refuses it with wfh_monthly_only). */
export const dispositionAllowed = (d: Disposition, wageType: LabelWageType): boolean =>
  !(wageType === 'daily' && (d === 'holiday' || d === 'wfh'))

// Recorded for pattern-spotting only. Every reason deducts identically — "unauthorised" means the
// absence wasn't cleared in advance, not that there was no good cause.
export const REASON_LABELS: Record<UnauthorisedReason, string> = {
  unwell: 'Unwell',
  family_emergency: 'Family emergency',
  personal_leave: 'Personal leave',
  no_intimation: 'Absent without intimation',
}

export interface AttendanceDay {
  _id: string
  userId: string
  userName: string
  date: string
  firstInAt: string | null
  lastOutAt: string | null
  workedMinutes: number
  otMinutes: number
  // Overtime mirrors attendance: 'auto' is what the punches derived, 'human' is what somebody typed
  // in (and a recompute may never overwrite). Neither is paid until an approver approves it.
  otSource: 'auto' | 'human'
  otStatus: OtStatus
  otApprovedMinutes: number
  otSendBackReason: string
  status: 'present' | 'absent' | 'half_day' | 'irregular'
  exceptions: DayException[]
  reviewState: 'clean' | 'open' | 'resolved'
  resolution: { action: string; note: string; byName: string; at: string } | null
  history: { event: string; byName: string; at: string; note: string }[]
  disposition: Disposition | null
  unauthorisedReason: UnauthorisedReason | null
  // Which balance a paid-leave day came out of. Null on a day recorded before leave balances
  // existed (it debits nothing), and on any day for a daily wager.
  leaveType: LeaveType | null
  // Null unless somebody has claimed this day as work-from-home.
  wfhRequest: WfhRequest | null
  // Null unless somebody has applied for this day as leave.
  leaveRequest: LeaveRequest | null
  dispositionSource: 'auto' | 'human'
  dispositionNote: string
  dispositionByName: string
  dispositionAt: string | null
}

// The overtime approval states (backend services/otApproval.ts). 'pending' and 'sent_back' are both
// UNSETTLED and both block month close; only 'approved' minutes are ever paid.
export type OtStatus = 'none' | 'pending' | 'sent_back' | 'approved' | 'rejected'

export const OT_STATUS_LABELS: Record<OtStatus, string> = {
  none: 'No overtime',
  pending: 'Awaiting approval',
  sent_back: 'Sent back for correction',
  approved: 'Approved',
  rejected: 'Rejected',
}

export interface Worker { userId: string; name: string; roles: string[] }

export const fetchToday = () => apiGet<TodayState>('/attendance/me/today')

export const punch = (type: PunchType, geo: { lat?: number; lng?: number; accuracyM?: number }) =>
  apiPost<{ punch: Punch; deduped?: boolean }>('/attendance/punch', { type, ...geo })

export const fetchReview = (state = 'open', f: { from?: string; to?: string; userId?: string } = {}) => {
  const qs = new URLSearchParams({ state })
  for (const [k, v] of Object.entries(f)) if (v) qs.set(k, v)
  return apiGet<{ days: AttendanceDay[] }>(`/attendance/review?${qs}`)
}

export const resolveDay = (
  id: string,
  body: { action: 'accepted' | 'corrected' | 'marked_absent'; note?: string; correctedInAt?: string; correctedOutAt?: string },
) => apiPost<{ day: AttendanceDay }>(`/attendance/review/${id}/resolve`, body)

export const fetchWorkers = () => apiGet<{ workers: Worker[] }>('/attendance/workers')

// The daily queue. The GET materializes missing days server-side before answering, so simply
// opening this page reconstructs any day a restart would otherwise have skipped.
/** A queue day carries the worker's pay model, which /review does not — the queue is where the
 *  disposition CHOICES are offered, and what those choices are called depends on how the worker is
 *  paid (dispositionLabel above). Kept off the shared AttendanceDay so no screen can read a field
 *  its endpoint never sends. */
export type QueueDay = AttendanceDay & { wageType: LabelWageType }

export const fetchQueue = () =>
  apiGet<{
    days: QueueDay[]
    today: string
    /** Whether paid leave draws on a balance in this org. Known before the supervisor taps, so the
     *  card can ask WHICH balance instead of being rejected after the fact. */
    leaveTracking: boolean
    oldest: string | null
  }>('/attendance/queue')

export const setDisposition = (
  id: string,
  body: {
    disposition: Disposition
    unauthorisedReason?: UnauthorisedReason
    /** Required for a monthly employee's paid leave once the org runs leave balances — the server
     *  answers `leave_type_required` if it is missing. */
    leaveType?: LeaveType
    note?: string
  },
) => apiPost<{ day: AttendanceDay }>(`/attendance/day/${id}/disposition`, body)

// Record or adjust a day's overtime BY HAND — including on a day with no punches, where the minutes
// are simply typed in. Marking is not approving: whatever is recorded here goes to the approvers
// (plant/ops manager) as `pending` and is not paid until they sign it off. `minutes: 0` clears it.
export const markOvertime = (id: string, body: { minutes: number; note?: string }) =>
  apiPost<{ day: AttendanceDay }>(`/attendance/day/${id}/ot`, body)

export const markAttendance = (body: { userId: string; inAt: string; outAt?: string; note?: string }) =>
  apiPost<{ ok: true }>('/attendance/mark', body)

// Ask the browser for a fix, and NEVER let the answer stop a punch. Every failure path —
// permission denied, no signal, a device that hangs — resolves to null, and the punch goes
// through with no coordinates and gets classified 'unknown' server-side. A worker standing at the
// gate must always be able to mark themselves in (design decision 1).
export function getPositionSafe(timeoutMs = 8000): Promise<GeolocationPosition | null> {
  if (typeof navigator === 'undefined' || !navigator.geolocation) return Promise.resolve(null)
  return new Promise(resolve => {
    let settled = false
    const done = (v: GeolocationPosition | null) => { if (!settled) { settled = true; resolve(v) } }
    // Our own timer as well as the API's: some Android browsers never fire either callback when
    // location services are off at the OS level, which would otherwise hang the button forever.
    const timer = setTimeout(() => done(null), timeoutMs)
    navigator.geolocation.getCurrentPosition(
      pos => { clearTimeout(timer); done(pos) },
      () => { clearTimeout(timer); done(null) },
      { enableHighAccuracy: true, timeout: timeoutMs, maximumAge: 30_000 },
    )
  })
}

// A refused punch comes back 403 with the distance attached, so the worker can be told "you are
// 412 m away" rather than a bare denial. apiErrorMessage only surfaces the code, so parse the body.
export function punchRefusal(e: unknown): { reason: 'outside_fence' | 'location_required'; distanceM: number | null; radiusM: number | null } | null {
  const raw = e instanceof Error ? e.message : String(e)
  try {
    const p = JSON.parse(raw)
    if (p?.error === 'outside_fence' || p?.error === 'location_required') {
      return { reason: p.error, distanceM: p.distanceM ?? null, radiusM: p.radiusM ?? null }
    }
  } catch { /* not a JSON error body — fall through */ }
  return null
}

export const fmtTime = (iso: string) =>
  new Date(iso).toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit', hour12: true })

export const fmtDuration = (mins: number) => {
  if (!mins || mins <= 0) return '0h 00m'
  return `${Math.floor(mins / 60)}h ${String(mins % 60).padStart(2, '0')}m`
}

export const EXCEPTION_LABELS: Record<string, string> = {
  missing_out: 'No punch out',
  out_without_in: 'Punch out with no punch in',
  geo_outside: 'Marked away from the mill',
  geo_unknown: 'Location unavailable',
  late_in: 'Late arrival',
}


// ── leave types and work-from-home ───────────────────────────────────────────

// Mirrors backend services/leave.ts LEAVE_TYPES, which is the list. Adding a type here plus a
// label is the whole frontend cost — every screen loops over LEAVE_TYPES rather than naming them.
export type LeaveType = 'casual' | 'annual' | 'sick'

export const LEAVE_TYPES: LeaveType[] = ['casual', 'annual', 'sick']

export const LEAVE_TYPE_LABELS: Record<LeaveType, string> = {
  casual: 'Casual',
  annual: 'Annual',
  sick: 'Sick',
}

// A pending request is NOT a decision: the day stays undecided and stays in the confirm queue until
// somebody acts on it, and it blocks month close so it can never be silently forfeited or silently
// paid. Only approval makes the day payable. Mirrors AttendanceDay.wfhRequest.
export interface WfhRequest {
  state: 'pending' | 'approved' | 'rejected'
  reason: string
  submittedByName: string
  submittedAt: string | null
  byName: string
  at: string | null
  note: string
}

/** The worker claims one of their OWN days. There is no userId — see the route. */
export const requestWfh = (date: string, reason?: string) =>
  apiPost<{ day: AttendanceDay }>('/attendance/wfh', { date, reason })

export const fetchMyWfh = () => apiGet<{ days: AttendanceDay[] }>('/attendance/wfh/mine')

export const fetchWfhQueue = () => apiGet<{ days: AttendanceDay[] }>('/attendance/wfh')

export const decideWfh = (id: string, action: 'approved' | 'rejected', note?: string) =>
  apiPost<{ day: AttendanceDay }>(`/attendance/wfh/${id}/decide`, { action, note })

// ── leave applications ───────────────────────────────────────────────────────
//
// The worker asks for days off and says which balance they come from; the plant manager (or HR)
// decides. Same shape as a WFH claim — a request is not a decision — with two differences: the
// WORKER picks the leave type, and one application can span several days and is decided as one
// thing (`groupId`). See backend models/AttendanceDay.ts leaveRequest.

export interface LeaveRequest {
  state: 'pending' | 'approved' | 'rejected' | 'withdrawn'
  /** Which balance the worker asked for it to come out of. */
  type: LeaveType | null
  reason: string
  /** Shared by every day of one application — what a decision is applied to. */
  groupId: string
  submittedByName: string
  submittedAt: string | null
  byName: string
  at: string | null
  note: string
}

/** A day carrying a leave request, which is how both the worker's list and the approver's queue
 *  arrive. Grouped into applications for display with `groupApplications` below. */
export type LeaveRequestDay = AttendanceDay & { leaveRequest: LeaveRequest }

export interface LeaveApplication {
  groupId: string
  userId: string
  userName: string
  type: LeaveType | null
  state: LeaveRequest['state']
  reason: string
  note: string
  byName: string
  dates: string[]
}

/** One application per groupId, days in order. Rows arrive per DAY because a debit is per day
 *  (backend LeaveLedger.dayId), but nobody reads leave a day at a time — "Mon to Wed, casual" is
 *  the unit a worker asked for and the unit an approver decides. */
export function groupApplications(days: LeaveRequestDay[]): LeaveApplication[] {
  const by = new Map<string, LeaveApplication>()
  for (const d of days) {
    const r = d.leaveRequest
    const g = by.get(r.groupId)
    if (g) { g.dates.push(d.date); continue }
    by.set(r.groupId, {
      groupId: r.groupId, userId: d.userId, userName: d.userName,
      type: r.type, state: r.state, reason: r.reason, note: r.note, byName: r.byName,
      dates: [d.date],
    })
  }
  return [...by.values()].map(a => ({ ...a, dates: [...a.dates].sort() }))
}

/** "3 Oct" or "3–5 Oct" — a stretch of leave reads as one thing. */
export function fmtDateSpan(dates: string[]): string {
  if (!dates.length) return ''
  const fmt = (d: string, withMonth = true) => new Date(`${d}T00:00:00Z`).toLocaleDateString('en-IN', {
    day: 'numeric', ...(withMonth ? { month: 'short' as const } : {}), timeZone: 'UTC',
  })
  if (dates.length === 1) return fmt(dates[0])
  const [a, b] = [dates[0], dates[dates.length - 1]]
  return `${fmt(a, a.slice(0, 7) !== b.slice(0, 7))} – ${fmt(b)}`
}

/** The worker applies for their OWN days. No userId — see the route. `to` defaults to `from`. */
export const requestLeave = (body: { from: string; to?: string; leaveType: LeaveType; reason?: string }) =>
  apiPost<{ groupId: string; days: LeaveRequestDay[]; skipped: string[] }>('/attendance/leave-request', body)

export const fetchMyLeaveRequests = () =>
  apiGet<{ days: LeaveRequestDay[] }>('/attendance/leave-request/mine')

/** The queue is visible to every attendance role; `canApprove` says whether THIS caller may decide
 *  it (backend services/roles.ts LEAVE_APPROVAL_ROLES). Balances ride along so the approver sees
 *  what the application would leave behind — a warning, never a gate. */
export const fetchLeaveQueue = () =>
  apiGet<{
    canApprove: boolean
    days: LeaveRequestDay[]
    balances: Record<string, LeaveBalance>
  }>('/attendance/leave-request')

export const decideLeave = (groupId: string, action: 'approved' | 'rejected', note?: string) =>
  apiPost<{ days: LeaveRequestDay[] }>(`/attendance/leave-request/${groupId}/decide`, { action, note })

export const withdrawLeave = (groupId: string) =>
  apiPost<{ days: LeaveRequestDay[] }>(`/attendance/leave-request/${groupId}/withdraw`, {})

/** Days available, per type — keyed, so a new leave type needs no change here or in any consumer. */
export type LeaveBalance = Record<LeaveType, number>

/** Balances carry halves (a pro-rata joining month accrues in half days), so 1 renders as "1" and
 *  1.5 as "1.5" rather than everything carrying a pointless decimal. */
export const fmtLeaveDays = (n: number) => (Number.isInteger(n) ? String(n) : n.toFixed(1))

/** Does this worker have anything at all recorded? A worker with every balance at zero is one the
 *  org has not started accruing for, and showing them three zeroes says less than showing nothing. */
export const hasAnyLeave = (b: LeaveBalance) => LEAVE_TYPES.some(t => (b[t] ?? 0) !== 0)

/** The caller's OWN leave balance. Self-only, like My Wage — the endpoint takes no userId and reads
 *  the caller's token. Opening it also brings accrual up to date (backend services/leave.ts). */
export const fetchMyLeave = () => apiGet<{ balance: LeaveBalance }>('/hr/leave/me')
