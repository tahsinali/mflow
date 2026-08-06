import { useCallback, useEffect, useMemo, useState } from 'react'
import { CalendarClock, Check } from 'lucide-react'
import { apiErrorMessage } from '../api/client'
import {
  fetchQueue, setDisposition,
  DISPOSITION_LABELS, REASON_LABELS, EXCEPTION_LABELS, fmtDuration,
  type AttendanceDay, type Disposition, type UnauthorisedReason,
} from './api'

// The daily attendance queue — the supervisor's minute of work each morning.
//
// Every day a worker didn't punch appears here the NEXT day, and is cleared while it's still fresh.
// This is deliberately not a month-end job: a supervisor asked "where was Ramesh yesterday" gives a
// reliable answer, and asked on the 30th about the 3rd, they guess. Month close is then a formality
// over an already-clean register rather than a reconstruction.
//
// The three answers a supervisor can give map exactly onto pay: present and approved leave cost
// nothing, unauthorised leave deducts a day at the org's divisor. The reason attached to an
// unauthorised absence never changes the deduction — it's recorded so patterns are visible.

const CHOICES: { key: Disposition; tone: string }[] = [
  { key: 'present', tone: 'bg-teal-600 text-white' },
  { key: 'approved_leave', tone: 'bg-blue-600 text-white' },
  { key: 'unauthorised_leave', tone: 'bg-amber-600 text-white' },
]

const REASONS = Object.keys(REASON_LABELS) as UnauthorisedReason[]

const fmtDate = (d: string) =>
  new Date(`${d}T00:00:00Z`).toLocaleDateString('en-IN', {
    weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC',
  })

function DayCard({ day, onDone }: { day: AttendanceDay; onDone: () => void }) {
  const [picked, setPicked] = useState<Disposition | null>(null)
  const [reason, setReason] = useState<UnauthorisedReason | ''>('')
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')

  const needsReason = picked === 'unauthorised_leave'

  async function commit(disposition: Disposition, unauthorisedReason?: UnauthorisedReason) {
    setBusy(true); setErr('')
    try {
      await setDisposition(day._id, { disposition, unauthorisedReason, note: note || undefined })
      onDone()
    } catch (e) {
      setErr(apiErrorMessage(e))
      setBusy(false)
    }
  }

  const choose = (d: Disposition) => {
    setPicked(d)
    // Everything except an unauthorised absence is a single tap — the reason is the only thing
    // that needs a second question, and making the common case one tap is what keeps this daily.
    if (d !== 'unauthorised_leave') void commit(d)
  }

  return (
    <li className="px-4 py-3">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <div>
          <span className="font-medium text-gray-900">{day.userName || day.userId}</span>
          <span className="ml-2 text-xs text-gray-500">{fmtDate(day.date)}</span>
        </div>
        {/* Context for the judgement: a day with punches that still needs classifying is a
            different conversation from one with no trace of the worker at all. */}
        <div className="text-xs text-gray-500">
          {day.workedMinutes > 0
            ? <>Punched · {fmtDuration(day.workedMinutes)}</>
            : <span className="text-gray-400">No punches</span>}
          {day.exceptions.length > 0 && (
            <span className="ml-2 text-amber-700">
              {day.exceptions.map(e => EXCEPTION_LABELS[e.code] ?? e.code).join(', ')}
            </span>
          )}
        </div>
      </div>

      <div className="mt-2 flex flex-wrap gap-2">
        {CHOICES.map(c => (
          <button
            key={c.key}
            onClick={() => choose(c.key)}
            disabled={busy}
            className={`rounded-lg px-3 py-1.5 text-xs font-medium disabled:opacity-40 ${
              picked === c.key ? c.tone : 'border border-gray-200 text-gray-600 hover:bg-gray-50'
            }`}
          >
            {DISPOSITION_LABELS[c.key]}
          </button>
        ))}
      </div>

      {needsReason && (
        <div className="mt-2 space-y-2 rounded-lg bg-amber-50 border border-amber-200 p-3">
          <p className="text-[11px] text-amber-900">
            Why? Recorded for the record — the deduction is the same either way.
          </p>
          <div className="flex flex-wrap gap-2">
            {REASONS.map(r => (
              <button
                key={r}
                onClick={() => setReason(r)}
                disabled={busy}
                className={`rounded-lg px-2.5 py-1 text-xs disabled:opacity-40 ${
                  reason === r ? 'bg-amber-600 text-white' : 'border border-amber-300 text-amber-900'
                }`}
              >
                {REASON_LABELS[r]}
              </button>
            ))}
          </div>
          <input
            value={note}
            onChange={e => setNote(e.target.value)}
            placeholder="Note (optional)"
            className="w-full rounded-lg border border-amber-200 px-2 py-1.5 text-xs"
          />
          <button
            onClick={() => reason && commit('unauthorised_leave', reason)}
            disabled={busy || !reason}
            className="rounded-lg bg-amber-600 px-3 py-1.5 text-xs font-medium text-white disabled:opacity-40"
          >
            {busy ? 'Saving…' : 'Confirm — deducts one day'}
          </button>
        </div>
      )}

      {err && <p className="mt-2 text-xs text-red-600">{err}</p>}
    </li>
  )
}

export default function AttendanceQueuePage() {
  const [days, setDays] = useState<AttendanceDay[]>([])
  const [oldest, setOldest] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [err, setErr] = useState('')

  const load = useCallback(async () => {
    setErr('')
    try {
      const r = await fetchQueue()
      setDays(r.days); setOldest(r.oldest)
    } catch (e) {
      setErr(apiErrorMessage(e))
    } finally { setLoading(false) }
  }, [])
  useEffect(() => { void load() }, [load])

  // Optimistic removal — a cleared day should leave the list instantly, or clearing twenty of them
  // feels like twenty round trips.
  const clear = (id: string) => setDays(ds => ds.filter(d => d._id !== id))

  const byDate = useMemo(() => {
    const m = new Map<string, AttendanceDay[]>()
    for (const d of days) m.set(d.date, [...(m.get(d.date) ?? []), d])
    return [...m.entries()]
  }, [days])

  // A backlog means the daily habit has lapsed — which is the failure mode that turns month close
  // back into guesswork, so it's called out rather than left to be inferred from a long list.
  const backlogDays = oldest
    ? Math.round((Date.now() - Date.parse(`${oldest}T00:00:00Z`)) / 86_400_000)
    : 0

  if (loading) return <div className="p-4 text-sm text-gray-500">Loading…</div>

  return (
    <div className="min-h-screen bg-gray-50 p-4 max-w-2xl mx-auto space-y-4">
      <div className="flex items-center gap-2">
        <CalendarClock className="h-5 w-5 text-gray-500" />
        <h1 className="font-semibold text-gray-900">Attendance to confirm</h1>
      </div>

      {err && <p className="text-sm text-red-600">{err}</p>}

      {days.length === 0 && !err && (
        <div className="rounded-lg bg-white p-6 text-center shadow-sm">
          <Check className="mx-auto h-6 w-6 text-teal-600" />
          <p className="mt-2 text-sm text-gray-700">Nothing to confirm.</p>
          <p className="text-xs text-gray-400">Every day up to yesterday is accounted for.</p>
        </div>
      )}

      {days.length > 0 && (
        <>
          <div className="rounded-lg bg-white p-4 shadow-sm">
            <p className="text-lg font-semibold tabular-nums text-gray-900">{days.length}</p>
            <p className="text-[11px] text-gray-400">
              day{days.length > 1 ? 's' : ''} awaiting a decision
              {backlogDays > 3 && (
                <span className="text-amber-700"> · oldest is {backlogDays} days back</span>
              )}
            </p>
          </div>

          {byDate.map(([date, rows]) => (
            <div key={date} className="overflow-hidden rounded-lg bg-white shadow-sm">
              <div className="border-b border-gray-100 px-4 py-2">
                <p className="text-sm font-medium text-gray-700">{fmtDate(date)}</p>
              </div>
              <ul className="divide-y divide-gray-100">
                {rows.map(d => <DayCard key={d._id} day={d} onDone={() => clear(d._id)} />)}
              </ul>
            </div>
          ))}
        </>
      )}
    </div>
  )
}
