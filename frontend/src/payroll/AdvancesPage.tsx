import { useCallback, useEffect, useState } from 'react'
import { HandCoins } from 'lucide-react'
import { apiErrorMessage, apiErrorCode } from '../api/client'
import { fetchWageWorkers, type WageWorker } from '../reports/api'
import { fetchAdvances, addAdvance, editAdvance, voidAdvance, rupees, type Advance } from './api'

// Worker advances — cash paid ahead of wages, and what is still owed.
//
// An advance is NOT an expense. The wage is the mill's cost; the advance is that same money paid
// early. Recording it here as a receivable against the worker (rather than as a cost) is what keeps
// labour cost from being counted twice.
//
// Each advance carries a recovery plan: equal parts over N salary months from a start month (₹10,000
// paid 10 Oct → ₹5,000 from October's salary, ₹5,000 from November's). At month close the payout sheet
// pre-fills what the plan says is due — catching up any month that took less — and the person can still
// change it; recovery is never above the outstanding balance or the worker's net pay. An advance
// recorded wrongly can be corrected (every change is logged) or, while nothing has been recovered,
// removed with a reason.

const today = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' })
const monthLabel = (ym: string) => new Date(`${ym}-01T00:00:00Z`).toLocaleDateString('en-IN', { month: 'short', year: 'numeric', timeZone: 'UTC' })
const PAID_VIA = ['cash', 'bank', 'upi', 'card', 'other']
const EDIT_ERR: Record<string, string> = {
  amount_below_recovered: 'The amount can\'t be less than what has already been recovered from salary.',
  advance_has_recoveries: 'Part of this advance has already been recovered from a closed salary, so the worker can\'t be changed and it can\'t be removed. Correct the amount instead, or reopen that month first.',
  advance_plan_invalid: 'Recover over 1 to 24 months, from a valid month.',
  unknown_worker: 'That worker could not be found.',
}
const errText = (e: unknown) => EDIT_ERR[apiErrorCode(e)] ?? apiErrorMessage(e)

// "₹5,000 × 2 months from the Oct 2026 salary"
function planText(a: Pick<Advance, 'amount' | 'installments' | 'startMonth'>): string {
  if (!a.startMonth) return 'No recovery plan — entered by hand at month close'
  const n = a.installments || 1
  const part = Math.floor(a.amount / n)
  return n === 1 ? `All from the ${monthLabel(a.startMonth)} salary` : `${rupees(part)} × ${n} months from the ${monthLabel(a.startMonth)} salary`
}

export default function AdvancesPage() {
  const [advances, setAdvances] = useState<Advance[]>([])
  const [workers, setWorkers] = useState<WageWorker[]>([])
  const [loading, setLoading] = useState(true)
  const [err, setErr] = useState('')
  const [open, setOpen] = useState<string | null>(null)

  const [userId, setUserId] = useState('')
  const [amount, setAmount] = useState('')
  const [paidOn, setPaidOn] = useState(today())
  const [paidVia, setPaidVia] = useState('cash')
  const [note, setNote] = useState('')
  const [installments, setInstallments] = useState('1')
  const [startMonth, setStartMonth] = useState(today().slice(0, 7))
  const [startTouched, setStartTouched] = useState(false)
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
      await addAdvance({ userId, amount: Number(amount), paidOn, paidVia, note: note || undefined, installments: Number(installments) || 1, startMonth })
      setUserId(''); setAmount(''); setNote(''); setInstallments('1'); setStartTouched(false)
      await load()
    } catch (e) { setErr(errText(e)) }
    finally { setSaving(false) }
  }

  if (loading) return <div className="p-4 text-sm text-ink-soft">Loading…</div>

  const outstanding = advances.filter(a => a.status === 'outstanding')
  const totalOwed = outstanding.reduce((s, a) => s + a.outstanding, 0)
  const dueNow = outstanding.reduce((s, a) => s + (a.dueThisMonth || 0), 0)
  const preview = Number(amount) > 0 ? planText({ amount: Number(amount), installments: Number(installments) || 1, startMonth }) : null

  return (
    <div className="min-h-screen bg-surface-alt p-4 max-w-3xl mx-auto space-y-4">
      <div className="flex items-center gap-2">
        <HandCoins className="h-5 w-5 text-ink-soft" />
        <h1 className="font-semibold text-ink">Worker Advances</h1>
      </div>

      {err && <p className="text-sm text-bad">{err}</p>}

      <div className="rounded-lg bg-surface p-4 shadow-sm">
        <p className="text-[11px] text-ink-faint">Outstanding across {outstanding.length} advance{outstanding.length === 1 ? '' : 's'}</p>
        <p className="text-lg font-semibold tabular-nums text-ink">{rupees(totalOwed)}</p>
        <p className="mt-1 text-[11px] text-ink-faint">
          {dueNow > 0 ? <>The recovery plans take <b className="text-ink-soft">{rupees(dueNow)}</b> from this month's salaries. </> : null}
          Recovered at month close on the payout sheet, which pre-fills each plan's amount — you can still change it there.
        </p>
      </div>

      <form onSubmit={submit} className="space-y-2 rounded-lg bg-surface p-4 shadow-sm">
        <div className="flex flex-wrap items-end gap-2">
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
            <input type="date" value={paidOn} onChange={e => { setPaidOn(e.target.value); if (!startTouched && e.target.value) setStartMonth(e.target.value.slice(0, 7)) }}
              className="rounded-lg border border-line px-3 py-2 text-sm" />
          </div>
          <div className="flex flex-col gap-1">
            <label className="text-[11px] text-ink-faint">Via</label>
            <select value={paidVia} onChange={e => setPaidVia(e.target.value)}
              className="rounded-lg border border-line bg-surface px-3 py-2 text-sm">
              {PAID_VIA.map(v => <option key={v} value={v}>{v}</option>)}
            </select>
          </div>
        </div>
        <div className="flex flex-wrap items-end gap-2">
          <div className="flex flex-col gap-1">
            <label className="text-[11px] text-ink-faint">Recover over</label>
            <select value={installments} onChange={e => setInstallments(e.target.value)} className="rounded-lg border border-line bg-surface px-3 py-2 text-sm">
              {Array.from({ length: 12 }, (_, i) => i + 1).map(n => <option key={n} value={n}>{n} salary month{n === 1 ? '' : 's'}</option>)}
            </select>
          </div>
          <div className="flex flex-col gap-1">
            <label className="text-[11px] text-ink-faint">Starting with the salary of</label>
            <input type="month" value={startMonth} onChange={e => { setStartMonth(e.target.value); setStartTouched(true) }}
              className="rounded-lg border border-line px-3 py-2 text-sm" />
          </div>
          <input value={note} onChange={e => setNote(e.target.value)} placeholder="Note (optional)"
            className="min-w-[8rem] flex-1 rounded-lg border border-line px-3 py-2 text-sm" />
          <button type="submit" disabled={saving || !userId || !amount || !startMonth}
            className="rounded-lg bg-ink px-4 py-2 text-sm font-medium text-white disabled:opacity-40">
            {saving ? 'Saving…' : 'Record advance'}
          </button>
        </div>
        {preview && <p className="text-[11px] text-ink-soft">Plan: {preview}.</p>}
      </form>

      <div className="overflow-hidden rounded-lg bg-surface shadow-sm">
        <div className="border-b border-line-soft px-4 py-2"><p className="text-sm font-medium text-ink-soft">All advances</p></div>
        <div className="divide-y divide-line">
          {advances.length === 0 && <p className="px-4 py-6 text-center text-sm text-ink-faint">No advances recorded.</p>}
          {advances.map(a => (
            <div key={a._id}>
              <button type="button" onClick={() => setOpen(o => o === a._id ? null : a._id)} className="flex w-full items-center gap-3 px-4 py-2.5 text-left hover:bg-surface-alt/60">
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm text-ink">{a.userName}</p>
                  <p className="text-[11px] text-ink-faint">
                    {rupees(a.amount)} on {new Date(a.paidOn).toLocaleDateString('en-IN')} · {a.paidVia} · {planText(a)}
                  </p>
                  {a.note && <p className="truncate text-[11px] text-ink-soft">Note: {a.note}</p>}
                </div>
                <div className="shrink-0 text-right">
                  <p className={`text-sm font-semibold tabular-nums ${a.status === 'cleared' ? 'text-ink-faint' : 'text-ink'}`}>{rupees(a.outstanding)}</p>
                  <p className="text-[10px] text-ink-faint">{a.status === 'cleared' ? 'cleared' : a.dueThisMonth > 0 ? `${rupees(a.dueThisMonth)} due this month` : 'outstanding'}</p>
                </div>
              </button>
              {open === a._id && <AdvanceDetail a={a} workers={workers} onDone={() => { setOpen(null); void load() }} onChanged={() => void load()} />}
            </div>
          ))}
        </div>
      </div>
    </div>
  )
}

function AdvanceDetail({ a, workers, onDone, onChanged }: { a: Advance; workers: WageWorker[]; onDone: () => void; onChanged: () => void }) {
  const paidDay = new Date(a.paidOn).toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' })
  const [editing, setEditing] = useState(false)
  const [f, setF] = useState({
    userId: a.userId, amount: String(a.amount), paidOn: paidDay, paidVia: a.paidVia, note: a.note,
    installments: String(a.installments || 1), startMonth: a.startMonth ?? paidDay.slice(0, 7),
  })
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  const recovered = a.recoveries.reduce((s, r) => s + r.amount, 0)
  const ym = today().slice(0, 7)

  async function save() {
    setBusy(true); setErr('')
    try {
      await editAdvance(a._id, {
        ...(f.userId !== a.userId ? { userId: f.userId } : {}),
        amount: Number(f.amount), paidOn: f.paidOn, paidVia: f.paidVia, note: f.note,
        installments: Number(f.installments) || 1, startMonth: f.startMonth,
      })
      setEditing(false); onChanged()
    } catch (e) { setErr(errText(e)) }
    finally { setBusy(false) }
  }
  async function remove() {
    const reason = window.prompt(`Remove this ${rupees(a.amount)} advance to ${a.userName}? Say why (e.g. recorded twice, wrong worker):`)
    if (!reason?.trim()) return
    setBusy(true); setErr('')
    try { await voidAdvance(a._id, reason.trim()); onDone() } catch (e) { setErr(errText(e)) }
    finally { setBusy(false) }
  }
  const inp = 'rounded-lg border border-line bg-surface px-2 py-1.5 text-sm'

  return (
    <div className="space-y-3 border-t border-line-soft bg-surface-alt/40 px-4 py-3">
      {a.schedule.length > 0 && (
        <table className="w-full max-w-md text-xs">
          <thead><tr className="text-left text-[10px] uppercase tracking-wide text-ink-faint">
            <th className="py-1">Salary month</th><th className="py-1 text-right">Plan</th><th className="py-1 text-right">Recovered</th><th className="py-1"></th>
          </tr></thead>
          <tbody>
            {a.schedule.map(p => (
              <tr key={p.month} className="border-t border-line-soft">
                <td className="py-1">{monthLabel(p.month)}</td>
                <td className="py-1 text-right tabular-nums">{p.planned ? rupees(p.planned) : '—'}</td>
                <td className="py-1 text-right tabular-nums">{p.recovered ? rupees(p.recovered) : '—'}</td>
                <td className="py-1 pl-2 text-[10px] text-ink-faint">
                  {p.recovered > 0 && p.recovered >= p.planned ? 'done'
                    : p.month < ym && p.recovered < p.planned ? 'short — caught up next month'
                    : p.month === ym ? 'this month' : ''}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      {!editing ? (
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" onClick={() => setEditing(true)} className="rounded-lg border border-line px-3 py-1.5 text-xs font-semibold hover:bg-surface">Edit</button>
          {recovered === 0 && <button type="button" disabled={busy} onClick={remove} className="rounded-lg border border-line px-3 py-1.5 text-xs text-bad hover:bg-surface">Remove…</button>}
          {recovered > 0 && <span className="text-[11px] text-ink-faint">{rupees(recovered)} already recovered from salary — it can be corrected, not removed.</span>}
        </div>
      ) : (
        <div className="space-y-2">
          <div className="flex flex-wrap items-end gap-2">
            <label className="flex flex-col gap-1 text-[11px] text-ink-faint">Worker
              <select value={f.userId} disabled={recovered > 0} onChange={e => setF({ ...f, userId: e.target.value })} className={`${inp} w-44 disabled:opacity-60`}
                title={recovered > 0 ? 'Already recovered from this worker\'s salary — can\'t move to someone else' : undefined}>
                {!workers.some(w => w.userId === a.userId) && <option value={a.userId}>{a.userName}</option>}
                {workers.map(w => <option key={w.userId} value={w.userId}>{w.name}</option>)}
              </select>
            </label>
            <label className="flex flex-col gap-1 text-[11px] text-ink-faint">Amount (₹)
              <input type="number" min={Math.max(1, recovered)} value={f.amount} onChange={e => setF({ ...f, amount: e.target.value })} className={`${inp} w-28 text-right tabular-nums`} />
            </label>
            <label className="flex flex-col gap-1 text-[11px] text-ink-faint">Paid on
              <input type="date" value={f.paidOn} onChange={e => setF({ ...f, paidOn: e.target.value })} className={inp} />
            </label>
            <label className="flex flex-col gap-1 text-[11px] text-ink-faint">Via
              <select value={f.paidVia} onChange={e => setF({ ...f, paidVia: e.target.value })} className={inp}>
                {PAID_VIA.map(v => <option key={v} value={v}>{v}</option>)}
              </select>
            </label>
          </div>
          <div className="flex flex-wrap items-end gap-2">
            <label className="flex flex-col gap-1 text-[11px] text-ink-faint">Recover over
              <select value={f.installments} onChange={e => setF({ ...f, installments: e.target.value })} className={inp}>
                {Array.from({ length: 12 }, (_, i) => i + 1).map(n => <option key={n} value={n}>{n} salary month{n === 1 ? '' : 's'}</option>)}
              </select>
            </label>
            <label className="flex flex-col gap-1 text-[11px] text-ink-faint">Starting with the salary of
              <input type="month" value={f.startMonth} onChange={e => setF({ ...f, startMonth: e.target.value })} className={inp} />
            </label>
            <label className="flex min-w-[12rem] flex-1 flex-col gap-1 text-[11px] text-ink-faint">Note
              <input value={f.note} onChange={e => setF({ ...f, note: e.target.value })} className={inp} />
            </label>
          </div>
          <p className="text-[11px] text-ink-soft">
            Plan: {planText({ amount: Number(f.amount) || 0, installments: Number(f.installments) || 1, startMonth: f.startMonth })}.
            {recovered > 0 ? ` ${rupees(recovered)} already recovered counts towards it.` : ''}
          </p>
          <div className="flex gap-2">
            <button type="button" disabled={busy || !(Number(f.amount) > 0) || !f.startMonth} onClick={save} className="rounded-lg bg-ink px-3 py-1.5 text-xs font-semibold text-white disabled:opacity-40">{busy ? 'Saving…' : 'Save changes'}</button>
            <button type="button" onClick={() => { setEditing(false); setErr('') }} className="rounded-lg border border-line px-3 py-1.5 text-xs">Cancel</button>
          </div>
        </div>
      )}
      {err && <p className="text-xs text-bad">{err}</p>}

      {a.history.length > 0 && (
        <div className="text-[11px] text-ink-faint">
          <p className="font-medium text-ink-soft">Changes</p>
          {a.history.map((h, i) => <p key={i}>{new Date(h.at).toLocaleDateString('en-IN')} · {h.byName || 'someone'}: {h.changes}</p>)}
        </div>
      )}
    </div>
  )
}
