import { useCallback, useEffect, useMemo, useState } from 'react'
import { CalendarClock, Check, Home, CalendarHeart } from 'lucide-react'
import { apiErrorMessage } from '../api/client'
import {
  fetchQueue, setDisposition, fetchWfhQueue, decideWfh,
  fetchLeaveQueue, decideLeave, groupApplications, fmtDateSpan,
  dispositionLabel, dispositionAllowed, REASON_LABELS, LEAVE_TYPE_LABELS, EXCEPTION_LABELS, fmtDuration,
  type QueueDay, type Disposition, type UnauthorisedReason, type LeaveType, type AttendanceDay,
  type LeaveApplication, type LeaveBalance,
} from './api'

// The daily attendance queue — the supervisor's minute of work each morning.
//
// Every day a worker didn't punch appears here the NEXT day, and is cleared while it's still fresh.
// This is deliberately not a month-end job: a supervisor asked "where was Ramesh yesterday" gives a
// reliable answer, and asked on the 30th about the 3rd, they guess. Month close is then a formality
// over an already-clean register rather than a reconstruction.
//
// The three answers a supervisor can give map exactly onto pay, which is why they are LABELLED by
// pay: for a monthly employee, paid leave costs nothing and unpaid leave deducts a day at their day
// rate. For a daily wager neither pays — they earn only for days present — so their two leave
// choices are worded to promise nothing (attendance/api.ts dispositionLabel). The reason attached
// to an absence never changes the money either way; it's recorded so patterns are visible.

const CHOICES: { key: Disposition; tone: string }[] = [
  { key: 'present', tone: 'bg-good text-white' },
  { key: 'approved_leave', tone: 'bg-accent text-white' },
  { key: 'unauthorised_leave', tone: 'bg-warn text-white' },
]

const REASONS = Object.keys(REASON_LABELS) as UnauthorisedReason[]
const LEAVE_TYPES = Object.keys(LEAVE_TYPE_LABELS) as LeaveType[]

const fmtDate = (d: string) =>
  new Date(`${d}T00:00:00Z`).toLocaleDateString('en-IN', {
    weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC',
  })

function DayCard({ day, leaveTracking, onDone }: {
  day: QueueDay
  /** Whether paid leave draws on a balance in this org. A daily wager's never does. */
  leaveTracking: boolean
  onDone: () => void
}) {
  const [picked, setPicked] = useState<Disposition | null>(null)
  const [reason, setReason] = useState<UnauthorisedReason | ''>('')
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')

  const needsReason = picked === 'unauthorised_leave'
  const needsLeaveType = leaveTracking && day.wageType !== 'daily'
  const askingLeaveType = picked === 'approved_leave' && needsLeaveType

  async function commit(
    disposition: Disposition,
    unauthorisedReason?: UnauthorisedReason,
    leaveType?: LeaveType,
  ) {
    setBusy(true); setErr('')
    try {
      await setDisposition(day._id, { disposition, unauthorisedReason, leaveType, note: note || undefined })
      onDone()
    } catch (e) {
      setErr(apiErrorMessage(e))
      setBusy(false)
    }
  }

  const choose = (d: Disposition) => {
    setPicked(d)
    // Present is a single tap. An absence needs its reason, and paid leave needs to say which
    // balance it comes out of — everything else stays one tap, which is what keeps this daily.
    if (d === 'unauthorised_leave') return
    if (d === 'approved_leave' && needsLeaveType) return
    void commit(d)
  }

  return (
    <li className="px-4 py-3">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <div>
          <span className="font-medium text-ink">{day.userName || day.userId}</span>
          <span className="ml-2 text-xs text-ink-soft">{fmtDate(day.date)}</span>
        </div>
        {/* Context for the judgement: a day with punches that still needs classifying is a
            different conversation from one with no trace of the worker at all. */}
        <div className="text-xs text-ink-soft">
          {day.workedMinutes > 0
            ? <>Punched · {fmtDuration(day.workedMinutes)}</>
            : <span className="text-ink-faint">No punches</span>}
          {day.exceptions.length > 0 && (
            <span className="ml-2 text-warn">
              {day.exceptions.map(e => EXCEPTION_LABELS[e.code] ?? e.code).join(', ')}
            </span>
          )}
        </div>
      </div>

      <div className="mt-2 flex flex-wrap gap-2">
        {CHOICES.filter(c => dispositionAllowed(c.key, day.wageType)).map(c => (
          <button
            key={c.key}
            onClick={() => choose(c.key)}
            disabled={busy}
            className={`rounded-lg px-3 py-1.5 text-xs font-medium disabled:opacity-40 ${
              picked === c.key ? c.tone : 'border border-line text-ink-soft hover:bg-surface-alt'
            }`}
          >
            {dispositionLabel(c.key, day.wageType)}
          </button>
        ))}
      </div>

      {askingLeaveType && (
        <div className="mt-2 space-y-2 rounded-lg border border-accent bg-accent-soft p-3">
          <p className="text-[11px] text-accent">Which balance does this come out of?</p>
          <div className="flex flex-wrap gap-2">
            {LEAVE_TYPES.map(t => (
              <button
                key={t}
                onClick={() => void commit('approved_leave', undefined, t)}
                disabled={busy}
                className="rounded-lg border border-accent px-2.5 py-1 text-xs text-accent disabled:opacity-40"
              >
                {LEAVE_TYPE_LABELS[t]}
              </button>
            ))}
          </div>
        </div>
      )}

      {needsReason && (
        <div className="mt-2 space-y-2 rounded-lg bg-warn-soft border border-warn p-3">
          <p className="text-[11px] text-warn">
            {day.wageType === 'daily'
              // A daily wager earns only for days present, so nothing is deducted — there is no
              // deduction to be "the same either way", and saying otherwise describes a payslip
              // they never receive.
              ? 'Why? Recorded for the record — the day is unpaid either way.'
              : 'Why? Recorded for the record — the deduction is the same either way.'}
          </p>
          <div className="flex flex-wrap gap-2">
            {REASONS.map(r => (
              <button
                key={r}
                onClick={() => setReason(r)}
                disabled={busy}
                className={`rounded-lg px-2.5 py-1 text-xs disabled:opacity-40 ${
                  reason === r ? 'bg-warn text-white' : 'border border-warn text-warn'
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
            className="w-full rounded-lg border border-warn px-2 py-1.5 text-xs"
          />
          <button
            onClick={() => reason && commit('unauthorised_leave', reason)}
            disabled={busy || !reason}
            className="rounded-lg bg-warn px-3 py-1.5 text-xs font-medium text-white disabled:opacity-40"
          >
            {busy ? 'Saving…' : (day.wageType === 'daily' ? 'Confirm — unpaid day' : 'Confirm — deducts one day')}
          </button>
        </div>
      )}

      {err && <p className="mt-2 text-xs text-bad">{err}</p>}
    </li>
  )
}

// A work-from-home claim waiting on a decision.
//
// Approval is what makes the day payable — nothing else does, and a pending claim blocks month
// close, so it can never be silently forfeited (the worker loses a day's pay) or silently paid (the
// mill does). Rejecting does NOT decide the day: it goes back to the ordinary confirm queue above.
function WfhCard({ day, onDone }: { day: AttendanceDay; onDone: () => void }) {
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')

  async function decide(action: 'approved' | 'rejected') {
    setBusy(true); setErr('')
    try {
      await decideWfh(day._id, action)
      onDone()
    } catch (e) { setErr(apiErrorMessage(e)); setBusy(false) }
  }

  return (
    <li className="px-4 py-3">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <div>
          <span className="font-medium text-ink">{day.userName || day.userId}</span>
          <span className="ml-2 text-xs text-ink-soft">{fmtDate(day.date)}</span>
        </div>
        <span className="text-xs text-ink-faint">No punches</span>
      </div>
      {day.wfhRequest?.reason && (
        <p className="mt-1 text-xs text-ink-soft">“{day.wfhRequest.reason}”</p>
      )}
      <div className="mt-2 flex flex-wrap gap-2">
        <button onClick={() => decide('approved')} disabled={busy}
          className="rounded-lg bg-good px-3 py-1.5 text-xs font-medium text-white disabled:opacity-40">
          Approve — paid day
        </button>
        <button onClick={() => decide('rejected')} disabled={busy}
          className="rounded-lg border border-line px-3 py-1.5 text-xs font-medium text-ink-soft disabled:opacity-40">
          Reject
        </button>
      </div>
      {err && <p className="mt-2 text-xs text-bad">{err}</p>}
    </li>
  )
}

// A leave APPLICATION waiting on a decision — every day of it, decided as one thing.
//
// Decided per application rather than per day on purpose: leave is asked for in stretches, and
// granting two days of a three-day trip gives the worker a plan they cannot use. One row per day
// is still what is stored (a debit is per day), which is why this card names the span.
//
// Approval is what spends the balance. The balance shown is what they have NOW — it is context,
// not a limit: a balance is allowed to go negative, because leave is granted on the approver's
// judgement and not on what the ledger says.
function LeaveCard({ app, balance, canApprove, onDone }: {
  app: LeaveApplication
  balance: LeaveBalance | undefined
  canApprove: boolean
  onDone: () => void
}) {
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  const [note, setNote] = useState('')

  async function decide(action: 'approved' | 'rejected') {
    setBusy(true); setErr('')
    try {
      await decideLeave(app.groupId, action, note || undefined)
      onDone()
    } catch (e) { setErr(apiErrorMessage(e)); setBusy(false) }
  }

  const have = app.type && balance ? (app.type === 'casual' ? balance.casual : balance.annual) : null
  const after = have == null ? null : have - app.dates.length

  return (
    <li className="px-4 py-3">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <div>
          <span className="font-medium text-ink">{app.userName || app.userId}</span>
          <span className="ml-2 text-xs text-ink-soft">{fmtDateSpan(app.dates)}</span>
        </div>
        <span className="text-xs text-ink-faint">
          {app.dates.length} day{app.dates.length === 1 ? '' : 's'}
          {app.type ? ` · ${LEAVE_TYPE_LABELS[app.type].toLowerCase()}` : ''}
        </span>
      </div>
      {app.reason && <p className="mt-1 text-xs text-ink-soft">“{app.reason}”</p>}
      {have != null && (
        <p className="mt-1 text-[11px] text-ink-faint">
          Balance {have} → <span className={after != null && after < 0 ? 'text-warn' : ''}>{after}</span>
          {after != null && after < 0 && ' — this takes them below zero, which is allowed'}
        </p>
      )}
      {canApprove ? (
        <>
          <input value={note} onChange={e => setNote(e.target.value)} placeholder="Note (optional)"
            maxLength={300}
            className="mt-2 w-full rounded-lg border border-line px-2 py-1 text-xs" />
          <div className="mt-2 flex flex-wrap gap-2">
            <button onClick={() => decide('approved')} disabled={busy}
              className="rounded-lg bg-good px-3 py-1.5 text-xs font-medium text-white disabled:opacity-40">
              Approve — paid leave
            </button>
            <button onClick={() => decide('rejected')} disabled={busy}
              className="rounded-lg border border-line px-3 py-1.5 text-xs font-medium text-ink-soft disabled:opacity-40">
              Reject
            </button>
          </div>
        </>
      ) : (
        // Visibility without authority: a supervisor needs to know who is asking to be off next
        // week to plan the floor, but granting it is the plant manager's call.
        <p className="mt-1.5 text-[11px] text-ink-faint">Waiting on the plant manager.</p>
      )}
      {err && <p className="mt-2 text-xs text-bad">{err}</p>}
    </li>
  )
}

export default function AttendanceQueuePage() {
  const [days, setDays] = useState<QueueDay[]>([])
  const [oldest, setOldest] = useState<string | null>(null)
  const [leaveTracking, setLeaveTracking] = useState(false)
  const [wfh, setWfh] = useState<AttendanceDay[]>([])
  const [leaveApps, setLeaveApps] = useState<LeaveApplication[]>([])
  const [leaveBalances, setLeaveBalances] = useState<Record<string, LeaveBalance>>({})
  const [canApproveLeave, setCanApproveLeave] = useState(false)
  const [loading, setLoading] = useState(true)
  const [err, setErr] = useState('')

  const load = useCallback(async () => {
    setErr('')
    try {
      const [r, w, l] = await Promise.all([fetchQueue(), fetchWfhQueue(), fetchLeaveQueue()])
      setDays(r.days); setOldest(r.oldest); setLeaveTracking(r.leaveTracking)
      setWfh(w.days)
      setLeaveApps(groupApplications(l.days))
      setLeaveBalances(l.balances)
      setCanApproveLeave(l.canApprove)
    } catch (e) {
      setErr(apiErrorMessage(e))
    } finally { setLoading(false) }
  }, [])
  useEffect(() => { void load() }, [load])

  // Optimistic removal — a cleared day should leave the list instantly, or clearing twenty of them
  // feels like twenty round trips.
  const clear = (id: string) => setDays(ds => ds.filter(d => d._id !== id))

  const byDate = useMemo(() => {
    const m = new Map<string, QueueDay[]>()
    for (const d of days) m.set(d.date, [...(m.get(d.date) ?? []), d])
    return [...m.entries()]
  }, [days])

  // A backlog means the daily habit has lapsed — which is the failure mode that turns month close
  // back into guesswork, so it's called out rather than left to be inferred from a long list.
  const backlogDays = oldest
    ? Math.round((Date.now() - Date.parse(`${oldest}T00:00:00Z`)) / 86_400_000)
    : 0

  if (loading) return <div className="p-4 text-sm text-ink-soft">Loading…</div>

  return (
    <div className="min-h-screen bg-surface-alt p-4 max-w-2xl mx-auto space-y-4">
      <div className="flex items-center gap-2">
        <CalendarClock className="h-5 w-5 text-ink-soft" />
        <h1 className="font-semibold text-ink">Attendance to confirm</h1>
      </div>

      {err && <p className="text-sm text-bad">{err}</p>}

      {/* Leave applications first: a WFH claim is about a day that has already passed, while a
          leave application is usually about one that has not — deciding it late is the one that
          leaves somebody not knowing whether to come in. */}
      {leaveApps.length > 0 && (
        <div className="overflow-hidden rounded-lg bg-surface shadow-sm">
          <div className="flex items-center gap-2 border-b border-line-soft px-4 py-2">
            <CalendarHeart className="h-4 w-4 text-ink-soft" />
            <p className="text-sm font-medium text-ink-soft">
              Leave · {leaveApps.length} to decide
            </p>
          </div>
          <ul className="divide-y divide-line">
            {leaveApps.map(a => (
              <LeaveCard key={a.groupId} app={a} balance={leaveBalances[a.userId]}
                canApprove={canApproveLeave}
                onDone={() => setLeaveApps(as => as.filter(x => x.groupId !== a.groupId))} />
            ))}
          </ul>
        </div>
      )}

      {wfh.length > 0 && (
        <div className="overflow-hidden rounded-lg bg-surface shadow-sm">
          <div className="flex items-center gap-2 border-b border-line-soft px-4 py-2">
            <Home className="h-4 w-4 text-ink-soft" />
            <p className="text-sm font-medium text-ink-soft">
              Work from home · {wfh.length} to decide
            </p>
          </div>
          <ul className="divide-y divide-line">
            {wfh.map(d => (
              <WfhCard key={d._id} day={d}
                onDone={() => setWfh(ws => ws.filter(w => w._id !== d._id))} />
            ))}
          </ul>
        </div>
      )}

      {days.length === 0 && wfh.length === 0 && leaveApps.length === 0 && !err && (
        <div className="rounded-lg bg-surface p-6 text-center shadow-sm">
          <Check className="mx-auto h-6 w-6 text-good" />
          <p className="mt-2 text-sm text-ink-soft">Nothing to confirm.</p>
          <p className="text-xs text-ink-faint">Every day up to yesterday is accounted for.</p>
        </div>
      )}

      {days.length > 0 && (
        <>
          <div className="rounded-lg bg-surface p-4 shadow-sm">
            <p className="text-lg font-semibold tabular-nums text-ink">{days.length}</p>
            <p className="text-[11px] text-ink-faint">
              day{days.length > 1 ? 's' : ''} awaiting a decision
              {backlogDays > 3 && (
                <span className="text-warn"> · oldest is {backlogDays} days back</span>
              )}
            </p>
          </div>

          {byDate.map(([date, rows]) => (
            <div key={date} className="overflow-hidden rounded-lg bg-surface shadow-sm">
              <div className="border-b border-line-soft px-4 py-2">
                <p className="text-sm font-medium text-ink-soft">{fmtDate(date)}</p>
              </div>
              <ul className="divide-y divide-line">
                {rows.map(d => <DayCard key={d._id} day={d} leaveTracking={leaveTracking} onDone={() => clear(d._id)} />)}
              </ul>
            </div>
          ))}
        </>
      )}
    </div>
  )
}
