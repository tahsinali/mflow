import { useCallback, useEffect, useState } from 'react'
import { Fingerprint, MapPin, MapPinOff, CheckCircle2, AlertCircle } from 'lucide-react'
import { useAuth } from '../auth/AuthContext'
import { apiErrorMessage } from '../api/client'
import {
  fetchToday, punch, getPositionSafe, punchRefusal, fmtTime,
  type TodayState, type Punch, type PunchType,
} from './api'
import WfhPanel from './WfhPanel'
import LeaveRequestPanel from './LeaveRequestPanel'

// The floor-facing attendance screen. Deliberately one decision wide: the worker's name, the time,
// and a single large button. No dropdowns, no date pickers, no forms — most people using this are
// on a phone, mid-shift, possibly in gloves.
//
// The button NEVER refuses. Location is fetched on a short leash and whatever comes back (or
// doesn't) is attached; a missing fix produces a recorded punch plus a review item, not an error.
// Anything a supervisor needs to look at is said plainly here so the worker is never surprised
// later by a deduction they didn't know was coming.

function useClock() {
  const [now, setNow] = useState(() => new Date())
  useEffect(() => {
    const t = setInterval(() => setNow(new Date()), 1000)
    return () => clearInterval(t)
  }, [])
  return now
}

function verdictLine(p: Punch): { icon: 'ok' | 'warn' | 'off'; text: string } {
  if (p.verdict === 'inside') return { icon: 'ok', text: 'Location confirmed at the mill.' }
  if (p.verdict === 'outside') {
    return { icon: 'warn', text: `Marked ${p.distanceM ?? '?'} m from the mill — a supervisor will check this. Your punch is saved.` }
  }
  return { icon: 'off', text: 'Location unavailable — your punch is saved and a supervisor will confirm it.' }
}

export default function PunchPage() {
  const { user } = useAuth()
  const now = useClock()
  const [data, setData] = useState<TodayState | null>(null)
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState<'' | 'locating' | 'saving'>('')
  const [result, setResult] = useState<Punch | null>(null)
  const [error, setError] = useState('')
  const [refused, setRefused] = useState<{ reason: string; distanceM: number | null; radiusM: number | null } | null>(null)

  const load = useCallback(async () => {
    try {
      setData(await fetchToday())
      setError('')
    } catch (e) {
      setError(apiErrorMessage(e))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => { void load() }, [load])

  const next: PunchType = data?.state === 'in' ? 'out' : 'in'

  async function doPunch() {
    if (busy) return
    setError('')
    setResult(null)
    setRefused(null)
    setBusy('locating')
    const pos = await getPositionSafe()
    setBusy('saving')
    try {
      const geo = pos
        ? { lat: pos.coords.latitude, lng: pos.coords.longitude, accuracyM: Math.round(pos.coords.accuracy) }
        : {}
      const res = await punch(next, geo)
      setResult(res.punch)
      await load()
    } catch (e) {
      // A refusal is not a failure — it's an answer, and it needs its own explanation with the
      // distance and a way forward, not the generic "could not save" line.
      const r = punchRefusal(e)
      if (r) setRefused(r)
      else setError(apiErrorMessage(e))
    } finally {
      setBusy('')
    }
  }

  if (loading) return <div className="p-6 text-sm text-ink-soft">Loading…</div>

  const isIn = data?.state === 'in'
  const since = isIn && data?.lastPunch ? fmtTime(data.lastPunch.at) : null

  return (
    <div className="mx-auto max-w-md p-4 sm:p-6">
      <div className="mb-6 text-center">
        <div className="text-lg font-semibold text-ink">{user?.displayName || 'Welcome'}</div>
        <div className="mt-1 text-4xl font-bold tabular-nums tracking-tight text-ink">
          {now.toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit', hour12: true })}
        </div>
        <div className="text-sm text-ink-soft">
          {now.toLocaleDateString('en-IN', { weekday: 'long', day: 'numeric', month: 'long' })}
        </div>
      </div>

      <div className={`mb-6 rounded-xl border p-4 text-center ${isIn ? 'border-good bg-good-soft' : 'border-line bg-surface-alt'}`}>
        <div className={`text-base font-semibold ${isIn ? 'text-good' : 'text-ink-soft'}`}>
          {isIn ? `Punched in since ${since}` : 'Not punched in'}
        </div>
      </div>

      <button
        onClick={doPunch}
        disabled={!!busy}
        className={`flex w-full items-center justify-center gap-3 rounded-2xl px-6 py-10 text-2xl font-bold text-white shadow-lg transition active:scale-[0.98] disabled:opacity-60 ${
          next === 'in' ? 'bg-good hover:bg-good' : 'bg-warn hover:bg-warn'
        }`}
      >
        <Fingerprint size={36} />
        {busy === 'locating' ? 'Finding you…' : busy === 'saving' ? 'Saving…' : next === 'in' ? 'PUNCH IN' : 'PUNCH OUT'}
      </button>

      {busy === 'locating' && (
        <p className="mt-3 text-center text-sm text-ink-soft">
          Checking your location. This never blocks your punch.
        </p>
      )}

      {result && (() => {
        const v = verdictLine(result)
        const tone = v.icon === 'ok' ? 'border-good bg-good-soft text-good'
          : v.icon === 'warn' ? 'border-warn bg-warn-soft text-warn'
          : 'border-line bg-surface-alt text-ink-soft'
        const Icon = v.icon === 'ok' ? CheckCircle2 : v.icon === 'warn' ? AlertCircle : MapPinOff
        return (
          <div className={`mt-4 flex items-start gap-2 rounded-lg border p-3 text-sm ${tone}`}>
            <Icon size={18} className="mt-0.5 shrink-0" />
            <div>
              <div className="font-semibold">
                Punched {result.type} at {fmtTime(result.at)}
              </div>
              <div>{v.text}</div>
            </div>
          </div>
        )
      })()}

      {refused && (
        <div className="mt-4 rounded-lg border border-bad bg-bad-soft p-3 text-sm text-bad">
          <div className="flex items-start gap-2">
            <AlertCircle size={18} className="mt-0.5 shrink-0" />
            <div>
              <div className="font-semibold">Punch not recorded</div>
              {refused.reason === 'outside_fence'
                ? (
                  <p className="mt-0.5">
                    You are {refused.distanceM} m from the mill and punching is only allowed within{' '}
                    {refused.radiusM} m. Come to the gate and try again.
                  </p>
                )
                : <p className="mt-0.5">Your location could not be read, and it is required to punch. Turn on location for this site and try again.</p>}
              <p className="mt-1.5 text-bad">
                If you really are at work, ask your supervisor — they can mark you in.
              </p>
            </div>
          </div>
        </div>
      )}

      {error && (
        <div className="mt-4 rounded-lg border border-bad bg-bad-soft p-3 text-sm text-bad">{error}</div>
      )}

      {data?.fence.configured === false && (
        <div className="mt-4 rounded-lg border border-line bg-surface-alt p-3 text-sm text-ink-soft">
          The mill location has not been set up yet, so punches are recorded without a location check.
          Tell the office — they can set it on the System Admin page.
        </div>
      )}

      {/* Work from home. Monthly employees only — a daily wager is paid for days present, so a day
          worked from home with no punches is a punch correction for them (Attendance Review), not a
          separate payable category. Hidden entirely when attendance isn't switched on for the org. */}
      {data?.enabled && data.wageType !== 'daily' && (
        <WfhPanel
          today={data.today}
          backdateDays={data.wfhBackdateDays}
          hasPunchesToday={data.todayPunches.length > 0}
          onChanged={() => void load()}
        />
      )}

      {/* Applying for leave. Monthly employees only and only where the org actually runs balances
          — the form asks WHICH balance the day comes out of, and there is nothing to ask when
          there is no balance to draw on (backend services/leave.ts leaveTrackingEnabled). */}
      {data?.enabled && data.wageType !== 'daily' && data.leaveTracking && (
        <LeaveRequestPanel today={data.today} onChanged={() => void load()} />
      )}

      {!!data?.todayPunches.length && (
        <div className="mt-8">
          <h2 className="mb-2 text-sm font-semibold text-ink-soft">Today</h2>
          <ul className="divide-y divide-line rounded-lg border border-line">
            {data.todayPunches.map(p => (
              <li key={p._id} className="flex items-center justify-between px-3 py-2 text-sm">
                <span className="font-medium text-ink">
                  {p.type === 'in' ? 'In' : 'Out'} · {fmtTime(p.at)}
                </span>
                <span className="flex items-center gap-1 text-xs text-ink-soft">
                  {p.verdict === 'inside'
                    ? <><MapPin size={13} /> At the mill</>
                    : p.verdict === 'outside'
                      ? <><MapPin size={13} className="text-warn" /> {p.distanceM} m away</>
                      : <><MapPinOff size={13} /> No location</>}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  )
}
