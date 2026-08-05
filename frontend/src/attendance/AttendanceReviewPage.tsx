import { useCallback, useEffect, useState } from 'react'
import { UserCheck, Clock, Plus } from 'lucide-react'
import { apiErrorMessage } from '../api/client'
import {
  fetchReview, resolveDay, fetchWorkers, markAttendance,
  fmtTime, fmtDuration, EXCEPTION_LABELS,
  type AttendanceDay, type Worker,
} from './api'

// Ops-side attendance review. Gated to supervisor / ops_manager / plant_manager — no `hr` role
// exists and none is wanted: irregularities are an operations problem, and HR only enters for pay
// discussions (Phase 2).
//
// Everything here is exception-driven. A clean day never appears; the queue holds only the days
// where the punches don't tell a complete story. Resolving one never edits a punch — a correction
// appends the missing punch and the day re-derives, so the raw record stays intact.

const STATES = [
  { key: 'open', label: 'Needs review' },
  { key: 'resolved', label: 'Resolved' },
  { key: 'all', label: 'All' },
]

function toIso(local: string): string | undefined {
  if (!local) return undefined
  const d = new Date(local)
  return isNaN(d.getTime()) ? undefined : d.toISOString()
}

function DayRow({ day, onDone }: { day: AttendanceDay; onDone: () => void }) {
  const [open, setOpen] = useState(false)
  const [note, setNote] = useState('')
  const [inAt, setInAt] = useState('')
  const [outAt, setOutAt] = useState('')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')

  const needsOut = day.exceptions.some(e => e.code === 'missing_out')
  const needsIn = day.exceptions.some(e => e.code === 'out_without_in')

  async function act(action: 'accepted' | 'corrected' | 'marked_absent') {
    setBusy(true)
    setErr('')
    try {
      await resolveDay(day._id, {
        action, note,
        correctedInAt: action === 'corrected' ? toIso(inAt) : undefined,
        correctedOutAt: action === 'corrected' ? toIso(outAt) : undefined,
      })
      setOpen(false)
      onDone()
    } catch (e) {
      setErr(apiErrorMessage(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <li className="px-4 py-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <div className="font-medium text-gray-900">{day.userName || day.userId}</div>
          <div className="text-xs text-gray-500">
            {day.date} · {day.firstInAt ? fmtTime(day.firstInAt) : '—'} → {day.lastOutAt ? fmtTime(day.lastOutAt) : '—'}
            {day.workedMinutes > 0 && <> · {fmtDuration(day.workedMinutes)}</>}
            {day.otMinutes > 0 && <> · <span className="text-amber-700">OT {fmtDuration(day.otMinutes)}</span></>}
          </div>
        </div>
        {day.reviewState === 'open'
          ? (
            <button
              onClick={() => setOpen(o => !o)}
              className="rounded-md bg-blue-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-blue-700"
            >
              {open ? 'Cancel' : 'Review'}
            </button>
          )
          : (
            <span className="text-xs text-gray-500">
              {day.resolution ? `${day.resolution.action.replace('_', ' ')} by ${day.resolution.byName}` : day.reviewState}
            </span>
          )}
      </div>

      {!!day.exceptions.length && (
        <div className="mt-2 flex flex-wrap gap-1.5">
          {day.exceptions.map((e, i) => (
            <span key={i} className="rounded-full bg-amber-100 px-2 py-0.5 text-xs text-amber-900" title={e.detail}>
              {EXCEPTION_LABELS[e.code] ?? e.code}
            </span>
          ))}
        </div>
      )}

      {open && (
        <div className="mt-3 space-y-3 rounded-lg border border-gray-200 bg-gray-50 p-3">
          {(needsIn || needsOut) && (
            <div className="flex flex-wrap gap-3">
              {needsIn && (
                <label className="text-xs text-gray-600">
                  Actual punch in
                  <input type="datetime-local" value={inAt} onChange={e => setInAt(e.target.value)}
                    className="mt-1 block rounded-md border border-gray-300 px-2 py-1 text-sm" />
                </label>
              )}
              {needsOut && (
                <label className="text-xs text-gray-600">
                  Actual punch out
                  <input type="datetime-local" value={outAt} onChange={e => setOutAt(e.target.value)}
                    className="mt-1 block rounded-md border border-gray-300 px-2 py-1 text-sm" />
                </label>
              )}
            </div>
          )}
          <input
            value={note} onChange={e => setNote(e.target.value)}
            placeholder="Note (what happened)"
            className="w-full rounded-md border border-gray-300 px-2 py-1.5 text-sm"
          />
          <div className="flex flex-wrap gap-2">
            <button disabled={busy} onClick={() => act('accepted')}
              className="rounded-md bg-green-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-green-700 disabled:opacity-60">
              Accept as worked
            </button>
            {(needsIn || needsOut) && (
              <button disabled={busy || (!inAt && !outAt)} onClick={() => act('corrected')}
                className="rounded-md bg-blue-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-blue-700 disabled:opacity-60">
                Save correction
              </button>
            )}
            <button disabled={busy} onClick={() => act('marked_absent')}
              className="rounded-md border border-gray-300 bg-white px-3 py-1.5 text-sm font-medium text-gray-700 hover:bg-gray-100 disabled:opacity-60">
              Mark absent
            </button>
          </div>
          {err && <div className="text-sm text-red-700">{err}</div>}
        </div>
      )}
    </li>
  )
}

function MarkPanel({ onDone }: { onDone: () => void }) {
  const [open, setOpen] = useState(false)
  const [workers, setWorkers] = useState<Worker[]>([])
  const [userId, setUserId] = useState('')
  const [inAt, setInAt] = useState('')
  const [outAt, setOutAt] = useState('')
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')

  useEffect(() => {
    if (!open || workers.length) return
    fetchWorkers().then(r => setWorkers(r.workers)).catch(() => setWorkers([]))
  }, [open, workers.length])

  async function submit() {
    setBusy(true)
    setErr('')
    try {
      const iso = toIso(inAt)
      if (!userId || !iso) { setErr('Pick a worker and a punch-in time.'); return }
      await markAttendance({ userId, inAt: iso, outAt: toIso(outAt), note })
      setUserId(''); setInAt(''); setOutAt(''); setNote(''); setOpen(false)
      onDone()
    } catch (e) {
      setErr(apiErrorMessage(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="mb-4 rounded-lg border border-gray-200 bg-white">
      <button onClick={() => setOpen(o => !o)}
        className="flex w-full items-center gap-2 px-4 py-3 text-left text-sm font-medium text-gray-800">
        <Plus size={16} /> Mark someone in
        <span className="ml-1 text-xs font-normal text-gray-500">dead phone, forgotten punch, or no MFlow account yet</span>
      </button>
      {open && (
        <div className="space-y-3 border-t border-gray-200 p-4">
          <select value={userId} onChange={e => setUserId(e.target.value)}
            className="w-full rounded-md border border-gray-300 px-2 py-1.5 text-sm">
            <option value="">Select worker…</option>
            {workers.map(w => <option key={w.userId} value={w.userId}>{w.name}</option>)}
          </select>
          <div className="flex flex-wrap gap-3">
            <label className="text-xs text-gray-600">
              Punch in
              <input type="datetime-local" value={inAt} onChange={e => setInAt(e.target.value)}
                className="mt-1 block rounded-md border border-gray-300 px-2 py-1 text-sm" />
            </label>
            <label className="text-xs text-gray-600">
              Punch out (optional)
              <input type="datetime-local" value={outAt} onChange={e => setOutAt(e.target.value)}
                className="mt-1 block rounded-md border border-gray-300 px-2 py-1 text-sm" />
            </label>
          </div>
          <input value={note} onChange={e => setNote(e.target.value)} placeholder="Reason"
            className="w-full rounded-md border border-gray-300 px-2 py-1.5 text-sm" />
          <div className="flex items-center gap-3">
            <button disabled={busy} onClick={submit}
              className="rounded-md bg-blue-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-blue-700 disabled:opacity-60">
              Save
            </button>
            {err && <span className="text-sm text-red-700">{err}</span>}
          </div>
        </div>
      )}
    </div>
  )
}

export default function AttendanceReviewPage() {
  const [state, setState] = useState('open')
  const [days, setDays] = useState<AttendanceDay[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')

  const load = useCallback(async () => {
    setLoading(true)
    try {
      setDays((await fetchReview(state)).days)
      setError('')
    } catch (e) {
      setError(apiErrorMessage(e))
    } finally {
      setLoading(false)
    }
  }, [state])

  useEffect(() => { void load() }, [load])

  return (
    <div className="mx-auto max-w-3xl p-4 sm:p-6">
      <h1 className="mb-1 flex items-center gap-2 text-xl font-semibold text-gray-900">
        <UserCheck size={20} /> Attendance Review
      </h1>
      <p className="mb-4 text-sm text-gray-500">
        Only days that need a decision appear here. Clean punches never reach this queue.
      </p>

      <MarkPanel onDone={load} />

      <div className="mb-3 flex gap-2">
        {STATES.map(s => (
          <button key={s.key} onClick={() => setState(s.key)}
            className={`rounded-full px-3 py-1 text-sm ${state === s.key ? 'bg-blue-600 text-white' : 'bg-gray-100 text-gray-700 hover:bg-gray-200'}`}>
            {s.label}
          </button>
        ))}
      </div>

      {error && <div className="mb-3 rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-800">{error}</div>}

      {loading
        ? <div className="p-4 text-sm text-gray-500">Loading…</div>
        : days.length === 0
          ? (
            <div className="rounded-lg border border-gray-200 bg-gray-50 p-8 text-center">
              <Clock size={28} className="mx-auto mb-2 text-gray-400" />
              <p className="text-sm text-gray-600">
                {state === 'open' ? 'Nothing to review — every punch so far is clean.' : 'Nothing here yet.'}
              </p>
            </div>
          )
          : (
            <ul className="divide-y divide-gray-100 rounded-lg border border-gray-200 bg-white">
              {days.map(d => <DayRow key={d._id} day={d} onDone={load} />)}
            </ul>
          )}
    </div>
  )
}
