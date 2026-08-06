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

const lastMonth = () => {
  const d = new Date()
  d.setDate(0)
  return d.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }).slice(0, 7)
}

function OtRow({ day, onDone }: { day: OtDay; onDone: () => void }) {
  const [minutes, setMinutes] = useState(String(day.otMinutes))
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')

  async function decide(action: 'approved' | 'rejected') {
    setBusy(true); setErr('')
    try {
      await decideOt(day._id, { action, minutes: action === 'approved' ? Number(minutes) : undefined, note: note || undefined })
      onDone()
    } catch (e) { setErr(apiErrorMessage(e)); setBusy(false) }
  }

  const decided = day.otStatus === 'approved' || day.otStatus === 'rejected'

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

      {decided ? (
        <p className="mt-1 text-xs text-gray-500">
          {day.otStatus === 'approved'
            ? <>Approved {fmtHours(day.decision?.minutes ?? 0)}</>
            : 'Rejected'}
          {day.decision?.byName && <> · {day.decision.byName}</>}
          {day.decision?.note && <> · {day.decision.note}</>}
        </p>
      ) : (
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <label className="text-[11px] text-gray-400">Approve</label>
          <input type="number" min={0} max={day.otMinutes} value={minutes} onChange={e => setMinutes(e.target.value)}
            className="w-20 rounded-lg border border-gray-200 px-2 py-1 text-xs text-right tabular-nums" />
          <span className="text-[11px] text-gray-400">of {day.otMinutes} min</span>
          <input value={note} onChange={e => setNote(e.target.value)} placeholder="Note (optional)"
            className="flex-1 min-w-[10rem] rounded-lg border border-gray-200 px-2 py-1 text-xs" />
          <button onClick={() => decide('approved')} disabled={busy}
            className="rounded-lg bg-teal-600 px-3 py-1.5 text-xs font-medium text-white disabled:opacity-40">Approve</button>
          <button onClick={() => decide('rejected')} disabled={busy}
            className="rounded-lg border border-gray-200 px-3 py-1.5 text-xs font-medium text-gray-600 disabled:opacity-40">Reject</button>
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
  const [loading, setLoading] = useState(true)
  const [err, setErr] = useState('')

  const load = useCallback(async () => {
    setErr('')
    try { setDays((await fetchOt(month)).days) }
    catch (e) { setErr(apiErrorMessage(e)) }
    finally { setLoading(false) }
  }, [month])
  useEffect(() => { setLoading(true); void load() }, [load])

  if (loading) return <div className="p-4 text-sm text-gray-500">Loading…</div>

  const pending = days.filter(d => d.otStatus === 'pending')
  const decided = days.filter(d => d.otStatus !== 'pending')

  return (
    <div className="min-h-screen bg-gray-50 p-4 max-w-2xl mx-auto space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <Timer className="h-5 w-5 text-gray-500" />
        <h1 className="font-semibold text-gray-900">Overtime</h1>
        <input type="month" value={month} onChange={e => setParams({ month: e.target.value })}
          className="rounded-lg border border-gray-200 px-2 py-1 text-sm" />
      </div>

      {err && <p className="text-sm text-red-600">{err}</p>}

      <div className="rounded-lg bg-white p-4 shadow-sm">
        <p className="text-lg font-semibold tabular-nums text-gray-900">{pending.length}</p>
        <p className="text-[11px] text-gray-400">
          undecided · {pending.length > 0 ? 'the month cannot be closed until every one is decided' : 'nothing blocking close'}
        </p>
      </div>

      {pending.length > 0 && (
        <div className="overflow-hidden rounded-lg bg-white shadow-sm">
          <div className="border-b border-gray-100 px-4 py-2"><p className="text-sm font-medium text-gray-700">Awaiting a decision</p></div>
          <ul className="divide-y divide-gray-100">
            {pending.map(d => <OtRow key={d._id} day={d} onDone={load} />)}
          </ul>
        </div>
      )}

      {decided.length > 0 && (
        <div className="overflow-hidden rounded-lg bg-white shadow-sm">
          <div className="border-b border-gray-100 px-4 py-2"><p className="text-sm font-medium text-gray-700">Decided</p></div>
          <ul className="divide-y divide-gray-100">
            {decided.map(d => <OtRow key={d._id} day={d} onDone={load} />)}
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
