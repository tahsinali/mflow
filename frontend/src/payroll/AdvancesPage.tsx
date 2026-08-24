import { useCallback, useEffect, useState } from 'react'
import { HandCoins } from 'lucide-react'
import { apiErrorMessage } from '../api/client'
import { fetchWageWorkers, type WageWorker } from '../reports/api'
import { fetchAdvances, addAdvance, rupees, type Advance } from './api'

// Worker advances — cash paid ahead of wages, and what is still owed.
//
// An advance is NOT an expense. The wage is the mill's cost; the advance is that same money paid
// early. Recording it here as a receivable against the worker (rather than as a cost) is what keeps
// labour cost from being counted twice. It is recovered at month close, where the ops manager
// enters how much to take back — capped at both the outstanding balance and the worker's net pay.

const today = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' })

export default function AdvancesPage() {
  const [advances, setAdvances] = useState<Advance[]>([])
  const [workers, setWorkers] = useState<WageWorker[]>([])
  const [loading, setLoading] = useState(true)
  const [err, setErr] = useState('')

  const [userId, setUserId] = useState('')
  const [amount, setAmount] = useState('')
  const [paidOn, setPaidOn] = useState(today())
  const [paidVia, setPaidVia] = useState('cash')
  const [note, setNote] = useState('')
  const [saving, setSaving] = useState(false)

  const load = useCallback(async () => {
    setErr('')
    try {
      const [a, w] = await Promise.all([fetchAdvances(), fetchWageWorkers().catch(() => ({ workers: [] }))])
      setAdvances(a.advances); setWorkers(w.workers)
    } catch (e) { setErr(apiErrorMessage(e)) }
    finally { setLoading(false) }
  }, [])
  useEffect(() => { void load() }, [load])

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    if (!userId || !amount) return
    setSaving(true); setErr('')
    try {
      await addAdvance({ userId, amount: Number(amount), paidOn, paidVia, note: note || undefined })
      setUserId(''); setAmount(''); setNote('')
      await load()
    } catch (e) { setErr(apiErrorMessage(e)) }
    finally { setSaving(false) }
  }

  if (loading) return <div className="p-4 text-sm text-ink-soft">Loading…</div>

  const outstanding = advances.filter(a => a.status === 'outstanding')
  const totalOwed = outstanding.reduce((s, a) => s + a.outstanding, 0)

  return (
    <div className="min-h-screen bg-surface-alt p-4 max-w-2xl mx-auto space-y-4">
      <div className="flex items-center gap-2">
        <HandCoins className="h-5 w-5 text-ink-soft" />
        <h1 className="font-semibold text-ink">Worker Advances</h1>
      </div>

      {err && <p className="text-sm text-bad">{err}</p>}

      <div className="rounded-lg bg-surface p-4 shadow-sm">
        <p className="text-[11px] text-ink-faint">Outstanding across {outstanding.length} advance{outstanding.length === 1 ? '' : 's'}</p>
        <p className="text-lg font-semibold tabular-nums text-ink">{rupees(totalOwed)}</p>
        <p className="mt-1 text-[11px] text-ink-faint">
          Recovered at month close, on the payout sheet — never automatically.
        </p>
      </div>

      <form onSubmit={submit} className="flex flex-wrap items-end gap-2 rounded-lg bg-surface p-4 shadow-sm">
        <div className="flex flex-col gap-1">
          <label className="text-[11px] text-ink-faint">Worker</label>
          <select value={userId} onChange={e => setUserId(e.target.value)}
            className="w-44 rounded-lg border border-line bg-surface px-3 py-2 text-sm">
            <option value="">Select…</option>
            {workers.map(w => <option key={w.userId} value={w.userId}>{w.name}</option>)}
          </select>
        </div>
        <div className="flex flex-col gap-1">
          <label className="text-[11px] text-ink-faint">Amount (₹)</label>
          <input type="number" min="1" value={amount} onChange={e => setAmount(e.target.value)}
            className="w-28 rounded-lg border border-line px-3 py-2 text-right text-sm tabular-nums" />
        </div>
        <div className="flex flex-col gap-1">
          <label className="text-[11px] text-ink-faint">Paid on</label>
          <input type="date" value={paidOn} onChange={e => setPaidOn(e.target.value)}
            className="rounded-lg border border-line px-3 py-2 text-sm" />
        </div>
        <div className="flex flex-col gap-1">
          <label className="text-[11px] text-ink-faint">Via</label>
          <select value={paidVia} onChange={e => setPaidVia(e.target.value)}
            className="rounded-lg border border-line bg-surface px-3 py-2 text-sm">
            {['cash', 'bank', 'upi', 'card', 'other'].map(v => <option key={v} value={v}>{v}</option>)}
          </select>
        </div>
        <input value={note} onChange={e => setNote(e.target.value)} placeholder="Note (optional)"
          className="min-w-[8rem] flex-1 rounded-lg border border-line px-3 py-2 text-sm" />
        <button type="submit" disabled={saving || !userId || !amount}
          className="rounded-lg bg-ink px-4 py-2 text-sm font-medium text-white disabled:opacity-40">
          {saving ? 'Saving…' : 'Record advance'}
        </button>
      </form>

      <div className="overflow-hidden rounded-lg bg-surface shadow-sm">
        <div className="border-b border-line-soft px-4 py-2"><p className="text-sm font-medium text-ink-soft">All advances</p></div>
        <div className="divide-y divide-line">
          {advances.length === 0 && <p className="px-4 py-6 text-center text-sm text-ink-faint">No advances recorded.</p>}
          {advances.map(a => (
            <div key={a._id} className="flex items-center gap-3 px-4 py-2.5">
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm text-ink">{a.userName}</p>
                <p className="text-[11px] text-ink-faint">
                  {rupees(a.amount)} on {new Date(a.paidOn).toLocaleDateString('en-IN')} · {a.paidVia}
                  {a.recoveries.length > 0 && <> · recovered {a.recoveries.map(r => `${rupees(r.amount)} in ${r.month}`).join(', ')}</>}
                  {a.note && <> · {a.note}</>}
                </p>
              </div>
              <div className="shrink-0 text-right">
                <p className={`text-sm font-semibold tabular-nums ${a.status === 'cleared' ? 'text-ink-faint' : 'text-ink'}`}>
                  {rupees(a.outstanding)}
                </p>
                <p className="text-[10px] text-ink-faint">{a.status === 'cleared' ? 'cleared' : 'outstanding'}</p>
              </div>
            </div>
          ))}
        </div>
      </div>
    </div>
  )
}
