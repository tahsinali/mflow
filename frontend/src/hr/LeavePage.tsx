import { useCallback, useEffect, useState } from 'react'
import { CalendarHeart, Settings2 } from 'lucide-react'
import { apiErrorMessage } from '../api/client'
import { setDisposition, LEAVE_TYPE_LABELS, type LeaveType } from '../attendance/api'
import {
  fetchLeaveRoster, fetchLeaveLedger, postLeaveEntry, patchLeavePolicy, leaveBackfillMonths,
  type LeaveRoster, type LeaveWorker, type LeaveEntry, type LeaveBalance, type LeavePolicy,
  type UntypedLeaveDay,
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

      {/* No start month ⇒ NOTHING works: no accrual, and paid leave draws on no balance, because
          the server gates both on it. That was this feature's state from August 2026 until
          2026-09-21 — shipped, tested, and switched off with no way to switch it on. Say so
          loudly, and put the switch right here. */}
      {policy && !policy.accrualFrom && (
        <div className="rounded-lg border border-warn bg-warn-soft p-3 text-xs text-warn">
          <p className="font-medium">Leave is not switched on for this mill.</p>
          <p className="mt-0.5">
            Until a start month is set, nothing accrues and a day of paid leave comes out of no
            balance. Set the policy below.
          </p>
        </div>
      )}

      {policy && <PolicyPanel policy={policy} onSaved={load} />}

      {negative.length > 0 && (
        <p className="text-xs text-ink-soft">
          {negative.length} employee{negative.length === 1 ? ' has' : 's have'} taken more leave than
          accrued. That is allowed — leave is granted on the approver's judgement, not on the
          balance — and it does not block a payout.
        </p>
      )}

      {(data?.untypedDays ?? []).length > 0 && (
        <UntypedDaysPanel days={data!.untypedDays} onChanged={load} />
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

// The leave POLICY — the switch that turns the whole feature on.
//
// This panel exists because for six weeks it didn't. The ledger, the monthly accrual and the
// per-day debit all shipped in August 2026 and all sat dark, because every one of them is gated on
// `accrualFrom` and nothing in the app could write it. The symptom was the worst kind: balances
// that stayed at zero and leave days that cost nothing, with every screen looking like it worked.
//
// Rates here are the mill's DEFAULT. A per-employee override lives on the Employees page and wins
// where it is set.
function PolicyPanel({ policy, onSaved }: { policy: LeavePolicy; onSaved: () => void }) {
  const [casual, setCasual] = useState(String(policy.casualPerMonth))
  const [annual, setAnnual] = useState(String(policy.annualPerMonth))
  const [from, setFrom] = useState(policy.accrualFrom ?? '')
  const [open, setOpen] = useState(!policy.accrualFrom)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  const [done, setDone] = useState('')
  // Set by the server's 409 when the start month would back-credit more than one completed month.
  // Held rather than auto-confirmed: crediting nine months of leave to the whole roster is not
  // something anyone should do by clicking Save once.
  const [confirmMonths, setConfirmMonths] = useState<number | null>(null)

  const dirty = casual !== String(policy.casualPerMonth)
    || annual !== String(policy.annualPerMonth)
    || from !== (policy.accrualFrom ?? '')

  async function save(confirm = false) {
    setBusy(true); setErr(''); setDone('')
    try {
      const r = await patchLeavePolicy({
        casualPerMonth: Number(casual),
        annualPerMonth: Number(annual),
        ...(from ? { accrualFrom: from } : {}),
        ...(confirm ? { confirm: true } : {}),
      })
      setConfirmMonths(null)
      setDone(r.credited > 0
        ? `Saved. ${r.credited} accrual entr${r.credited === 1 ? 'y' : 'ies'} credited.`
        : 'Saved.')
      onSaved()
    } catch (e) {
      const months = leaveBackfillMonths(e)
      if (months !== null) setConfirmMonths(months)
      else setErr(apiErrorMessage(e))
    } finally { setBusy(false) }
  }

  if (!open) {
    return (
      <p className="text-xs text-ink-soft">
        Accruing {fmtDays(policy.casualPerMonth)} casual and {fmtDays(policy.annualPerMonth)} annual
        day{policy.annualPerMonth === 1 ? '' : 's'} per completed month, from {policy.accrualFrom}.
        Individual rates can be set per employee. Nothing lapses — both types carry forward.{' '}
        <button onClick={() => setOpen(true)} className="text-accent hover:underline">Change</button>
      </p>
    )
  }

  return (
    <div className="space-y-2 rounded-lg border border-line bg-surface p-3">
      <p className="flex items-center gap-1.5 text-xs font-medium text-ink-soft">
        <Settings2 className="h-3.5 w-3.5" /> Leave policy
      </p>
      <div className="flex flex-wrap items-end gap-3">
        <label className="text-[11px] text-ink-faint">
          Casual / month
          <input value={casual} onChange={e => setCasual(e.target.value)} inputMode="decimal"
            className="mt-0.5 block w-24 rounded-lg border border-line px-2 py-1.5 text-xs tabular-nums" />
        </label>
        <label className="text-[11px] text-ink-faint">
          Annual / month
          <input value={annual} onChange={e => setAnnual(e.target.value)} inputMode="decimal"
            className="mt-0.5 block w-24 rounded-lg border border-line px-2 py-1.5 text-xs tabular-nums" />
        </label>
        <label className="text-[11px] text-ink-faint">
          Accruing from
          <input type="month" value={from} onChange={e => setFrom(e.target.value)}
            className="mt-0.5 block rounded-lg border border-line px-2 py-1.5 text-xs" />
        </label>
        <button onClick={() => void save()} disabled={busy || !dirty || !from}
          className="rounded-lg bg-ink px-3 py-1.5 text-xs font-semibold text-canvas disabled:opacity-40">
          {busy ? 'Saving…' : 'Save policy'}
        </button>
      </div>
      {/* Both halves of the rule, because each one alone is a trap: a rate with no start month
          accrues nothing forever, and a start month in the past credits every month since it. */}
      <p className="text-[11px] text-ink-faint">
        Halves are allowed (18 days a year is 1.5 a month). A month is credited once it has fully
        ENDED — September's days land on 1 October. Months before the start month are never
        credited, and nothing lapses: both types carry forward.
      </p>

      {confirmMonths !== null && (
        <div className="rounded-lg border border-warn bg-warn-soft p-2.5 text-xs text-warn">
          <p>
            Starting from {from} credits {confirmMonths} completed month
            {confirmMonths === 1 ? '' : 's'} to every monthly employee at once.
          </p>
          <div className="mt-1.5 flex gap-2">
            <button onClick={() => void save(true)} disabled={busy}
              className="rounded-lg bg-warn px-2.5 py-1 font-medium text-white disabled:opacity-40">
              Yes, credit {confirmMonths} month{confirmMonths === 1 ? '' : 's'}
            </button>
            <button onClick={() => setConfirmMonths(null)} className="hover:underline">Cancel</button>
          </div>
        </div>
      )}
      {err && <p className="text-xs text-bad">{err}</p>}
      {done && <p className="text-xs text-good">{done}</p>}
    </div>
  )
}

// Paid-leave days recorded before the org ran balances. They carry no leave type, so they cost
// nobody anything — right for the months before leave was adopted, wrong for the ones after, which
// is why the server only lists days from the accrual start month onward.
//
// Picking a balance here goes through the ordinary disposition route, the same one the month grid
// uses, so there is exactly one writer of a leave debit and this stays a to-do list.
function UntypedDaysPanel({ days, onChanged }: { days: UntypedLeaveDay[]; onChanged: () => void }) {
  const [busy, setBusy] = useState('')
  const [err, setErr] = useState('')

  async function tag(day: UntypedLeaveDay, type: LeaveType) {
    setBusy(day._id); setErr('')
    try {
      await setDisposition(day._id, { disposition: 'approved_leave', leaveType: type })
      onChanged()
    } catch (e) { setErr(apiErrorMessage(e)) }
    finally { setBusy('') }
  }

  return (
    <div className="space-y-2 rounded-lg border border-line bg-surface p-3">
      <p className="text-xs font-medium text-ink-soft">
        {days.length} paid-leave day{days.length === 1 ? '' : 's'} with no balance picked
      </p>
      <p className="text-[11px] text-ink-faint">
        These were recorded before leave balances were switched on, so they have come out of
        nothing. Choose which balance each one belongs to and it will be deducted.
      </p>
      {err && <p className="text-xs text-bad">{err}</p>}
      <ul className="divide-y divide-line-soft">
        {days.map(d => (
          <li key={d._id} className="flex flex-wrap items-center gap-2 py-1.5 text-xs">
            <span className="font-medium text-ink">{d.userName || d.userId}</span>
            <span className="text-ink-faint">{d.date}</span>
            <span className="ml-auto flex gap-1.5">
              {(Object.keys(LEAVE_TYPE_LABELS) as LeaveType[]).map(t => (
                <button key={t} onClick={() => void tag(d, t)} disabled={busy === d._id}
                  className="rounded-lg border border-accent px-2 py-0.5 text-accent hover:bg-accent-soft disabled:opacity-40">
                  {LEAVE_TYPE_LABELS[t]}
                </button>
              ))}
            </span>
          </li>
        ))}
      </ul>
    </div>
  )
}
