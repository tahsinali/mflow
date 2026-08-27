import { useCallback, useEffect, useState } from 'react'
import { Home } from 'lucide-react'
import { apiErrorMessage } from '../api/client'
import { requestWfh, fetchMyWfh, type AttendanceDay } from './api'

// The worker's own work-from-home claim, on the punch screen.
//
// Only offered on a day with no punches — a day you punched for is already attendance, and claiming
// it as WFH would be claiming it twice. Monthly employees only (see TodayState.wageType).
//
// A request is NOT a decision: it goes to a supervisor or HR, and only their approval makes the day
// payable. Said plainly here so nobody assumes the day is settled just because they asked.

const STATE_LABELS: Record<string, string> = {
  pending: 'Waiting for approval',
  approved: 'Approved',
  rejected: 'Not approved',
}

const STATE_CLASS: Record<string, string> = {
  pending: 'text-warn',
  approved: 'text-good',
  rejected: 'text-bad',
}

const fmtDate = (d: string) =>
  new Date(`${d}T00:00:00Z`).toLocaleDateString('en-IN', {
    weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC',
  })

const shiftDate = (date: string, days: number) =>
  new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10)

// The server's refusals, in the worker's own terms. Each one is a real rule, not a glitch, so each
// gets a sentence that says what to do instead.
const REFUSALS: Record<string, string> = {
  day_has_punches: 'You punched in on that day, so it is already recorded as attendance.',
  already_decided: 'Someone has already decided what that day is worth. Ask your supervisor to change it.',
  already_requested: 'You have already asked about that day — it is waiting for approval.',
  already_approved: 'That day is already approved as work from home.',
  month_closed: 'That month has already been paid, so it can no longer be changed.',
  monthly_only: 'Work from home does not apply to daily-wage work. Ask your supervisor to correct the day instead.',
  not_enrolled: 'You are not on the payroll register for that date.',
  future_date: 'That day has not happened yet.',
  too_old: 'That day is too far back to claim now.',
}

export default function WfhPanel({ today, backdateDays, hasPunchesToday, onChanged }: {
  today: string
  backdateDays: number
  hasPunchesToday: boolean
  onChanged: () => void
}) {
  const [open, setOpen] = useState(false)
  const [date, setDate] = useState(today)
  const [reason, setReason] = useState('')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  const [mine, setMine] = useState<AttendanceDay[]>([])

  const load = useCallback(async () => {
    try { setMine((await fetchMyWfh()).days) } catch { /* the list is context, not the feature */ }
  }, [])
  useEffect(() => { void load() }, [load])

  async function submit() {
    setBusy(true); setErr('')
    try {
      await requestWfh(date, reason || undefined)
      setOpen(false); setReason('')
      await load()
      onChanged()
    } catch (e) {
      const raw = apiErrorMessage(e)
      const key = Object.keys(REFUSALS).find(k => raw.includes(k))
      setErr(key ? REFUSALS[key] : raw)
    } finally { setBusy(false) }
  }

  return (
    <div className="mt-8">
      {!open ? (
        <button
          onClick={() => { setOpen(true); setErr('') }}
          className="flex w-full items-center justify-center gap-2 rounded-lg border border-line px-3 py-2.5 text-sm font-medium text-ink-soft hover:bg-surface-alt"
        >
          <Home size={15} /> I worked from home
        </button>
      ) : (
        <div className="space-y-2 rounded-lg border border-line bg-surface p-3">
          <p className="text-sm font-medium text-ink">Work from home</p>
          <p className="text-xs text-ink-soft">
            For a day with no punches. Your supervisor has to approve it before it counts as a paid day.
          </p>
          {hasPunchesToday && date === today && (
            <p className="text-xs text-warn">
              You have already punched today, so today is recorded as attendance. Pick an earlier day.
            </p>
          )}
          <input
            type="date"
            value={date}
            min={shiftDate(today, -backdateDays)}
            max={today}
            onChange={e => setDate(e.target.value)}
            className="rounded-lg border border-line px-2 py-1.5 text-sm"
          />
          <input
            value={reason}
            onChange={e => setReason(e.target.value)}
            placeholder="What you worked on (optional)"
            maxLength={300}
            className="w-full rounded-lg border border-line px-2 py-1.5 text-sm"
          />
          {err && <p className="text-xs text-bad">{err}</p>}
          <div className="flex gap-2">
            <button
              onClick={submit}
              disabled={busy}
              className="rounded-lg bg-ink px-3 py-1.5 text-xs font-semibold text-canvas disabled:opacity-40"
            >
              {busy ? 'Sending…' : 'Send for approval'}
            </button>
            <button onClick={() => setOpen(false)} className="text-xs text-ink-soft hover:underline">
              Cancel
            </button>
          </div>
        </div>
      )}

      {mine.length > 0 && (
        <ul className="mt-3 divide-y divide-line rounded-lg border border-line">
          {mine.slice(0, 5).map(d => (
            <li key={d._id} className="flex items-center justify-between px-3 py-2 text-sm">
              <span className="text-ink">{fmtDate(d.date)}</span>
              <span className={`text-xs ${STATE_CLASS[d.wfhRequest?.state ?? ''] ?? 'text-ink-soft'}`}>
                {STATE_LABELS[d.wfhRequest?.state ?? ''] ?? ''}
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
