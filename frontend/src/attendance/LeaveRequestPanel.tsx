import { useCallback, useEffect, useState } from 'react'
import { CalendarHeart } from 'lucide-react'
import { apiErrorMessage } from '../api/client'
import {
  requestLeave, fetchMyLeaveRequests, withdrawLeave, fetchMyLeave, groupApplications, fmtDateSpan,
  LEAVE_TYPE_LABELS, type LeaveType, type LeaveApplication, type LeaveBalance,
} from './api'

// The worker's own leave application, on the punch screen.
//
// Before this existed (2026-09-21) leave was only ever recorded BACKWARDS — a supervisor
// dispositioning a day somebody had already missed. That is the right shape for an absence
// discovered after the fact and the wrong one for a day being planned, and it left the worker with
// no say in which balance their day came out of. Here they choose.
//
// A request is NOT a decision. It goes to the plant manager, and only their approval makes the day
// paid leave and spends the balance. Said plainly, so nobody stays home on the strength of having
// asked.

const STATE_LABELS: Record<string, string> = {
  pending: 'Waiting for approval',
  approved: 'Approved',
  rejected: 'Not approved',
  withdrawn: 'Cancelled',
}

const STATE_CLASS: Record<string, string> = {
  pending: 'text-warn',
  approved: 'text-good',
  rejected: 'text-bad',
  withdrawn: 'text-ink-faint',
}

const shiftDate = (date: string, days: number) =>
  new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10)

const fmtDays = (n: number) => (Number.isInteger(n) ? String(n) : n.toFixed(1))

// The server's refusals in the worker's own terms. Every one is a real rule, so every one gets a
// sentence saying what to do instead — a bare code on a phone is a dead end.
const REFUSALS: Record<string, string> = {
  day_has_punches: 'You punched in on one of those days, so it is already recorded as attendance.',
  already_decided: 'One of those days has already been decided. Ask your supervisor to change it.',
  already_requested: 'You have already applied for one of those days.',
  wfh_pending: 'One of those days is already waiting on a work-from-home decision.',
  month_closed: 'That month has already been paid, so it can no longer be changed.',
  monthly_only: 'Leave balances do not apply to daily-wage work. Ask your supervisor to record the day instead.',
  not_enrolled: 'You are not on the payroll register.',
  leave_tracking_off: 'Leave balances are not switched on yet. Ask HR.',
  no_working_days: 'Those are all days you already have off.',
  too_old: 'That is before this month. Ask your supervisor to record the day instead.',
  too_far_ahead: 'That is too far ahead to apply for yet.',
  range_too_long: 'That is more than a month at once — apply for a shorter stretch, or speak to HR.',
  invalid_range: 'The last day is before the first day.',
}

export default function LeaveRequestPanel({ today, onChanged }: {
  today: string
  onChanged: () => void
}) {
  const [open, setOpen] = useState(false)
  const [from, setFrom] = useState(today)
  const [to, setTo] = useState(today)
  const [type, setType] = useState<LeaveType>('casual')
  const [reason, setReason] = useState('')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  const [skipped, setSkipped] = useState<string[]>([])
  const [mine, setMine] = useState<LeaveApplication[]>([])
  const [balance, setBalance] = useState<LeaveBalance | null>(null)

  const load = useCallback(async () => {
    // Both are context around the form, never the feature — a failure to load them must not stop
    // somebody applying for leave.
    try { setMine(groupApplications((await fetchMyLeaveRequests()).days)) } catch { /* context */ }
    try { setBalance((await fetchMyLeave()).balance) } catch { /* context */ }
  }, [])
  useEffect(() => { void load() }, [load])

  // The first of the current month: the server's own backdating floor. A day earlier than that is
  // an absence that already happened, and that belongs to whoever confirms attendance.
  const minDate = `${today.slice(0, 7)}-01`

  async function submit() {
    setBusy(true); setErr(''); setSkipped([])
    try {
      const r = await requestLeave({ from, to, leaveType: type, reason: reason || undefined })
      setOpen(false); setReason('')
      setSkipped(r.skipped)
      await load()
      onChanged()
    } catch (e) {
      const raw = apiErrorMessage(e)
      const key = Object.keys(REFUSALS).find(k => raw.includes(k))
      setErr(key ? REFUSALS[key] : raw)
    } finally { setBusy(false) }
  }

  async function cancel(groupId: string) {
    setBusy(true); setErr('')
    try { await withdrawLeave(groupId); await load(); onChanged() }
    catch (e) { setErr(apiErrorMessage(e)) }
    finally { setBusy(false) }
  }

  return (
    <div className="mt-4">
      {!open ? (
        <button
          onClick={() => { setOpen(true); setErr(''); setFrom(today); setTo(today) }}
          className="flex w-full items-center justify-center gap-2 rounded-lg border border-line px-3 py-2.5 text-sm font-medium text-ink-soft hover:bg-surface-alt"
        >
          <CalendarHeart size={15} /> Apply for leave
        </button>
      ) : (
        <div className="space-y-2 rounded-lg border border-line bg-surface p-3">
          <p className="text-sm font-medium text-ink">Apply for leave</p>
          <p className="text-xs text-ink-soft">
            The plant manager has to approve it. Until then the day is not granted.
          </p>

          {/* The balance, stated before they choose — not as a limit. A balance is allowed to go
              negative (the approver decides on judgement, not on the ledger), so this informs the
              choice rather than blocking it. */}
          <div className="flex flex-wrap gap-2">
            {(Object.keys(LEAVE_TYPE_LABELS) as LeaveType[]).map(t => (
              <button key={t} onClick={() => setType(t)}
                className={`rounded-lg border px-2.5 py-1.5 text-xs font-medium ${type === t
                  ? 'border-ink bg-ink text-canvas' : 'border-line text-ink-soft'}`}>
                {LEAVE_TYPE_LABELS[t]}
                {balance && (
                  <span className={type === t ? ' opacity-80' : ' text-ink-faint'}>
                    {' '}· {fmtDays(t === 'casual' ? balance.casual : balance.annual)} left
                  </span>
                )}
              </button>
            ))}
          </div>

          <div className="flex flex-wrap items-end gap-2">
            <label className="text-[11px] text-ink-faint">
              From
              <input type="date" value={from} min={minDate} max={shiftDate(today, 180)}
                onChange={e => {
                  setFrom(e.target.value)
                  // Keep the range valid rather than letting the server refuse it: dragging the
                  // start past the end is a slip, not a request.
                  if (e.target.value > to) setTo(e.target.value)
                }}
                className="mt-0.5 block rounded-lg border border-line px-2 py-1.5 text-sm" />
            </label>
            <label className="text-[11px] text-ink-faint">
              To
              <input type="date" value={to} min={from} max={shiftDate(today, 180)}
                onChange={e => setTo(e.target.value)}
                className="mt-0.5 block rounded-lg border border-line px-2 py-1.5 text-sm" />
            </label>
          </div>
          <p className="text-[11px] text-ink-faint">
            Your weekly off and any holidays in the range are not counted and cost you nothing.
          </p>

          <input value={reason} onChange={e => setReason(e.target.value)}
            placeholder="Reason (optional)" maxLength={300}
            className="w-full rounded-lg border border-line px-2 py-1.5 text-sm" />

          {err && <p className="text-xs text-bad">{err}</p>}
          <div className="flex gap-2">
            <button onClick={submit} disabled={busy}
              className="rounded-lg bg-ink px-3 py-1.5 text-xs font-semibold text-canvas disabled:opacity-40">
              {busy ? 'Sending…' : 'Send for approval'}
            </button>
            <button onClick={() => setOpen(false)} className="text-xs text-ink-soft hover:underline">
              Cancel
            </button>
          </div>
        </div>
      )}

      {skipped.length > 0 && (
        <p className="mt-2 text-[11px] text-ink-soft">
          {fmtDateSpan(skipped)} {skipped.length === 1 ? 'is a day' : 'are days'} you already have
          off, so {skipped.length === 1 ? 'it was' : 'they were'} not counted.
        </p>
      )}

      {mine.length > 0 && (
        <ul className="mt-3 divide-y divide-line rounded-lg border border-line">
          {mine.slice(0, 6).map(a => (
            <li key={a.groupId} className="flex flex-wrap items-center gap-x-2 px-3 py-2 text-sm">
              <span className="text-ink">{fmtDateSpan(a.dates)}</span>
              <span className="text-xs text-ink-faint">
                {a.dates.length} day{a.dates.length === 1 ? '' : 's'}
                {a.type ? ` · ${LEAVE_TYPE_LABELS[a.type].toLowerCase()}` : ''}
              </span>
              <span className={`ml-auto text-xs ${STATE_CLASS[a.state] ?? 'text-ink-soft'}`}>
                {STATE_LABELS[a.state] ?? a.state}
              </span>
              {/* Only a PENDING application can be taken back. Once it is granted the balance has
                  moved and giving the day back is the approver's decision, not a unilateral one. */}
              {a.state === 'pending' && (
                <button onClick={() => void cancel(a.groupId)} disabled={busy}
                  className="w-full text-left text-[11px] text-ink-soft hover:underline disabled:opacity-40">
                  Cancel this application
                </button>
              )}
              {a.state === 'rejected' && a.note && (
                <p className="w-full text-[11px] text-ink-faint">“{a.note}”</p>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
