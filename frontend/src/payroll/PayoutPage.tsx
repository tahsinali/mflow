import { useCallback, useEffect, useState } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { Wallet, Lock } from 'lucide-react'
import { apiErrorMessage } from '../api/client'
import { fetchPayout, closeMonth, reopenMonth, rupees, fmtHours, type Payout } from './api'

// The payout sheet: what each worker is owed, and the close that freezes it.
//
// Closing is irreversible in practice — it snapshots the policy so that later tuning the divisor
// or correcting a punch cannot rewrite a month that has been paid. That is the whole point, and it
// is why close refuses while anything is outstanding: a month closed over an unresolved day makes
// somebody's unexplained absence into a paid day, permanently.
//
// Advance recovery is entered here, per worker, per month — deliberately manual rather than an
// auto-installment schedule. It is capped twice server-side: never more than the worker still owes,
// and never enough to take their net pay below zero.

const lastMonth = () => {
  const d = new Date()
  d.setDate(0)
  return d.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }).slice(0, 7)
}

export default function PayoutPage() {
  const [params, setParams] = useSearchParams()
  const month = params.get('month') || lastMonth()
  const [payout, setPayout] = useState<Payout | null>(null)
  const [recoveries, setRecoveries] = useState<Record<string, string>>({})
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')

  const load = useCallback(async () => {
    setErr('')
    try { setPayout(await fetchPayout(month)); setRecoveries({}) }
    catch (e) { setErr(apiErrorMessage(e)) }
    finally { setLoading(false) }
  }, [month])
  useEffect(() => { setLoading(true); void load() }, [load])

  async function doClose() {
    if (!payout) return
    setBusy(true); setErr('')
    try {
      const list = Object.entries(recoveries)
        .map(([userId, v]) => ({ userId, amount: Number(v) || 0 }))
        .filter(r => r.amount > 0)
      await closeMonth(month, list)
      await load()
    } catch (e) { setErr(apiErrorMessage(e)) }
    finally { setBusy(false) }
  }

  async function doReopen() {
    setBusy(true); setErr('')
    try { await reopenMonth(month, 'reopened from payout sheet'); await load() }
    catch (e) { setErr(apiErrorMessage(e)) }
    finally { setBusy(false) }
  }

  if (loading) return <div className="p-4 text-sm text-ink-soft">Loading…</div>
  if (!payout) return <div className="p-4 text-sm text-bad">{err || 'Failed to load.'}</div>

  const closed = payout.status === 'closed'
  const b = payout.blockers
  const blocked = !closed && !payout.canClose
  // What the sheet will actually pay once the recoveries typed on this screen are applied.
  const previewNet = payout.lines.reduce(
    (s, l) => s + l.netPayable - (closed ? 0 : Number(recoveries[l.userId]) || 0), 0)

  return (
    <div className="min-h-screen bg-surface-alt p-4 space-y-4 print:bg-surface">
      <div className="flex flex-wrap items-center gap-3 print:hidden">
        <Wallet className="h-5 w-5 text-ink-soft" />
        <h1 className="font-semibold text-ink">Payout</h1>
        <input type="month" value={month} onChange={e => setParams({ month: e.target.value })}
          className="rounded-lg border border-line px-2 py-1 text-sm" />
        <Link to={`/payroll/month?month=${month}`} className="text-sm text-ink-soft hover:underline">← Month grid</Link>
        <button onClick={() => window.print()} className="ml-auto rounded-lg border border-line px-3 py-1.5 text-sm text-ink-soft">
          Print
        </button>
      </div>

      {err && <p className="text-sm text-bad print:hidden">{err}</p>}

      {closed && (
        <div className="flex flex-wrap items-center gap-2 rounded-lg border border-good bg-good-soft p-3 text-xs text-good">
          <Lock className="h-4 w-4" />
          <span>
            Closed{payout.closedByName && <> by {payout.closedByName}</>}
            {payout.closedAt && <> on {new Date(payout.closedAt).toLocaleDateString('en-IN')}</>}
            {' '}· each worker priced on their own working days for the month.
            These numbers are frozen and no longer track changes to wages or settings.
          </span>
          <button onClick={doReopen} disabled={busy}
            className="ml-auto rounded-lg border border-good px-2.5 py-1 text-good disabled:opacity-40 print:hidden">
            Reopen
          </button>
        </div>
      )}

      {blocked && b && (
        <div className="rounded-lg border border-warn bg-warn-soft p-3 text-xs text-warn print:hidden">
          <p className="font-medium">This month cannot be closed yet.</p>
          <ul className="mt-1 space-y-0.5">
            {b.unresolvedDays > 0 && <li>{b.unresolvedDays} day{b.unresolvedDays > 1 ? 's' : ''} with no decision — <Link className="underline" to={`/payroll/month?month=${month}`}>month grid</Link>.</li>}
            {b.pendingOt > 0 && <li>{b.pendingOt} overtime day{b.pendingOt > 1 ? 's' : ''} undecided — <Link className="underline" to={`/payroll/overtime?month=${month}`}>review overtime</Link>.</li>}
            {b.openIrregularities > 0 && <li>{b.openIrregularities} unresolved punch irregularit{b.openIrregularities > 1 ? 'ies' : 'y'} — <Link className="underline" to="/attendance/review">attendance review</Link>.</li>}
            {b.workersWithoutWage.length > 0 && <li>No wage on file for {b.workersWithoutWage.join(', ')}.</li>}
          </ul>
        </div>
      )}

      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        {[
          ['Earned', payout.totals.earned],
          ['Deductions', -payout.totals.deduction],
          ['Overtime', payout.totals.otPay],
          ['Net payable', closed ? payout.totals.netPayable : previewNet],
        ].map(([label, v]) => (
          <div key={label as string} className="rounded-lg bg-surface p-3 shadow-sm">
            <p className="text-[11px] text-ink-faint">{label as string}</p>
            <p className="text-base font-semibold tabular-nums text-ink">{rupees(v as number)}</p>
          </div>
        ))}
      </div>

      <div className="overflow-x-auto rounded-lg bg-surface shadow-sm">
        <table className="min-w-max w-full text-xs">
          <thead className="border-b border-line-soft text-ink-soft">
            <tr>
              <th className="px-3 py-2 text-left font-medium">Worker</th>
              <th className="px-3 py-2 text-right font-medium">Wage</th>
              <th className="px-3 py-2 text-right font-medium" title="Days credited, out of the working days this month held for that worker (the month minus their own weekly off day minus holidays). A day worked on their week-off or a holiday is NOT counted here — it is paid as overtime instead, pro-rated by the hours worked.">Days</th>
              <th className="px-3 py-2 text-right font-medium" title="Days recorded as unpaid leave. For a monthly employee these deduct past their grace allowance; a daily wager is simply not paid for a day they were not present.">Unpaid</th>
              <th className="px-3 py-2 text-right font-medium">Earned</th>
              <th className="px-3 py-2 text-right font-medium">Deduction</th>
              <th className="px-3 py-2 text-right font-medium">OT</th>
              <th className="px-3 py-2 text-right font-medium">Advance</th>
              <th className="px-3 py-2 text-right font-medium">Net</th>
            </tr>
          </thead>
          <tbody>
            {payout.lines.map(l => {
              const owed = payout.outstanding[l.userId] ?? 0
              const typed = Number(recoveries[l.userId]) || 0
              return (
                <tr key={l.userId} className="border-b border-line-soft">
                  <td className="px-3 py-2">
                    <span className="font-medium text-ink">{l.userName}</span>
                    {l.partialMonth && <span className="ml-1.5 text-[10px] text-ink-faint">part month</span>}
                    {l.missingWage && <span className="ml-1.5 text-[10px] text-bad">no wage</span>}
                  </td>
                  <td className="px-3 py-2 text-right tabular-nums text-ink-soft">
                    {l.wageType === 'daily' ? `${rupees(l.dailyRate ?? 0)}/day` : rupees(l.monthlyWage)}
                  </td>
                  <td className="px-3 py-2 text-right tabular-nums text-ink-soft">
                    {/* worked / possible. The denominator is what makes the numerator readable: a
                        bare "26" tells nobody whether the month held 26 working days or 27. A closed
                        month frozen before 2026-09 has no `workingDays`, so it degrades to the bare
                        count rather than inventing a denominator. */}
                    {l.wageType === 'daily' ? (l.presentDays ?? 0) : l.payableDays}
                    {l.workingDays != null && <span className="text-ink-faint"> / {l.workingDays}</span>}
                    {(l.paidLeaveDays ?? 0) > 0 && (
                      <span className="ml-1 text-[10px] text-ink-faint"
                        title={`Includes ${l.paidLeaveDays} day(s) of approved PAID leave, which earn a full day's wage.`}>
                        incl {l.paidLeaveDays} pd lv
                      </span>
                    )}
                    {(l.offDayWorkedDays ?? 0) > 0 && (
                      <span className="ml-1 text-[10px] text-ink-faint"
                        title={`Plus ${l.offDayWorkedDays} day(s) worked on a week-off or holiday, paid as overtime rather than counted here.`}>
                        +{l.offDayWorkedDays} off
                      </span>
                    )}
                  </td>
                  <td className="px-3 py-2 text-right tabular-nums text-ink-soft">{l.unauthorisedDays || '—'}</td>
                  <td className="px-3 py-2 text-right tabular-nums text-ink">{rupees(l.earned)}</td>
                  <td className="px-3 py-2 text-right tabular-nums text-warn">{l.deduction ? `−${rupees(l.deduction)}` : '—'}</td>
                  <td className="px-3 py-2 text-right tabular-nums text-good">
                    {l.otPay ? `+${rupees(l.otPay)}` : '—'}
                    {l.approvedOtMinutes > 0 && <span className="ml-1 text-[10px] text-ink-faint">{fmtHours(l.approvedOtMinutes)}</span>}
                  </td>
                  <td className="px-3 py-2 text-right">
                    {closed
                      ? (l.advanceRecovered ? <span className="tabular-nums text-warn">−{rupees(l.advanceRecovered)}</span> : '—')
                      : owed > 0
                        ? (
                          <div className="flex items-center justify-end gap-1">
                            <input
                              type="number" min={0} max={Math.min(owed, l.netPayable)} value={recoveries[l.userId] ?? ''}
                              onChange={e => setRecoveries(r => ({ ...r, [l.userId]: e.target.value }))}
                              placeholder="0"
                              className="w-20 rounded-lg border border-line px-2 py-1 text-right text-xs tabular-nums print:hidden"
                            />
                            <span className="text-[10px] text-ink-faint" title="Outstanding advance">/{rupees(owed)}</span>
                          </div>
                        )
                        : <span className="text-ink-faint">—</span>}
                  </td>
                  <td className="px-3 py-2 text-right font-semibold tabular-nums text-ink">
                    {rupees(l.netPayable - (closed ? 0 : typed))}
                  </td>
                </tr>
              )
            })}
            {payout.lines.length === 0 && (
              <tr><td colSpan={9} className="px-3 py-6 text-center text-ink-faint">
                No workers enrolled in payroll for {month}. Set a wage on the Worker Wages page first.
              </td></tr>
            )}
          </tbody>
        </table>
      </div>

      {!closed && payout.lines.length > 0 && (
        <div className="flex items-center gap-3 print:hidden">
          <button onClick={doClose} disabled={busy || blocked}
            className="rounded-lg bg-ink px-4 py-2 text-sm font-medium text-white disabled:opacity-40">
            {busy ? 'Closing…' : `Close ${month} and freeze these numbers`}
          </button>
          <p className="text-[11px] text-ink-faint">
            Once closed, later changes to wages, settings or punches will not alter this sheet.
          </p>
        </div>
      )}
    </div>
  )
}
