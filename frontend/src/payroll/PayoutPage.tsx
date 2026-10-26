import { useCallback, useEffect, useState } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { Wallet, Lock } from 'lucide-react'
import { apiErrorMessage } from '../api/client'
import { toCsv, downloadCsv, CsvButton } from '../lib/csv'
import {
  fetchPayout, closeMonth, reopenMonth, currentMonth, rupees, fmtHours,
  type Payout, type PayrollLine,
} from './api'
import { WageTypeTabs, WAGE_TAB_LABELS, type WageTab } from './WageTypeTabs'

// The payout sheet: what each worker is owed, and the close that freezes it.
//
// THE ROW READS LEFT TO RIGHT (2026-09-12 redesign —
// docs/superpowers/specs/2026-09-12-payout-page-readable-flow.md):
//
//     Worker | Days | Unpaid | Salary | Day rate | Deduction | OT | Advance | Net
//                                 └──────── salary − deduction + OT − advance = net ────────┘
//
// `Earned` used to lead the money columns and was the reason the sheet did not read as a flow: for
// a daily wager it is already NET of their absences, so there was no starting number anywhere on
// the row. Salary starts it instead, and an absence is now shown as a deduction for both wage
// types — the same rupees, presented as a subtraction rather than as a smaller earned figure.
//
// Closing is irreversible in practice — it snapshots the policy so that later tuning the divisor
// or correcting a punch cannot rewrite a month that has been paid. That is the whole point, and it
// is why close refuses while anything is outstanding: a month closed over an unresolved day makes
// somebody's unexplained absence into a paid day, permanently.
//
// Advance recovery is entered here, per worker, per month — deliberately manual rather than an
// auto-installment schedule. It is capped twice server-side: never more than the worker still owes,
// and never enough to take their net pay below zero.

const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']

// Salary, for a line frozen before 2026-09 that has no `salary` field: `earned` held the same
// number for a monthly employee, and is the closest honest stand-in for a daily one. Never invent.
const salaryOf = (l: PayrollLine) => l.salary || l.earned

// What the Days column is actually saying, spelled out — the numerator counts days PAID, not days
// attended, so paid leave sits inside it and needs naming or the arithmetic looks wrong.
function daysTitle(l: PayrollLine): string {
  if (l.plannedDays == null) return 'Days credited this month.'
  const bits = [
    `${l.paidDays ?? 0} day(s) paid out of ${l.plannedDays} planned.`,
    l.wageType === 'monthly'
      ? 'A salaried month is a fixed length (the org absence divisor), whatever the calendar holds.'
      : 'Planned days are this worker’s own working days: the month minus their weekly off minus holidays.',
  ]
  if ((l.paidLeaveDays ?? 0) > 0) bits.push(`Includes ${l.paidLeaveDays} day(s) of paid leave, which earn a full day.`)
  if ((l.presentDays ?? 0) > 0) bits.push(`${l.presentDays} day(s) actually attended.`)
  if (l.unauthorisedDays > 0) bits.push(`The ${l.unauthorisedDays}-day gap is unpaid absence — see Deduction.`)
  if ((l.offDayWorkedDays ?? 0) > 0) {
    bits.push(`Plus ${l.offDayWorkedDays} day(s) worked on a week-off or holiday, which are never counted as days — those hours pay as overtime.`)
  }
  return bits.join(' ')
}

// Why the deduction is what it is. A row showing 3 unpaid days beside a 1-day charge reads as an
// arithmetic error unless the grace allowance is named.
function deductionTitle(l: PayrollLine): string {
  if (!l.deduction) return 'No unpaid absence charged this month.'
  const charged = l.chargeableAbsenceDays ?? l.unauthorisedDays
  const grace = l.absenceGraceDays ?? 0
  const bits = [`${charged} unpaid day(s) charged at ${rupees(l.dailyRate ?? 0)}/day.`]
  if (grace > 0) bits.push(`${grace} day(s) absorbed by this worker’s grace allowance first.`)
  if (l.wageType === 'daily') bits.push('A daily wager has no grace allowance — an absent day is simply an unpaid day.')
  return bits.join(' ')
}

export default function PayoutPage() {
  const [params, setParams] = useSearchParams()
  const month = params.get('month') || currentMonth()
  const [payout, setPayout] = useState<Payout | null>(null)
  const [recoveries, setRecoveries] = useState<Record<string, string>>({})
  // Which pay model the sheet is being read in. The two price a month completely differently — see
  // WageTypeTabs — so they are read apart. The CLOSE is not split: it is one act for the mill.
  const [tab, setTab] = useState<WageTab>('monthly')
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')

  const load = useCallback(async () => {
    setErr('')
    try {
      const p = await fetchPayout(month)
      setPayout(p)
      // Pre-fill each worker's recovery from their advance plans (Worker Advances) — never above their net
      // pay. Still just a suggestion: change or clear it before closing.
      const net = new Map(p.lines.map(l => [l.userId, l.netPayable]))
      setRecoveries(p.status === 'open'
        ? Object.fromEntries(Object.entries(p.due ?? {}).map(([u, d]) => [u, String(Math.max(0, Math.min(d, net.get(u) ?? 0)))]).filter(([, v]) => Number(v) > 0))
        : {})
    }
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
  const recoveredFor = (l: PayrollLine) =>
    closed ? (l.advanceRecovered || 0) : (Number(recoveries[l.userId]) || 0)

  const counts: Record<WageTab, number> = {
    monthly: payout.lines.filter(l => l.wageType === 'monthly').length,
    daily: payout.lines.filter(l => l.wageType === 'daily').length,
  }
  // No tabs on a single-model roster, so the lens falls back to whichever group exists.
  const activeTab: WageTab = counts[tab] > 0 ? tab : (counts.daily > 0 ? 'daily' : 'monthly')
  const split = counts.monthly > 0 && counts.daily > 0
  const lines = split ? payout.lines.filter(l => l.wageType === activeTab) : payout.lines

  // The tiles describe WHAT IS ON SCREEN, so they are summed from the visible lines rather than
  // read off payout.totals — a tile that silently kept totalling both groups while the table
  // showed one is the exact confusion the split exists to end. The whole-mill figure is still
  // stated, once, beside the close button, because the close is a whole-mill act.
  const sum = (f: (l: PayrollLine) => number) => lines.reduce((s, l) => s + f(l), 0)
  // What the sheet will actually pay once the recoveries typed on this screen are applied.
  const previewNet = lines.reduce(
    (s, l) => s + l.netPayable - (closed ? 0 : Number(recoveries[l.userId]) || 0), 0)
  const advanceTotal = lines.reduce((s, l) => s + recoveredFor(l), 0)
  const wholeMonthNet = payout.lines.reduce(
    (s, l) => s + l.netPayable - (closed ? 0 : Number(recoveries[l.userId]) || 0), 0)

  // Days nobody has dispositioned yet. They sit INSIDE the paid numerator by design — the sheet
  // prices a whole month and docks only recorded absence, which is how a salaried line has always
  // worked and, since 2026-09-12, how a daily one does too. That is right at close (an undecided
  // day is a close blocker, so a frozen month can never hold one) but it means a MID-MONTH sheet
  // reads as though the rest of the month will be worked. Before the redesign a daily wager's
  // figures instead accrued day by day, so this is a visible change of meaning on an open month and
  // has to be said out loud rather than left for someone to discover in a total.
  const undecidedOf = (l: PayrollLine) => l.plannedDays == null ? 0 : Math.max(
    0, l.plannedDays - (l.presentDays ?? 0) - (l.paidLeaveDays ?? 0) - l.unauthorisedDays)
  const undecided = lines.reduce((s, l) => s + undecidedOf(l), 0)
  // Per group, so the tab that is NOT open still advertises the days it is waiting on.
  const undecidedBy: Partial<Record<WageTab, number>> = {
    monthly: payout.lines.filter(l => l.wageType === 'monthly').reduce((s, l) => s + undecidedOf(l), 0),
    daily: payout.lines.filter(l => l.wageType === 'daily').reduce((s, l) => s + undecidedOf(l), 0),
  }

  // The file is a safety copy as much as a report: reopening a month DELETES its frozen lines,
  // including every hand-typed advance recovery, which exists nowhere else. So it carries the audit
  // fields the screen has no room for, not just the visible columns.
  function exportCsv() {
    if (!payout) return
    // The visible group only, named in the filename. Exporting both while reading one would hand
    // somebody a file that does not match the sheet they were looking at.
    downloadCsv(split ? `payout-${month}-${activeTab}.csv` : `payout-${month}.csv`, toCsv(lines, [
      { header: 'Employee', value: l => l.userName },
      { header: 'Wage type', value: l => l.wageType },
      { header: 'Weekly off day', value: l => l.weeklyOffDay != null ? DAY_NAMES[l.weeklyOffDay] : '' },
      { header: 'Planned days', value: l => l.plannedDays ?? '' },
      { header: 'Days paid', value: l => l.paidDays ?? '' },
      { header: 'Unpaid days', value: l => l.unauthorisedDays },
      { header: 'Paid leave days', value: l => l.paidLeaveDays ?? 0 },
      { header: 'Days attended', value: l => l.presentDays ?? '' },
      { header: 'Off-day worked days', value: l => l.offDayWorkedDays ?? 0 },
      { header: 'Salary', value: l => salaryOf(l) },
      { header: 'Day rate', value: l => l.dailyRate ?? '' },
      { header: 'Deduction', value: l => l.deduction },
      { header: 'Chargeable absence days', value: l => l.chargeableAbsenceDays ?? '' },
      { header: 'Grace days', value: l => l.absenceGraceDays ?? '' },
      { header: 'Approved OT minutes', value: l => l.approvedOtMinutes },
      { header: 'OT pay', value: l => l.otPay },
      { header: 'Advance recovered', value: l => recoveredFor(l) },
      { header: 'Advance outstanding', value: l => payout.outstanding[l.userId] ?? 0 },
      { header: 'Net', value: l => l.netPayable - (closed ? 0 : recoveredFor(l)) },
    ]))
  }

  return (
    <div className="min-h-screen bg-surface-alt p-4 space-y-4 print:bg-surface">
      <div className="flex flex-wrap items-center gap-3 print:hidden">
        <Wallet className="h-5 w-5 text-ink-soft" />
        <h1 className="font-semibold text-ink">Payout</h1>
        <input type="month" value={month} onChange={e => setParams({ month: e.target.value })}
          className="rounded-lg border border-line px-2 py-1 text-sm" />
        <Link to={`/payroll/month?month=${month}`} className="text-sm text-ink-soft hover:underline">← Month grid</Link>
        <div className="ml-auto flex items-center gap-2">
          <CsvButton onClick={exportCsv} disabled={payout.lines.length === 0} />
          <button onClick={() => window.print()} className="rounded-lg border border-line px-3 py-1.5 text-sm text-ink-soft">
            Print
          </button>
        </div>
      </div>

      {err && <p className="text-sm text-bad print:hidden">{err}</p>}

      {closed && (
        <div className="flex flex-wrap items-center gap-2 rounded-lg border border-good bg-good-soft p-3 text-xs text-good">
          <Lock className="h-4 w-4" />
          <span>
            Closed{payout.closedByName && <> by {payout.closedByName}</>}
            {payout.closedAt && <> on {new Date(payout.closedAt).toLocaleDateString('en-IN')}</>}
            {' '}· each worker priced on their own planned days for the month.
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
            {b.pendingLeave > 0 && <li>{b.pendingLeave} day{b.pendingLeave > 1 ? 's' : ''} of leave applied for and undecided — <Link className="underline" to="/attendance/queue">confirm attendance</Link>.</li>}
            {b.openIrregularities > 0 && <li>{b.openIrregularities} unresolved punch irregularit{b.openIrregularities > 1 ? 'ies' : 'y'} — <Link className="underline" to="/attendance/review">attendance review</Link>.</li>}
            {b.workersWithoutWage.length > 0 && <li>No wage on file for {b.workersWithoutWage.join(', ')}.</li>}
          </ul>
        </div>
      )}

      {!closed && undecided > 0 && (
        <div className="rounded-lg border border-line bg-surface p-3 text-xs text-ink-soft print:hidden">
          <p>
            <span className="font-medium text-ink">This month is not finished.</span>{' '}
            {undecided} day{undecided === 1 ? '' : 's'} across{' '}
            {split ? WAGE_TAB_LABELS[activeTab].toLowerCase() : 'this sheet'} {undecided === 1 ? 'has' : 'have'} no
            attendance decision yet, and the figures below <span className="font-medium">assume every one of
            them is worked</span> — only recorded unpaid absence is deducted. Expect these totals to fall as
            absences are marked on the{' '}
            <Link className="underline" to={`/payroll/month?month=${month}`}>month grid</Link>.
          </p>
        </div>
      )}

      {/* The four tiles mirror the row and end on the number that matters. Advance recovery is
          deliberately NOT among them and these do NOT reconcile to the last rupee (Shobhit,
          2026-09-12): they answer "how is this month's wage bill structured", and an advance is a
          timing difference in when cash moved, not a component of the bill. It settles per worker
          on the row, which is the only place it belongs. */}
      <WageTypeTabs tab={activeTab} onPick={setTab} counts={counts}
        flags={closed ? undefined : undecidedBy} />

      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        {[
          ['Total salary', sum(l => salaryOf(l)),
            'Every worker’s full monthly figure, pro-rated only for a part month.'],
          ['Deductions', -sum(l => l.deduction),
            'Unpaid absence only — nothing else is docked here.'],
          ['Overtime', sum(l => l.otPay),
            'Approved overtime, including work on a week-off or holiday priced pro-rata by hours.'],
          ['Total to be paid', closed ? sum(l => l.netPayable) : previewNet,
            `Net of ${rupees(advanceTotal)} advance recovery, which is settled per worker on the rows above and is not shown as a tile of its own.`],
        ].map(([label, v, hint]) => (
          <div key={label as string} className="rounded-lg bg-surface p-3 shadow-sm" title={hint as string}>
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
              <th className="px-3 py-2 text-right font-medium" title="Days paid, out of the days this worker was planned for. A salaried month is a fixed length (the org absence divisor); a daily wager's is their own calendar — the month minus their weekly off minus holidays. Paid leave counts as a day, because it is paid. Work on a week-off or holiday is never counted here — it pays as overtime instead.">Days</th>
              <th className="px-3 py-2 text-right font-medium" title="Days recorded as unpaid leave. This is exactly the gap between the two Days numbers, and exactly what the Deduction column charges for — past the grace allowance, for a salaried employee.">Unpaid</th>
              <th className="px-3 py-2 text-right font-medium" title="The full monthly figure, pro-rated only for a part month. Salary − Deduction + OT − Advance = Net.">Salary</th>
              <th className="px-3 py-2 text-right font-medium" title="What one day is worth. A salaried employee is priced at salary ÷ the org absence divisor; a daily wager at salary ÷ their own working days for the month. The two therefore differ in a month whose calendar does not hold exactly the divisor.">Day rate</th>
              <th className="px-3 py-2 text-right font-medium">Deduction</th>
              <th className="px-3 py-2 text-right font-medium">OT</th>
              <th className="px-3 py-2 text-right font-medium">Advance</th>
              <th className="px-3 py-2 text-right font-medium">Net</th>
            </tr>
          </thead>
          <tbody>
            {lines.map(l => {
              const owed = payout.outstanding[l.userId] ?? 0
              const typed = Number(recoveries[l.userId]) || 0
              return (
                <tr key={l.userId} className="border-b border-line-soft">
                  <td className="px-3 py-2">
                    <span className="font-medium text-ink">{l.userName}</span>
                    {l.partialMonth && <span className="ml-1.5 text-[10px] text-ink-faint" title="Employed for only part of this month — the salary and planned days are pro-rated to the days they were actually on the roster.">part month</span>}
                    {l.missingWage && <span className="ml-1.5 text-[10px] text-bad">no wage</span>}
                  </td>
                  <td className="px-3 py-2 text-right tabular-nums text-ink-soft" title={daysTitle(l)}>
                    {/* paid / planned. The denominator is what makes the numerator readable: a bare
                        "26" tells nobody whether the month held 26 planned days or 27. A closed
                        month frozen before 2026-09 has neither field, so it degrades to the old
                        bare count rather than inventing a denominator. */}
                    {l.plannedDays != null
                      ? <>{l.paidDays ?? 0}<span className="text-ink-faint"> / {l.plannedDays}</span></>
                      : (l.wageType === 'daily' ? (l.presentDays ?? 0) : l.payableDays)}
                    {(l.offDayWorkedDays ?? 0) > 0 && (
                      <span className="ml-1 text-[10px] text-ink-faint"
                        title={`Plus ${l.offDayWorkedDays} day(s) worked on a week-off or holiday, paid as overtime rather than counted here.`}>
                        +{l.offDayWorkedDays} off
                      </span>
                    )}
                    {!closed && undecidedOf(l) > 0 && (
                      <span className="ml-1 text-[10px] text-warn"
                        title={`${undecidedOf(l)} day(s) still have no attendance decision. They are counted as paid above — mark any absences on the month grid before closing.`}>
                        {undecidedOf(l)}?
                      </span>
                    )}
                  </td>
                  <td className="px-3 py-2 text-right tabular-nums text-ink-soft">{l.unauthorisedDays || '—'}</td>
                  <td className="px-3 py-2 text-right tabular-nums text-ink">{rupees(salaryOf(l))}</td>
                  <td className="px-3 py-2 text-right tabular-nums text-ink-soft">
                    {l.dailyRate != null ? `${rupees(l.dailyRate)}/day` : '—'}
                  </td>
                  <td className="px-3 py-2 text-right tabular-nums text-warn" title={deductionTitle(l)}>
                    {l.deduction ? `−${rupees(l.deduction)}` : '—'}
                  </td>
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
                            <span className="text-[10px] text-ink-faint" title={(payout.due?.[l.userId] ?? 0) > 0 ? `Outstanding advance. The recovery plan says ${rupees(payout.due![l.userId])} this month (pre-filled).` : 'Outstanding advance — no recovery plan, enter by hand'}>/{rupees(owed)}</span>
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
            {lines.length === 0 && (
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
            {/* The tabs are a reading lens; the close is not scoped by one. Stated here because
                closing from the monthly tab also freezes every daily wager's line. */}
            {split && <>Closes the whole month — both groups, {rupees(wholeMonthNet)} in all. </>}
            Once closed, later changes to wages, settings or punches will not alter this sheet.
          </p>
        </div>
      )}
    </div>
  )
}
