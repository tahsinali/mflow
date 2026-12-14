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
          <div className="font-medium text-ink">{day.userName || day.userId}</div>
          <div className="text-xs text-ink-soft">
            {day.date} · {day.firstInAt ? fmtTime(day.firstInAt) : '—'} → {day.lastOutAt ? fmtTime(day.lastOutAt) : '—'}
            {day.workedMinutes > 0 && <> · {fmtDuration(day.workedMinutes)}</>}
            {day.otMinutes > 0 && <> · <span className="text-warn">OT {fmtDuration(day.otMinutes)}</span></>}
          </div>
        </div>
        {day.reviewState === 'open'
          ? (
            <button
              onClick={() => setOpen(o => !o)}
              className="rounded-md bg-accent px-3 py-1.5 text-sm font-medium text-white hover:bg-accent"
            >
              {open ? 'Cancel' : 'Review'}
            </button>
          )
          : (
            <span className="text-xs text-ink-soft">
              {day.resolution ? `${day.resolution.action.replace('_', ' ')} by ${day.resolution.byName}` : day.reviewState}
            </span>
          )}
      </div>

      {!!day.exceptions.length && (
        <div className="mt-2 flex flex-wrap gap-1.5">
          {day.exceptions.map((e, i) => (
            <span key={i} className="rounded-full bg-warn-soft px-2 py-0.5 text-xs text-warn" title={e.detail}>
              {EXCEPTION_LABELS[e.code] ?? e.code}
            </span>
          ))}
        </div>
      )}

      {open && (
        <div className="mt-3 space-y-3 rounded-lg border border-line bg-surface-alt p-3">
          {(needsIn || needsOut) && (
            <div className="flex flex-wrap gap-3">
              {needsIn && (
                <label className="text-xs text-ink-soft">
                  Actual punch in
                  <input type="datetime-local" value={inAt} onChange={e => setInAt(e.target.value)}
                    className="mt-1 block rounded-md border border-line px-2 py-1 text-sm" />
                </label>
              )}
              {needsOut && (
                <label className="text-xs text-ink-soft">
                  Actual punch out
                  <input type="datetime-local" value={outAt} onChange={e => setOutAt(e.target.value)}
                    className="mt-1 block rounded-md border border-line px-2 py-1 text-sm" />
                </label>
              )}
            </div>
          )}
          <input
            value={note} onChange={e => setNote(e.target.value)}
            placeholder="Note (what happened)"
            className="w-full rounded-md border border-line px-2 py-1.5 text-sm"
          />
          <div className="flex flex-wrap gap-2">
            <button disabled={busy} onClick={() => act('accepted')}
              className="rounded-md bg-good px-3 py-1.5 text-sm font-medium text-white hover:bg-good disabled:opacity-60">
              Accept as worked
            </button>
            {(needsIn || needsOut) && (
              <button disabled={busy || (!inAt && !outAt)} onClick={() => act('corrected')}
                className="rounded-md bg-accent px-3 py-1.5 text-sm font-medium text-white hover:bg-accent disabled:opacity-60">
                Save correction
              </button>
            )}
            <button disabled={busy} onClick={() => act('marked_absent')}
              className="rounded-md border border-line bg-surface px-3 py-1.5 text-sm font-medium text-ink-soft hover:bg-surface-alt disabled:opacity-60">
              Mark absent
            </button>
          </div>
          {err && <div className="text-sm text-bad">{err}</div>}
        </div>
      )}
    </li>
  )
}

function MarkPanel({ workers, onDone }: { workers: Worker[]; onDone: () => void }) {
  const [open, setOpen] = useState(false)
  const [userId, setUserId] = useState('')
  const [inAt, setInAt] = useState('')
  const [outAt, setOutAt] = useState('')
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')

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
    <div className="mb-4 rounded-lg border border-line bg-surface">
      <button onClick={() => setOpen(o => !o)}
        className="flex w-full items-center gap-2 px-4 py-3 text-left text-sm font-medium text-ink">
        <Plus size={16} /> Mark someone in
        <span className="ml-1 text-xs font-normal text-ink-soft">dead phone, forgotten punch, or no MFlow account yet</span>
      </button>
      {open && (
        <div className="space-y-3 border-t border-line p-4">
          <select value={userId} onChange={e => setUserId(e.target.value)}
            className="w-full rounded-md border border-line px-2 py-1.5 text-sm">
            <option value="">Select worker…</option>
            {workers.map(w => <option key={w.userId} value={w.userId}>{w.name}</option>)}
          </select>
          <div className="flex flex-wrap gap-3">
            <label className="text-xs text-ink-soft">
              Punch in
              <input type="datetime-local" value={inAt} onChange={e => setInAt(e.target.value)}
                className="mt-1 block rounded-md border border-line px-2 py-1 text-sm" />
            </label>
            <label className="text-xs text-ink-soft">
              Punch out (optional)
              <input type="datetime-local" value={outAt} onChange={e => setOutAt(e.target.value)}
                className="mt-1 block rounded-md border border-line px-2 py-1 text-sm" />
            </label>
          </div>
          <input value={note} onChange={e => setNote(e.target.value)} placeholder="Reason"
            className="w-full rounded-md border border-line px-2 py-1.5 text-sm" />
          <div className="flex items-center gap-3">
            <button disabled={busy} onClick={submit}
              className="rounded-md bg-accent px-3 py-1.5 text-sm font-medium text-white hover:bg-accent disabled:opacity-60">
              Save
            </button>
            {err && <span className="text-sm text-bad">{err}</span>}
          </div>
        </div>
      )}
    </div>
  )
}

// Sort the loaded days: newest first, or grouped by person (A–Z) and newest first within each.
const SORTS = [
  { key: 'date', label: 'Date (newest first)' },
  { key: 'name', label: 'Employee name' },
]

export default function AttendanceReviewPage() {
  const [state, setState] = useState('open')
  const [month, setMonth] = useState('')       // YYYY-MM, '' = any month
  const [userId, setUserId] = useState('')     // '' = everyone
  const [sort, setSort] = useState('date')
  const [workers, setWorkers] = useState<Worker[]>([])
  const [days, setDays] = useState<AttendanceDay[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')

  useEffect(() => {
    fetchWorkers().then(r => setWorkers(r.workers)).catch(() => setWorkers([]))
  }, [])

  const load = useCallback(async () => {
    setLoading(true)
    try {
      // Dates are YYYY-MM-DD strings, so "-31" bounds every month.
      setDays((await fetchReview(state, { from: month ? `${month}-01` : undefined, to: month ? `${month}-31` : undefined, userId })).days)
      setError('')
    } catch (e) {
      setError(apiErrorMessage(e))
    } finally {
      setLoading(false)
    }
  }, [state, month, userId])

  useEffect(() => { void load() }, [load])

  const sorted = sort === 'name'
    ? [...days].sort((a, b) => (a.userName || a.userId).localeCompare(b.userName || b.userId) || b.date.localeCompare(a.date))
    : days
  const capped = !month && !userId && days.length >= 500

  return (
    <div className="mx-auto max-w-3xl p-4 sm:p-6">
      <h1 className="mb-1 flex items-center gap-2 text-xl font-semibold text-ink">
        <UserCheck size={20} /> Attendance Review
      </h1>
      <p className="mb-4 text-sm text-ink-soft">
        Needs review holds only the days that need a decision. All shows every day's punch in and out — pick an employee and a month for their punch log.
      </p>

      <MarkPanel workers={workers} onDone={load} />

      <div className="mb-3 flex flex-wrap gap-2">
        {STATES.map(s => (
          <button key={s.key} onClick={() => setState(s.key)}
            className={`rounded-full px-3 py-1 text-sm ${state === s.key ? 'bg-accent text-white' : 'bg-surface-alt text-ink-soft hover:bg-line'}`}>
            {s.label}
          </button>
        ))}
      </div>

      <div className="mb-3 flex flex-wrap items-end gap-3">
        <label className="text-xs text-ink-soft">
          Employee
          <select value={userId} onChange={e => setUserId(e.target.value)}
            className="mt-1 block rounded-md border border-line bg-surface px-2 py-1.5 text-sm text-ink">
            <option value="">Everyone</option>
            {workers.map(w => <option key={w.userId} value={w.userId}>{w.name}</option>)}
          </select>
        </label>
        <label className="text-xs text-ink-soft">
          Month
          <input type="month" value={month} onChange={e => setMonth(e.target.value)}
            className="mt-1 block rounded-md border border-line bg-surface px-2 py-1 text-sm text-ink" />
        </label>
        <label className="text-xs text-ink-soft">
          Sort by
          <select value={sort} onChange={e => setSort(e.target.value)}
            className="mt-1 block rounded-md border border-line bg-surface px-2 py-1.5 text-sm text-ink">
            {SORTS.map(s => <option key={s.key} value={s.key}>{s.label}</option>)}
          </select>
        </label>
        {(month || userId) && (
          <button onClick={() => { setMonth(''); setUserId('') }}
            className="py-1.5 text-sm text-accent hover:underline">
            Clear filters
          </button>
        )}
      </div>

      {!loading && days.length > 0 && (
        <p className="mb-2 text-xs text-ink-soft">
          {days.length} day{days.length === 1 ? '' : 's'}
          {capped && ' — showing the newest 500; pick a month or an employee to see the rest'}
        </p>
      )}

      {error && <div className="mb-3 rounded-lg border border-bad bg-bad-soft p-3 text-sm text-bad">{error}</div>}

      {loading
        ? <div className="p-4 text-sm text-ink-soft">Loading…</div>
        : days.length === 0
          ? (
            <div className="rounded-lg border border-line bg-surface-alt p-8 text-center">
              <Clock size={28} className="mx-auto mb-2 text-ink-faint" />
              <p className="text-sm text-ink-soft">
                {month || userId
                  ? 'No days match these filters.'
                  : state === 'open' ? 'Nothing to review — every punch so far is clean.' : 'Nothing here yet.'}
              </p>
            </div>
          )
          : (
            <ul className="divide-y divide-line rounded-lg border border-line bg-surface">
              {sorted.map(d => <DayRow key={d._id} day={d} onDone={load} />)}
            </ul>
          )}
    </div>
  )
}
