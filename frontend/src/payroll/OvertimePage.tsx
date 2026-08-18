import { useCallback, useEffect, useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import { Timer } from 'lucide-react'
import { apiErrorMessage } from '../api/client'
import { fetchOt, decideOt, fmtHours, type OtDay } from './api'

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
// settled. canApprove (from the server) tells this screen whether the caller may decide at all: a
// marker (who typed the minutes in) can only watch the queue, not act on it.

const lastMonth = () => {
  const d = new Date()
  d.setDate(0)
  return d.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }).slice(0, 7)
}

const isUnsettled = (s: OtDay['otStatus']) => s === 'pending' || s === 'sent_back'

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
          <span className="font-medium text-gray-900">{day.userName}</span>
          <span className="ml-2 text-xs text-gray-500">{day.date}</span>
        </div>
        <div className="text-xs text-gray-500">
          Worked {fmtHours(day.workedMinutes)} · <span className="text-amber-700">OT {fmtHours(day.otMinutes)}</span>
        </div>
      </div>

      {/* Who typed this in, and how — matters most to an approver deciding whether to trust it, and
          to a marker reading their own send-back. */}
      <p className="mt-0.5 text-[11px] text-gray-400">
        {day.otSource === 'human' ? 'Typed in' : 'From punches'}
        {day.submittedByName && <> by {day.submittedByName}</>}
      </p>

      {day.otStatus === 'sent_back' && day.sendBackReason && (
        <p className="mt-1 rounded-lg bg-amber-50 px-2 py-1 text-xs text-amber-800">
          Sent back: {day.sendBackReason}
        </p>
      )}

      {!unsettled ? (
        <p className="mt-1 text-xs text-gray-500">
          {day.otStatus === 'approved'
            ? <>Approved {fmtHours(day.decision?.minutes ?? 0)}</>
            : 'Rejected'}
          {day.decision?.byName && <> · {day.decision.byName}</>}
          {day.decision?.note && <> · {day.decision.note}</>}
        </p>
      ) : !canApprove ? (
        <p className="mt-1 text-xs text-gray-400">
          {day.otStatus === 'sent_back' ? 'Fix and re-mark, or wait for another look.' : 'Awaiting an approver.'}
        </p>
      ) : (
        <div className="mt-2 space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            <label className="text-[11px] text-gray-400">Approve</label>
            <input type="number" min={0} max={day.otMinutes} value={minutes} onChange={e => setMinutes(e.target.value)}
              className="w-20 rounded-lg border border-gray-200 px-2 py-1 text-xs text-right tabular-nums" />
            <span className="text-[11px] text-gray-400">of {day.otMinutes} min</span>
            <input value={note} onChange={e => setNote(e.target.value)} placeholder="Note (optional)"
              className="flex-1 min-w-[10rem] rounded-lg border border-gray-200 px-2 py-1 text-xs" />
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button onClick={() => decide('approve')} disabled={busy}
              className="rounded-lg bg-teal-600 px-3 py-1.5 text-xs font-medium text-white disabled:opacity-40">Approve</button>
            <button onClick={() => setShowSendBack(v => !v)} disabled={busy}
              className="rounded-lg border border-amber-300 px-3 py-1.5 text-xs font-medium text-amber-800 disabled:opacity-40">Send back</button>
            <button onClick={() => decide('reject')} disabled={busy}
              className="rounded-lg border border-gray-200 px-3 py-1.5 text-xs font-medium text-gray-600 disabled:opacity-40">Reject</button>
          </div>
          {showSendBack && (
            <div className="flex flex-wrap items-center gap-2 rounded-lg bg-amber-50 p-2">
              <input value={reason} onChange={e => setReason(e.target.value)} placeholder="Reason (required) — what to fix"
                className="flex-1 min-w-[10rem] rounded-lg border border-amber-200 bg-white px-2 py-1 text-xs" />
              <button onClick={() => decide('send_back')} disabled={busy || !reason.trim()}
                className="rounded-lg bg-amber-600 px-3 py-1.5 text-xs font-medium text-white disabled:opacity-40">Confirm send back</button>
            </div>
          )}
        </div>
      )}
      {err && <p className="mt-1 text-xs text-red-600">{err}</p>}
    </li>
  )
}

export default function OvertimePage() {
  const [params, setParams] = useSearchParams()
  const month = params.get('month') || lastMonth()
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

  if (loading) return <div className="p-4 text-sm text-gray-500">Loading…</div>

  const unsettled = days.filter(d => isUnsettled(d.otStatus))
  const sentBack = unsettled.filter(d => d.otStatus === 'sent_back')
  const settled = days.filter(d => !isUnsettled(d.otStatus))

  return (
    <div className="min-h-screen bg-gray-50 p-4 max-w-2xl mx-auto space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <Timer className="h-5 w-5 text-gray-500" />
        <h1 className="font-semibold text-gray-900">Overtime</h1>
        <input type="month" value={month} onChange={e => setParams({ month: e.target.value })}
          className="rounded-lg border border-gray-200 px-2 py-1 text-sm" />
      </div>

      {!canApprove && (
        <p className="text-[11px] text-gray-400">
          Read-only — you can mark overtime but not approve it. Only plant/ops managers decide.
        </p>
      )}

      {err && <p className="text-sm text-red-600">{err}</p>}

      <div className="rounded-lg bg-white p-4 shadow-sm">
        <p className="text-lg font-semibold tabular-nums text-gray-900">{unsettled.length}</p>
        <p className="text-[11px] text-gray-400">
          undecided{sentBack.length > 0 && <>, {sentBack.length} sent back</>} ·{' '}
          {unsettled.length > 0 ? 'the month cannot be closed until every one is decided' : 'nothing blocking close'}
        </p>
      </div>

      {unsettled.length > 0 && (
        <div className="overflow-hidden rounded-lg bg-white shadow-sm">
          <div className="border-b border-gray-100 px-4 py-2">
            <p className="text-sm font-medium text-gray-700">
              {canApprove ? 'Awaiting a decision' : 'Awaiting an approver'}
            </p>
          </div>
          <ul className="divide-y divide-gray-100">
            {unsettled.map(d => <OtRow key={d._id} day={d} canApprove={canApprove} onDone={load} />)}
          </ul>
        </div>
      )}

      {settled.length > 0 && (
        <div className="overflow-hidden rounded-lg bg-white shadow-sm">
          <div className="border-b border-gray-100 px-4 py-2"><p className="text-sm font-medium text-gray-700">Decided</p></div>
          <ul className="divide-y divide-gray-100">
            {settled.map(d => <OtRow key={d._id} day={d} canApprove={canApprove} onDone={load} />)}
          </ul>
        </div>
      )}

      {days.length === 0 && (
        <p className="rounded-lg bg-white p-6 text-center text-sm text-gray-400 shadow-sm">
          No overtime recorded in {month}.
        </p>
      )}
    </div>
  )
}
