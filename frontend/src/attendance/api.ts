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
}

export interface DayException { code: string; detail: string }

// What a day is WORTH for pay — distinct from `status`, which is only what the punches say. Most
// days needing a decision have no punches behind them at all. `null` means nobody has decided yet,
// which is exactly the daily supervisor queue.
// No half-day: a day is worked or it isn't. Part of a day off is approved leave. Each extra option
// is another decision the supervisor makes every morning, and the daily queue works because it's fast.
export type Disposition =
  | 'present' | 'weekly_off' | 'holiday' | 'approved_leave' | 'unauthorised_leave'

export type UnauthorisedReason = 'unwell' | 'family_emergency' | 'personal_leave' | 'no_intimation'

export const DISPOSITION_LABELS: Record<Disposition, string> = {
  present: 'Present',
  weekly_off: 'Weekly off',
  holiday: 'Holiday',
  approved_leave: 'Approved leave',
  unauthorised_leave: 'Unauthorised leave',
}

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

export const fetchReview = (state = 'open') =>
  apiGet<{ days: AttendanceDay[] }>(`/attendance/review?state=${encodeURIComponent(state)}`)

export const resolveDay = (
  id: string,
  body: { action: 'accepted' | 'corrected' | 'marked_absent'; note?: string; correctedInAt?: string; correctedOutAt?: string },
) => apiPost<{ day: AttendanceDay }>(`/attendance/review/${id}/resolve`, body)

export const fetchWorkers = () => apiGet<{ workers: Worker[] }>('/attendance/workers')

// The daily queue. The GET materializes missing days server-side before answering, so simply
// opening this page reconstructs any day a restart would otherwise have skipped.
export const fetchQueue = () =>
  apiGet<{ days: AttendanceDay[]; today: string; oldest: string | null }>('/attendance/queue')

export const setDisposition = (
  id: string,
  body: { disposition: Disposition; unauthorisedReason?: UnauthorisedReason; note?: string },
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
