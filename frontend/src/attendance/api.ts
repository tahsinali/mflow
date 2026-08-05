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
  fence: { configured: boolean; radiusM: number }
}

export interface DayException { code: string; detail: string }

export interface AttendanceDay {
  _id: string
  userId: string
  userName: string
  date: string
  firstInAt: string | null
  lastOutAt: string | null
  workedMinutes: number
  otMinutes: number
  status: 'present' | 'absent' | 'half_day' | 'irregular'
  exceptions: DayException[]
  reviewState: 'clean' | 'open' | 'resolved'
  resolution: { action: string; note: string; byName: string; at: string } | null
  history: { event: string; byName: string; at: string; note: string }[]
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
