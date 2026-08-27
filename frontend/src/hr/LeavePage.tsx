import { useCallback, useEffect, useState } from 'react'
import { CalendarHeart } from 'lucide-react'
import { apiErrorMessage } from '../api/client'
import {
  fetchLeaveRoster, fetchLeaveLedger, postLeaveEntry,
  type LeaveRoster, type LeaveWorker, type LeaveEntry, type LeaveBalance,
} from './api'

// Casual and annual leave balances — HR's tab.
//
// Monthly employees only: a daily wager earns per day PRESENT, so leave of any kind already pays
// them nothing and a balance would price nothing. They are absent from this page entirely rather
// than shown with a meaningless zero.
//
// A balance is the sum of a ledger, never a stored counter — which is why every number here has a
// drill-down behind it. A balance nobody can explain is a balance nobody trusts.

const KIND_LABELS: Record<string, string> = {
  accrual: 'Accrued',
  debit: 'Leave taken',
  opening: 'Opening balance',
  adjustment: 'Adjustment',
  lapse: 'Lapsed',
}

/** Balances carry halves (a pro-rata joining month accrues in half days), so 1 renders as "1" and
 *  1.5 as "1.5" rather than everything carrying a pointless decimal. */
const fmtDays = (n: number) => (Number.isInteger(n) ? String(n) : n.toFixed(1))

const balanceClass = (n: number) => (n < 0 ? 'text-bad font-semibold' : 'text-ink')

export default function LeavePage() {
  const [data, setData] = useState<LeaveRoster | null>(null)
  const [loading, setLoading] = useState(true)
  const [err, setErr] = useState('')
  const [open, setOpen] = useState<LeaveWorker | null>(null)

  const load = useCallback(async () => {
    setErr('')
    try { setData(await fetchLeaveRoster()) }
    catch (e) { setErr(apiErrorMessage(e)) }
    finally { setLoading(false) }
  }, [])
  useEffect(() => { void load() }, [load])

  if (loading) return <div className="p-4 text-sm text-ink-soft">Loading…</div>

  const policy = data?.policy
  const negative = (data?.workers ?? []).filter(w => w.balance.casual < 0 || w.balance.annual < 0)

  return (
    <div className="min-h-screen space-y-4 bg-surface-alt p-4">
      <div className="flex flex-wrap items-center gap-3">
        <CalendarHeart className="h-5 w-5 text-ink-soft" />
        <h1 className="font-semibold text-ink">Leave balances</h1>
        <span className="text-xs text-ink-faint">{data?.workers.length ?? 0} monthly employees</span>
      </div>

      {err && <p className="text-sm text-bad">{err}</p>}

      {/* Rates set but no start month ⇒ nothing is credited at all, ever, and the only symptom
          would be balances that never move. Say so rather than looking like it is working. */}
      {data?.accrualUnconfigured && (
        <div className="rounded-lg border border-warn bg-warn-soft p-3 text-xs text-warn">
          Leave accrual has no start month set, so nothing is being credited. Set
          <span className="font-medium"> leave.accrualFrom </span>
          before relying on these balances — without it, switching it on later would back-credit
          every month since each person joined.
        </div>
      )}

      {policy && (
        <p className="text-xs text-ink-soft">
          Accruing {fmtDays(policy.casualPerMonth)} casual and {fmtDays(policy.annualPerMonth)} annual
          day{policy.annualPerMonth === 1 ? '' : 's'} per completed month
          {policy.accrualFrom ? `, from ${policy.accrualFrom}` : ''}. Individual rates can be set per
          employee. Nothing lapses — both types carry forward.
        </p>
      )}

      {negative.length > 0 && (
        <p className="text-xs text-ink-soft">
          {negative.length} employee{negative.length === 1 ? ' has' : 's have'} taken more leave than
          accrued. That is allowed — leave is granted on the approver's judgement, not on the
          balance — and it does not block a payout.
        </p>
      )}

      <div className="overflow-x-auto rounded-lg bg-surface shadow-sm">
        <table className="min-w-full text-sm">
          <thead className="border-b border-line-soft text-ink-soft">
            <tr>
              <th className="px-3 py-2 text-left font-medium">Employee</th>
              <th className="px-3 py-2 text-right font-medium">Casual</th>
              <th className="px-3 py-2 text-right font-medium">Annual</th>
              <th className="px-3 py-2 text-right font-medium">Total</th>
              <th className="px-3 py-2" />
            </tr>
          </thead>
          <tbody>
            {(data?.workers ?? []).map(w => (
              <tr key={w.userId} className="border-b border-line-soft">
                <td className="px-3 py-2">
                  <span className="font-medium text-ink">{w.userName}</span>
                  {w.leftOn && <span className="ml-2 text-[11px] text-ink-faint">left {w.leftOn}</span>}
                </td>
                <td className={`px-3 py-2 text-right tabular-nums ${balanceClass(w.balance.casual)}`}>
                  {fmtDays(w.balance.casual)}
                </td>
                <td className={`px-3 py-2 text-right tabular-nums ${balanceClass(w.balance.annual)}`}>
                  {fmtDays(w.balance.annual)}
                </td>
                <td className="px-3 py-2 text-right tabular-nums text-ink-soft">
                  {fmtDays(w.balance.casual + w.balance.annual)}
                </td>
                <td className="px-3 py-2 text-right">
                  <button onClick={() => setOpen(w)} className="text-xs text-accent hover:underline">
                    History
                  </button>
                </td>
              </tr>
            ))}
            {(data?.workers ?? []).length === 0 && (
              <tr><td colSpan={5} className="px-3 py-6 text-center text-sm text-ink-faint">
                No monthly employees on the wage register.
              </td></tr>
            )}
          </tbody>
        </table>
      </div>

      {open && <LedgerDrawer worker={open} onClose={() => setOpen(null)} onChanged={load} />}
    </div>
  )
}

// The drill-down: every movement behind a balance, plus the two things HR types by hand. Accruals
// and debits are never editable here — they are owned by the server, and letting them be typed in
// would put two sources behind one number.
function LedgerDrawer({ worker, onClose, onChanged }: {
  worker: LeaveWorker
  onClose: () => void
  onChanged: () => void
}) {
  const [entries, setEntries] = useState<LeaveEntry[] | null>(null)
  const [balance, setBalance] = useState<LeaveBalance>(worker.balance)
  const [err, setErr] = useState('')
  const [busy, setBusy] = useState(false)

  const [type, setType] = useState<'casual' | 'annual'>('casual')
  const [kind, setKind] = useState<'opening' | 'adjustment'>('adjustment')
  const [days, setDays] = useState('')
  const [note, setNote] = useState('')

  const load = useCallback(async () => {
    setErr('')
    try {
      const r = await fetchLeaveLedger(worker.userId)
      setEntries(r.entries); setBalance(r.balance)
    } catch (e) { setErr(apiErrorMessage(e)) }
  }, [worker.userId])
  useEffect(() => { void load() }, [load])

  async function submit() {
    setBusy(true); setErr('')
    try {
      await postLeaveEntry(worker.userId, { type, kind, days: Number(days), note: note || undefined })
      setDays(''); setNote('')
      await load()
      onChanged()
    } catch (e) { setErr(apiErrorMessage(e)) }
    finally { setBusy(false) }
  }

  return (
    <div className="fixed inset-0 z-40 flex items-end justify-center bg-black/30 p-4 sm:items-center" onClick={onClose}>
      <div className="max-h-[85vh] w-full max-w-lg overflow-y-auto rounded-lg bg-surface-solid p-4 shadow-lg"
        onClick={e => e.stopPropagation()}>
        <p className="font-medium text-ink">{worker.userName}</p>
        <p className="mt-0.5 text-[11px] text-ink-faint">
          Casual {fmtDays(balance.casual)} · Annual {fmtDays(balance.annual)}
        </p>

        {err && <p className="mt-2 text-xs text-bad">{err}</p>}

        <div className="mt-3 space-y-1.5">
          {(entries ?? []).map(e => (
            <div key={e._id} className="flex items-baseline gap-2 border-b border-line-soft pb-1 text-xs">
              <span className={`w-14 shrink-0 tabular-nums ${e.days < 0 ? 'text-bad' : 'text-good'}`}>
                {e.days > 0 ? '+' : ''}{fmtDays(e.days)}
              </span>
              <span className="w-16 shrink-0 text-ink-soft">{e.type === 'casual' ? 'Casual' : 'Annual'}</span>
              <span className="text-ink">{KIND_LABELS[e.kind] ?? e.kind}</span>
              <span className="text-ink-faint">{e.date ?? e.month}</span>
              {e.note && <span className="truncate text-ink-faint">· {e.note}</span>}
            </div>
          ))}
          {entries && entries.length === 0 && (
            <p className="text-xs text-ink-faint">Nothing recorded yet.</p>
          )}
        </div>

        <div className="mt-4 space-y-2 rounded-lg border border-line p-3">
          <p className="text-xs font-medium text-ink-soft">Add an entry</p>
          <div className="flex flex-wrap gap-2">
            <select value={kind} onChange={e => setKind(e.target.value as 'opening' | 'adjustment')}
              className="rounded-lg border border-line px-2 py-1.5 text-xs">
              <option value="adjustment">Adjustment</option>
              <option value="opening">Opening balance</option>
            </select>
            <select value={type} onChange={e => setType(e.target.value as 'casual' | 'annual')}
              className="rounded-lg border border-line px-2 py-1.5 text-xs">
              <option value="casual">Casual</option>
              <option value="annual">Annual</option>
            </select>
            <input value={days} onChange={e => setDays(e.target.value)} placeholder="Days"
              inputMode="decimal"
              className="w-20 rounded-lg border border-line px-2 py-1.5 text-xs" />
          </div>
          {/* Signed on purpose — an adjustment has to be able to take days away as well as give
              them. Half days are allowed because pro-rata accrual produces them. */}
          <p className="text-[11px] text-ink-faint">
            Negative takes days away. Halves allowed. An adjustment needs a reason.
          </p>
          <input value={note} onChange={e => setNote(e.target.value)} placeholder="Reason"
            className="w-full rounded-lg border border-line px-2 py-1.5 text-xs" />
          <button
            onClick={submit}
            disabled={busy || !days || (kind === 'adjustment' && !note)}
            className="rounded-lg bg-ink px-3 py-1.5 text-xs font-semibold text-canvas disabled:opacity-40"
          >
            {busy ? 'Saving…' : 'Add entry'}
          </button>
        </div>

        <button onClick={onClose} className="mt-4 text-xs text-ink-soft hover:underline">Close</button>
      </div>
    </div>
  )
}
