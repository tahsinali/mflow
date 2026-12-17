import { useCallback, useEffect, useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import { Timer } from 'lucide-react'
import { apiErrorMessage } from '../api/client'
import { fetchOt, decideOt, currentMonth, fmtHours, type OtDay } from './api'

// Overtime approval. Only approved overtime is ever paid, and undecided overtime BLOCKS month close
// — so this queue has to reach empty before payout. That strictness is deliberate: left alone,
// undecided overtime is either silently forfeited (the worker loses) or silently paid (the mill
// does), and neither shows up anywhere.
//
// Approval is partial-able: a supervisor can approve 60 of 90 recorded minutes. It can never exceed
// what the punches recorded — the server caps it, so this screen cannot invent pay.
//
// Three states, not two: 'pending' (never decided) and 'sent_back' (decided once, kicked back for a
// correction) are both UNSETTLED — both keep the month from closing. 'approved'/'rejected' are
// settled. canApprove (from the server) tells this screen whether the caller may decide at all, and each
// day's decideBlock whether they may decide that one: a supervisor can't decide a day they marked or their own.

const isUnsettled = (s: OtDay['otStatus']) => s === 'pending' || s === 'sent_back'

// Punch times in the mill's local time. A shift is filed under the date it STARTED, so a punch-out
// on a later date says so — otherwise a 4 pm → 7 am night shift reads like a 15-hour error.
const istTime = (iso: string) =>
  new Date(iso).toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: 'numeric', minute: '2-digit', hour12: true })
const istDate = (iso: string) => new Date(iso).toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' })

function PunchTimes({ day }: { day: OtDay }) {
  if (!day.firstInAt && !day.lastOutAt) {
    return <p className="mt-0.5 text-xs text-ink-faint">No punches this day</p>
  }
  const outDate = day.lastOutAt ? istDate(day.lastOutAt) : ''
  const nextDay = outDate && outDate !== day.date
  return (
    <p className="mt-0.5 text-xs text-ink-soft tabular-nums">
      In {day.firstInAt ? istTime(day.firstInAt) : '—'} → Out {day.lastOutAt ? istTime(day.lastOutAt) : '—'}
      {nextDay && <span className="text-warn"> on {new Date(`${outDate}T12:00:00Z`).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', timeZone: 'UTC' })}</span>}
    </p>
  )
}

function OtRow({ day, canApprove, onDone }: { day: OtDay; canApprove: boolean; onDone: () => void }) {
  const [minutes, setMinutes] = useState(String(day.otMinutes))
  const [note, setNote] = useState('')
  const [reason, setReason] = useState('')
  const [showSendBack, setShowSendBack] = useState(false)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')

  async function decide(action: 'approve' | 'send_back' | 'reject') {
    if (action === 'send_back' && !reason.trim()) return
    setBusy(true); setErr('')
    try {
      await decideOt(day._id, {
        action,
        minutes: action === 'approve' ? Number(minutes) : undefined,
        note: note || undefined,
        reason: action === 'send_back' ? reason.trim() : undefined,
      })
      onDone()
    } catch (e) { setErr(apiErrorMessage(e)); setBusy(false) }
  }

  const unsettled = isUnsettled(day.otStatus)

  return (
    <li className="px-4 py-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <span className="font-medium text-ink">{day.userName}</span>
          <span className="ml-2 text-xs text-ink-soft">{day.date}</span>
        </div>
        <div className="text-xs text-ink-soft">
          Worked {fmtHours(day.workedMinutes)} · <span className="text-warn">OT {fmtHours(day.otMinutes)}</span>
        </div>
      </div>

      <PunchTimes day={day} />

      {/* Who typed this in, and how — matters most to an approver deciding whether to trust it, and
          to a marker reading their own send-back. */}
      <p className="mt-0.5 text-[11px] text-ink-faint">
        {day.otSource === 'human' ? 'Typed in' : 'From punches'}
        {day.submittedByName && <> by {day.submittedByName}</>}
      </p>

      {day.otStatus === 'sent_back' && day.sendBackReason && (
        <p className="mt-1 rounded-lg bg-warn-soft px-2 py-1 text-xs text-warn">
          Sent back: {day.sendBackReason}
        </p>
      )}

      {!unsettled ? (
        <p className="mt-1 text-xs text-ink-soft">
          {day.otStatus === 'approved'
            ? <>Approved {fmtHours(day.decision?.minutes ?? 0)}</>
            : 'Rejected'}
          {day.decision?.byName && <> · {day.decision.byName}</>}
          {day.decision?.note && <> · {day.decision.note}</>}
        </p>
      ) : !canApprove || day.decideBlock ? (
        <p className="mt-1 text-xs text-ink-faint">
          {day.otStatus === 'sent_back' ? 'Fix and re-mark, or wait for another look.'
            : day.decideBlock === 'own_submission' ? 'You marked this — another approver decides it.'
            : day.decideBlock === 'own_ot' ? 'Your own overtime — another approver decides it.'
            : 'Awaiting an approver.'}
        </p>
      ) : (
        <div className="mt-2 space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            <label className="text-[11px] text-ink-faint">Approve</label>
            <input type="number" min={0} max={day.otMinutes} value={minutes} onChange={e => setMinutes(e.target.value)}
              className="w-20 rounded-lg border border-line px-2 py-1 text-xs text-right tabular-nums" />
            <span className="text-[11px] text-ink-faint">of {day.otMinutes} min</span>
            <input value={note} onChange={e => setNote(e.target.value)} placeholder="Note (optional)"
              className="flex-1 min-w-[10rem] rounded-lg border border-line px-2 py-1 text-xs" />
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button onClick={() => decide('approve')} disabled={busy}
              className="rounded-lg bg-good px-3 py-1.5 text-xs font-medium text-white disabled:opacity-40">Approve</button>
            <button onClick={() => setShowSendBack(v => !v)} disabled={busy}
              className="rounded-lg border border-warn px-3 py-1.5 text-xs font-medium text-warn disabled:opacity-40">Send back</button>
            <button onClick={() => decide('reject')} disabled={busy}
              className="rounded-lg border border-line px-3 py-1.5 text-xs font-medium text-ink-soft disabled:opacity-40">Reject</button>
          </div>
          {showSendBack && (
            <div className="flex flex-wrap items-center gap-2 rounded-lg bg-warn-soft p-2">
              <input value={reason} onChange={e => setReason(e.target.value)} placeholder="Reason (required) — what to fix"
                className="flex-1 min-w-[10rem] rounded-lg border border-warn bg-surface px-2 py-1 text-xs" />
              <button onClick={() => decide('send_back')} disabled={busy || !reason.trim()}
                className="rounded-lg bg-warn px-3 py-1.5 text-xs font-medium text-white disabled:opacity-40">Confirm send back</button>
            </div>
          )}
        </div>
      )}
      {err && <p className="mt-1 text-xs text-bad">{err}</p>}
    </li>
  )
}

export default function OvertimePage() {
  const [params, setParams] = useSearchParams()
  const month = params.get('month') || currentMonth()
  const [days, setDays] = useState<OtDay[]>([])
  const [canApprove, setCanApprove] = useState(false)
  const [loading, setLoading] = useState(true)
  const [err, setErr] = useState('')

  const load = useCallback(async () => {
    setErr('')
    try {
      const r = await fetchOt(month)
      setDays(r.days)
      setCanApprove(r.canApprove)
    }
    catch (e) { setErr(apiErrorMessage(e)) }
    finally { setLoading(false) }
  }, [month])
  useEffect(() => { setLoading(true); void load() }, [load])

  if (loading) return <div className="p-4 text-sm text-ink-soft">Loading…</div>

  const unsettled = days.filter(d => isUnsettled(d.otStatus))
  const sentBack = unsettled.filter(d => d.otStatus === 'sent_back')
  const settled = days.filter(d => !isUnsettled(d.otStatus))

  return (
    <div className="min-h-screen bg-surface-alt p-4 max-w-2xl mx-auto space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <Timer className="h-5 w-5 text-ink-soft" />
        <h1 className="font-semibold text-ink">Overtime</h1>
        <input type="month" value={month} onChange={e => setParams({ month: e.target.value })}
          className="rounded-lg border border-line px-2 py-1 text-sm" />
      </div>

      {!canApprove && (
        <p className="text-[11px] text-ink-faint">
          Read-only — you can mark overtime but not approve it. Plant manager, HR and supervisors decide.
        </p>
      )}

      {err && <p className="text-sm text-bad">{err}</p>}

      <div className="rounded-lg bg-surface p-4 shadow-sm">
        <p className="text-lg font-semibold tabular-nums text-ink">{unsettled.length}</p>
        <p className="text-[11px] text-ink-faint">
          undecided{sentBack.length > 0 && <>, {sentBack.length} sent back</>} ·{' '}
          {unsettled.length > 0 ? 'the month cannot be closed until every one is decided' : 'nothing blocking close'}
        </p>
      </div>

      {unsettled.length > 0 && (
        <div className="overflow-hidden rounded-lg bg-surface shadow-sm">
          <div className="border-b border-line-soft px-4 py-2">
            <p className="text-sm font-medium text-ink-soft">
              {canApprove ? 'Awaiting a decision' : 'Awaiting an approver'}
            </p>
          </div>
          <ul className="divide-y divide-line">
            {unsettled.map(d => <OtRow key={d._id} day={d} canApprove={canApprove} onDone={load} />)}
          </ul>
        </div>
      )}

      {settled.length > 0 && (
        <div className="overflow-hidden rounded-lg bg-surface shadow-sm">
          <div className="border-b border-line-soft px-4 py-2"><p className="text-sm font-medium text-ink-soft">Decided</p></div>
          <ul className="divide-y divide-line">
            {settled.map(d => <OtRow key={d._id} day={d} canApprove={canApprove} onDone={load} />)}
          </ul>
        </div>
      )}

      {days.length === 0 && (
        <p className="rounded-lg bg-surface p-6 text-center text-sm text-ink-faint shadow-sm">
          No overtime recorded in {month}.
        </p>
      )}
    </div>
  )
}
