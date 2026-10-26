import { useEffect, useState } from 'react'
import { Wallet, Timer, HandCoins, AlertCircle } from 'lucide-react'
import { apiErrorMessage } from '../api/client'
import { fetchMyWage, rupees, fmtHours, fmtMonth, type MyWage } from './api'
import {
  fetchMyLeave, hasAnyLeave, LEAVE_TYPES, LEAVE_TYPE_LABELS, type LeaveBalance,
} from '../attendance/api'

// The worker's own pay. Self-only — the endpoint takes no userId and reads the caller's token,
// so there is no version of this screen that shows somebody else's money.
//
// Written for the person who earns it, not for whoever computes it: the big number is what they
// will be handed, and every line under it explains how it got there. Anything the worker cannot
// act on (policy snapshots, divisors, the org's wage pool) is deliberately absent.
//
// The one number that can move is called out rather than hidden — see the pending-overtime and
// advance notes below.

/** Balances carry halves (a pro-rata joining month accrues in half days). */
const fmtLeave = (n: number) => `${Number.isInteger(n) ? n : n.toFixed(1)} day${Math.abs(n) === 1 ? '' : 's'}`

function Row({ label, value, muted, strong }: {
  label: string; value: string; muted?: boolean; strong?: boolean
}) {
  return (
    <div className="flex items-baseline justify-between py-1.5">
      <span className={`text-sm ${muted ? 'text-ink-soft' : 'text-ink-soft'}`}>{label}</span>
      <span className={`tabular-nums ${strong ? 'text-base font-semibold text-ink' : 'text-sm text-ink'}`}>
        {value}
      </span>
    </div>
  )
}

export default function MyWagePage() {
  const [data, setData] = useState<MyWage | null>(null)
  const [leave, setLeave] = useState<LeaveBalance | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')

  useEffect(() => {
    void (async () => {
      try { setData(await fetchMyWage()) }
      catch (e) { setError(apiErrorMessage(e)) }
      finally { setLoading(false) }
    })()
    // Separate and non-fatal: a leave balance is context, not the thing this page is for. Failing
    // to load it must not replace the worker's pay with an error message.
    void (async () => {
      try { setLeave((await fetchMyLeave()).balance) } catch { /* context only */ }
    })()
  }, [])

  if (loading) return <div className="p-6 text-sm text-ink-soft">Loading…</div>
  if (error) return <div className="p-6 text-sm text-bad">{error}</div>
  if (!data) return null

  const c = data.current

  return (
    <div className="mx-auto max-w-lg space-y-4 p-4">
      <div>
        <h1 className="text-lg font-semibold text-ink">My Wage</h1>
        <p className="text-sm text-ink-soft">{fmtMonth(data.month)}</p>
      </div>

      {!c && (
        // No wage row on file. Saying "₹0" here would read as "you earned nothing", which is a
        // different and much worse claim than "we haven't set your wage up yet".
        <div className="rounded border border-warn bg-warn-soft p-3 text-sm text-warn">
          Your wage hasn't been set up yet, so there's nothing to show for this month. Your
          attendance is still being recorded — ask your supervisor to get your wage added.
        </div>
      )}

      {c && (
        <>
          <div className="rounded-lg border bg-surface p-4">
            <p className="text-xs uppercase tracking-wide text-ink-soft">
              {data.status === 'closed' ? 'Final for this month' : 'Expected this month'}
            </p>
            <p className="mt-1 text-3xl font-semibold tabular-nums text-ink">
              {rupees(c.projectedTakeHome)}
            </p>
            {data.status === 'open' && (
              <p className="mt-1 text-xs text-ink-soft">
                Assumes you work the {c.remainingWorkingDays} day{c.remainingWorkingDays === 1 ? '' : 's'} left
                this month. Your attendance so far is counted as it stands.
              </p>
            )}

            <div className="mt-3 divide-y border-t pt-2">
              {/* `X of Y days` — the same worked/possible the payout grid shows, off the same
                  numbers, so the worker's page and HR's page can never state different things
                  (Shobhit, 2026-09-07). Falls back to the bare count if the backend predates it. */}
              <Row
                label={c.workingDays != null
                  ? `Wage for ${c.payableDays} of ${c.workingDays} working days`
                  : `Wage for ${c.payableDays} day${c.payableDays === 1 ? '' : 's'} worked`}
                value={rupees(c.projectedEarned)}
              />
              {(c.offDayWorkedDays ?? 0) > 0 && (
                <p className="py-1.5 text-xs text-ink-faint">
                  Not counted above: {c.offDayWorkedDays} day{c.offDayWorkedDays === 1 ? '' : 's'} you
                  worked on a week-off or holiday. Those hours are paid as overtime instead.
                </p>
              )}
              {c.deduction > 0 && (
                <Row
                  label={`Less ${c.unauthorisedDays} unpaid day${c.unauthorisedDays === 1 ? '' : 's'}`}
                  value={`− ${rupees(c.deduction)}`}
                />
              )}
              {c.approvedOtPay > 0 && (
                <Row label={`Overtime approved (${fmtHours(c.approvedOtMinutes)})`} value={`+ ${rupees(c.approvedOtPay)}`} />
              )}
              {/* This month's repayment: what the advance plan takes (the same figure take-home is net of);
                  an advance with no plan is still assumed recovered in full. */}
              {(c.advanceDue ?? c.advanceOutstanding) > 0 && (
                <Row label="Less advance repayment" value={`− ${rupees(c.advanceDue ?? c.advanceOutstanding)}`} />
              )}
              <Row label="Take home" value={rupees(c.projectedTakeHome)} strong />
            </div>
          </div>

          {/* Leave balances. Shown only to a monthly employee — a daily wager earns per day present,
              so leave of any kind already pays them nothing and a balance would mean nothing to
              them. A negative balance is possible and is shown as it is: leave is granted on the
              approver's judgement, not on what the balance says. */}
          {leave && c.wageType !== 'daily' && hasAnyLeave(leave) && (
            <div className="rounded-lg border bg-surface p-4">
              <p className="text-xs uppercase tracking-wide text-ink-soft">Leave left</p>
              <div className="mt-2 divide-y">
                {LEAVE_TYPES.map(t => (
                  <Row key={t} label={LEAVE_TYPE_LABELS[t]} value={fmtLeave(leave[t] ?? 0)} />
                ))}
              </div>
              {LEAVE_TYPES.some(t => (leave[t] ?? 0) < 0) && (
                <p className="mt-2 text-xs text-ink-soft">
                  A negative balance means you have taken more leave than you have accrued so far.
                  It does not reduce your pay.
                </p>
              )}
            </div>
          )}

          {/* Pending overtime sits OUTSIDE the headline on purpose. It hasn't been approved, so
              folding it in would let the big number fall after the worker has already read it —
              and a rejection would feel like a deduction rather than a decision. */}
          {c.pendingOtMinutes > 0 && (
            <div className="flex items-start gap-2 rounded-lg border border-accent bg-accent-soft p-3">
              <Timer className="mt-0.5 h-4 w-4 shrink-0 text-accent" />
              <div className="text-sm text-accent">
                <p className="font-medium">
                  {rupees(c.pendingOtPay)} more once your overtime is approved
                </p>
                <p className="text-xs text-accent">
                  {fmtHours(c.pendingOtMinutes)} of overtime is waiting on your manager. It's not in
                  the amount above until it's approved.
                </p>
              </div>
            </div>
          )}

          {c.advanceOutstanding > 0 && (
            <div className="flex items-start gap-2 rounded-lg border border-line bg-surface-alt p-3">
              <HandCoins className="mt-0.5 h-4 w-4 shrink-0 text-ink-soft" />
              <div className="text-sm text-ink-soft">
                <p className="font-medium">
                  {data.status === 'closed' ? 'Advance recovered' : 'Advance outstanding'}: {rupees(c.advanceOutstanding)}
                </p>
                {/* Only an assumption while the month is open. Once closed, the recovery is what
                    was actually taken, so promising "you'll receive more" would be a lie. The
                    caveat is honest about a number nobody can derive: the recovery amount is
                    entered by management at close, not computed from a rule. */}
                {data.status === 'open' && (
                  <p className="text-xs text-ink-soft">
                    The amount above assumes all of it is recovered this month. If less is taken
                    back, you'll receive more.
                  </p>
                )}
              </div>
            </div>
          )}
        </>
      )}

      <div>
        <h2 className="mb-2 flex items-center gap-1.5 text-sm font-semibold text-ink">
          <Wallet className="h-4 w-4 text-ink-faint" /> Paid earlier
        </h2>
        {data.history.length === 0 ? (
          <p className="flex items-start gap-1.5 rounded border bg-surface p-3 text-sm text-ink-soft">
            <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            Nothing yet — a month appears here once it's been closed and paid.
          </p>
        ) : (
          <div className="space-y-2">
            {data.history.map(h => (
              <div key={h.month} className="rounded-lg border bg-surface p-3">
                <div className="flex items-baseline justify-between">
                  <p className="text-sm font-medium text-ink">{fmtMonth(h.month)}</p>
                  <p className="text-base font-semibold tabular-nums text-ink">{rupees(h.netPayable)}</p>
                </div>
                <p className="mt-0.5 text-xs text-ink-soft">
                  {h.payableDays} day{h.payableDays === 1 ? '' : 's'}
                  {h.otMinutes > 0 && ` · ${fmtHours(h.otMinutes)} OT (${rupees(h.otPay)})`}
                  {h.deduction > 0 && ` · − ${rupees(h.deduction)} absence`}
                  {h.advanceRecovered > 0 && ` · − ${rupees(h.advanceRecovered)} advance`}
                </p>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  )
}
