import { useCallback, useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { Fingerprint, X, CheckCircle2, AlertCircle } from 'lucide-react'
import { useAuth } from '../auth/AuthContext'
import { apiErrorMessage } from '../api/client'
import { fetchToday, punch, getPositionSafe, punchRefusal, fmtTime, type TodayState } from './api'

// A strip above the page content, shown to a floor worker who hasn't punched in today.
//
// Deliberately a NUDGE, not a gate. Blocking the app until someone punches would mean a worker
// whose GPS is refusing, or who is standing outside the fence, cannot reach their task list — and
// the whole design of Phase 1 is that location never blocks a punch. So this can always be waved
// away, and the app is fully usable behind it.
//
// Dismissal is component state and NOT persisted. Waving it away clears it for this page-load;
// a genuine reload brings it back. Persisting per-day would mean someone who taps ✕ at 9am never
// sees it again that day, which is exactly the person the nudge exists for.
//
// Punching from here is a REAL punch on the same terms as PunchPage — same short leash on
// location, same refusal handling — because a refused punch has to explain itself here too rather
// than failing quietly in a banner.

const FLOOR_ROLES = ['miller', 'siever', 'packer', 'housekeeping']

export default function PunchNudge() {
  const { user } = useAuth()
  const isFloor = (user?.roles ?? []).some(r => FLOOR_ROLES.includes(r))

  const [data, setData] = useState<TodayState | null>(null)
  const [dismissed, setDismissed] = useState(false)
  const [busy, setBusy] = useState(false)
  const [done, setDone] = useState<string | null>(null)
  const [error, setError] = useState('')

  const load = useCallback(async () => {
    // A failed probe must never break the app shell — a worker has to be able to reach their task
    // list even if attendance is down. But it must not fail INVISIBLY either: without this warning,
    // "the API errored" and "you have already punched" look identical from the outside, and the
    // nudge simply never appears with nothing to diagnose. Warn, then stay silent on screen.
    try { setData(await fetchToday()) }
    catch (e) { console.warn('[PunchNudge] could not load punch state; nudge suppressed', e) }
  }, [])

  useEffect(() => { if (isFloor) void load() }, [isFloor, load])

  if (!isFloor || dismissed || !data) return null
  // Nothing to nudge about: attendance is off for the org, or they're already in, or they have
  // punched today at all (someone who punched in and out has finished — leave them alone).
  //
  // `=== false`, NOT `!data.enabled`. A backend that predates this field returns undefined, and the
  // falsy test would silently hide the nudge for the whole org with nothing on screen or in the
  // console to explain it. Only an explicit `false` — the org really has attendance switched off —
  // suppresses it; anything unexpected fails VISIBLE.
  if (data.enabled === false) return null

  // A session left open long enough to be a forgotten punch-out does NOT count as "already in".
  // Without this, one missed punch-out silently switches the reminder off for that worker for
  // good — so the person most likely to forget is the one who stops being reminded. The server
  // decides staleness (it has the worker's hours and a trustworthy clock); this only reads it.
  const stale = data.staleOpenSession
  if (done === null && !stale && (data.state === 'in' || data.todayPunches.length > 0)) return null

  async function doPunch() {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      const pos = await getPositionSafe()
      const geo = pos
        ? { lat: pos.coords.latitude, lng: pos.coords.longitude, accuracyM: Math.round(pos.coords.accuracy) }
        : {}
      const res = await punch('in', geo)
      setDone(fmtTime(res.punch.at))
      await load()
    } catch (e) {
      const r = punchRefusal(e)
      setError(
        r?.reason === 'outside_fence'
          ? `You're ${r.distanceM ?? '?'} m from the mill — punch in when you arrive.`
          : r?.reason === 'location_required'
            ? 'Location is switched off. Turn it on, then punch in.'
            : apiErrorMessage(e),
      )
    } finally {
      setBusy(false)
    }
  }

  if (done) {
    return (
      <div className="flex items-center gap-2 border-b border-green-200 bg-green-50 px-3 py-2 text-sm text-green-800">
        <CheckCircle2 className="h-4 w-4 shrink-0" />
        <span>Punched in at {done}.</span>
        <button onClick={() => setDismissed(true)} aria-label="Dismiss" className="ml-auto text-green-600">
          <X className="h-4 w-4" />
        </button>
      </div>
    )
  }

  return (
    <div className="border-b border-amber-200 bg-amber-50 px-3 py-2">
      <div className="flex items-center gap-2">
        <Fingerprint className="h-4 w-4 shrink-0 text-amber-700" />
        {/* Say which situation this is. Someone still showing as punched in from a previous shift
            needs to know why they're being asked again, or the app looks broken to them. Punching
            in is still the right action: pairSessions keeps the old session open and flagged for a
            supervisor to close, and starts a clean one for today. */}
        <p className="text-sm font-medium text-amber-900">
          {stale && data.openSince
            ? `You're still punched in from ${new Date(data.openSince).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' })}. Punch in again to start today.`
            : "You haven't punched in today."}
        </p>
        <button
          onClick={doPunch}
          disabled={busy}
          className="ml-auto rounded bg-amber-600 px-3 py-1 text-sm font-semibold text-white disabled:opacity-60"
        >
          {busy ? 'Punching in…' : 'Punch In'}
        </button>
        <button onClick={() => setDismissed(true)} aria-label="Dismiss" className="text-amber-500">
          <X className="h-4 w-4" />
        </button>
      </div>
      {error && (
        <p className="mt-1 flex items-start gap-1 text-xs text-amber-900">
          <AlertCircle className="mt-0.5 h-3 w-3 shrink-0" />
          <span>{error} <Link to="/attendance" className="underline">Open the punch screen</Link></span>
        </p>
      )}
    </div>
  )
}
