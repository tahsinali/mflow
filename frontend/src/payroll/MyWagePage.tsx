import { useEffect, useState } from 'react'
import { Wallet, Timer, HandCoins, AlertCircle } from 'lucide-react'
import { apiErrorMessage } from '../api/client'
import { fetchMyWage, rupees, fmtHours, fmtMonth, type MyWage } from './api'

// The worker's own pay. Self-only — the endpoint takes no userId and reads the caller's token,
// so there is no version of this screen that shows somebody else's money.
//
// Written for the person who earns it, not for whoever computes it: the big number is what they
// will be handed, and every line under it explains how it got there. Anything the worker cannot
// act on (policy snapshots, divisors, the org's wage pool) is deliberately absent.
//
// The one number that can move is called out rather than hidden — see the pending-overtime and
// advance notes below.

function Row({ label, value, muted, strong }: {
  label: string; value: string; muted?: boolean; strong?: boolean
}) {
  return (
    <div className="flex items-baseline justify-between py-1.5">
      <span className={`text-sm ${muted ? 'text-gray-500' : 'text-gray-700'}`}>{label}</span>
      <span className={`tabular-nums ${strong ? 'text-base font-semibold text-gray-900' : 'text-sm text-gray-800'}`}>
        {value}
      </span>
    </div>
  )
}

export default function MyWagePage() {
  const [data, setData] = useState<MyWage | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')

  useEffect(() => {
    void (async () => {
      try { setData(await fetchMyWage()) }
      catch (e) { setError(apiErrorMessage(e)) }
      finally { setLoading(false) }
    })()
  }, [])

  if (loading) return <div className="p-6 text-sm text-gray-500">Loading…</div>
  if (error) return <div className="p-6 text-sm text-red-600">{error}</div>
  if (!data) return null

  const c = data.current

  return (
    <div className="mx-auto max-w-lg space-y-4 p-4">
      <div>
        <h1 className="text-lg font-semibold text-gray-900">My Wage</h1>
        <p className="text-sm text-gray-500">{fmtMonth(data.month)}</p>
      </div>

      {!c && (
        // No wage row on file. Saying "₹0" here would read as "you earned nothing", which is a
        // different and much worse claim than "we haven't set your wage up yet".
        <div className="rounded border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900">
          Your wage hasn't been set up yet, so there's nothing to show for this month. Your
          attendance is still being recorded — ask your supervisor to get your wage added.
        </div>
      )}

      {c && (
        <>
          <div className="rounded-lg border bg-white p-4">
            <p className="text-xs uppercase tracking-wide text-gray-500">
              {data.status === 'closed' ? 'Final for this month' : 'Expected this month'}
            </p>
            <p className="mt-1 text-3xl font-semibold tabular-nums text-gray-900">
              {rupees(c.projectedTakeHome)}
            </p>
            {data.status === 'open' && (
              <p className="mt-1 text-xs text-gray-500">
                Assumes you work the {c.remainingWorkingDays} day{c.remainingWorkingDays === 1 ? '' : 's'} left
                this month. Your attendance so far is counted as it stands.
              </p>
            )}

            <div className="mt-3 divide-y border-t pt-2">
              <Row label={`Wage for ${c.payableDays} day${c.payableDays === 1 ? '' : 's'} worked`} value={rupees(c.projectedEarned)} />
              {c.deduction > 0 && (
                <Row
                  label={`Less ${c.unauthorisedDays} unauthorised absence${c.unauthorisedDays === 1 ? '' : 's'}`}
                  value={`− ${rupees(c.deduction)}`}
                />
              )}
              {c.approvedOtPay > 0 && (
                <Row label={`Overtime approved (${fmtHours(c.approvedOtMinutes)})`} value={`+ ${rupees(c.approvedOtPay)}`} />
              )}
              {c.advanceOutstanding > 0 && (
                <Row label="Less advance repayment" value={`− ${rupees(c.advanceOutstanding)}`} />
              )}
              <Row label="Take home" value={rupees(c.projectedTakeHome)} strong />
            </div>
          </div>

          {/* Pending overtime sits OUTSIDE the headline on purpose. It hasn't been approved, so
              folding it in would let the big number fall after the worker has already read it —
              and a rejection would feel like a deduction rather than a decision. */}
          {c.pendingOtMinutes > 0 && (
            <div className="flex items-start gap-2 rounded-lg border border-blue-200 bg-blue-50 p-3">
              <Timer className="mt-0.5 h-4 w-4 shrink-0 text-blue-600" />
              <div className="text-sm text-blue-900">
                <p className="font-medium">
                  {rupees(c.pendingOtPay)} more once your overtime is approved
                </p>
                <p className="text-xs text-blue-700">
                  {fmtHours(c.pendingOtMinutes)} of overtime is waiting on your manager. It's not in
                  the amount above until it's approved.
                </p>
              </div>
            </div>
          )}

          {c.advanceOutstanding > 0 && (
            <div className="flex items-start gap-2 rounded-lg border border-gray-200 bg-gray-50 p-3">
              <HandCoins className="mt-0.5 h-4 w-4 shrink-0 text-gray-500" />
              <div className="text-sm text-gray-700">
                <p className="font-medium">
                  {data.status === 'closed' ? 'Advance recovered' : 'Advance outstanding'}: {rupees(c.advanceOutstanding)}
                </p>
                {/* Only an assumption while the month is open. Once closed, the recovery is what
                    was actually taken, so promising "you'll receive more" would be a lie. The
                    caveat is honest about a number nobody can derive: the recovery amount is
                    entered by management at close, not computed from a rule. */}
                {data.status === 'open' && (
                  <p className="text-xs text-gray-500">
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
        <h2 className="mb-2 flex items-center gap-1.5 text-sm font-semibold text-gray-900">
          <Wallet className="h-4 w-4 text-gray-400" /> Paid earlier
        </h2>
        {data.history.length === 0 ? (
          <p className="flex items-start gap-1.5 rounded border bg-white p-3 text-sm text-gray-500">
            <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            Nothing yet — a month appears here once it's been closed and paid.
          </p>
        ) : (
          <div className="space-y-2">
            {data.history.map(h => (
              <div key={h.month} className="rounded-lg border bg-white p-3">
                <div className="flex items-baseline justify-between">
                  <p className="text-sm font-medium text-gray-900">{fmtMonth(h.month)}</p>
                  <p className="text-base font-semibold tabular-nums text-gray-900">{rupees(h.netPayable)}</p>
                </div>
                <p className="mt-0.5 text-xs text-gray-500">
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
