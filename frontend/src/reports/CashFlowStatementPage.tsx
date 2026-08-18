import { useCallback, useEffect, useState } from 'react'
import { fetchCashFlow, type CashFlowStatement, type CashSection, type CashSubtotalLine } from './api'

const rupees = (n: number) => `₹${Math.round(Number(n) || 0).toLocaleString('en-IN')}`
const thisMonth = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }).slice(0, 7)

// Signed money: outflows and negative subtotals render red with a leading minus.
function Signed({ n, bold }: { n: number; bold?: boolean }) {
  const neg = n < 0
  return <span className={`tabular-nums ${bold ? 'font-semibold' : ''} ${neg ? 'text-rose-600' : 'text-gray-900'}`}>
    {neg ? '−' : ''}{rupees(Math.abs(n))}
  </span>
}

// One activity section: inflow lines (＋), an optional inflow-summary row, outflow lines (−), then the
// section net. `inflowSummaryLabel` surfaces the gross cash-in total (used on Operating to answer "how
// much came in"); `footnote` clarifies what that total is (and isn't).
// Largest amount first; the catch-all untagged bucket always sinks to the bottom of its list.
function byAmountUntaggedLast(a: CashSubtotalLine, b: CashSubtotalLine) {
  const au = a.key === '__untagged__', bu = b.key === '__untagged__'
  if (au !== bu) return au ? 1 : -1
  return b.amount - a.amount
}

function Section({ title, section, netLabel, inflowSummaryLabel, footnote, redacted }: {
  title: string; section: CashSection; netLabel: string; inflowSummaryLabel?: string; footnote?: string; redacted?: boolean
}) {
  const inflows = [...section.inflows].sort(byAmountUntaggedLast)
  const outflows = [...section.outflows].sort(byAmountUntaggedLast)
  const empty = !redacted && inflows.length === 0 && outflows.length === 0
  return (
    <div className="mb-4 rounded-lg border border-gray-200 overflow-hidden">
      <div className="px-3 py-2 bg-gray-100 text-[11px] font-bold uppercase tracking-wide text-gray-800">{title}</div>
      <table className="min-w-full text-sm">
        <tbody>
          {empty && (
            <tr><td className="px-3 py-2 text-gray-400 italic" colSpan={2}>No cash movement this month.</td></tr>
          )}
          {!redacted && inflows.map(l => (
            <tr key={`in-${l.key}`} className="border-t border-gray-100">
              <td className="px-3 py-1.5">＋ {l.label}</td>
              <td className="px-3 py-1.5 text-right"><Signed n={l.amount} /></td>
            </tr>
          ))}
          {!redacted && inflowSummaryLabel && inflows.length > 0 && (
            <tr className="border-t border-gray-200 bg-gray-50/40">
              <td className="px-3 py-1.5 text-gray-600 font-medium">{inflowSummaryLabel}</td>
              <td className="px-3 py-1.5 text-right text-gray-700"><Signed n={section.totalIn} /></td>
            </tr>
          )}
          {outflows.map(l => (
            <tr key={`out-${l.key}`} className="border-t border-gray-100">
              <td className="px-3 py-1.5">− {l.label}</td>
              <td className="px-3 py-1.5 text-right"><Signed n={-l.amount} /></td>
            </tr>
          ))}
          {!redacted && (
            <tr className="border-t-2 border-gray-300 bg-gray-50/60">
              <td className="px-3 py-1.5 font-semibold">{netLabel}</td>
              <td className="px-3 py-1.5 text-right"><Signed n={section.net} bold /></td>
            </tr>
          )}
        </tbody>
      </table>
      {footnote && <div className="px-3 py-2 text-[11.5px] leading-snug text-gray-500 border-t border-gray-100 bg-gray-50/30">{footnote}</div>}
    </div>
  )
}

// A bold subtotal band between sections (OCF, FCF, Net Change).
function Subtotal({ label, amount, caption, tone = 'slate' }: { label: string; amount: number; caption?: string; tone?: 'slate' | 'emerald' }) {
  const cls = tone === 'emerald' ? 'border-emerald-600 bg-emerald-50 text-emerald-900' : 'border-slate-400 bg-slate-50 text-slate-900'
  return (
    <div className={`mb-4 flex items-baseline justify-between rounded-lg border px-4 py-2.5 ${cls}`}>
      <div>
        <span className="font-bold tracking-wide uppercase text-sm">{label}</span>
        {caption && <span className="ml-2 text-xs text-gray-500 normal-case">{caption}</span>}
      </div>
      <span className="text-lg"><Signed n={amount} bold /></span>
    </div>
  )
}

export default function CashFlowStatementPage() {
  const [month, setMonth] = useState(thisMonth())
  const [rep, setRep] = useState<CashFlowStatement | null>(null)
  const [err, setErr] = useState('')

  const load = useCallback(async () => {
    try {
      setErr('')
      setRep(await fetchCashFlow(month))
    } catch (e: any) {
      setErr(/403|forbidden/i.test(e.message) ? 'The Cash Flow Statement is visible to the plant manager only.' : 'Failed to load.')
    }
  }, [month])
  useEffect(() => { load() }, [load])

  const tiesOut = rep ? Math.abs(rep.discrepancy) <= 0.5 : true
  const redacted = !!rep?.redacted

  return (
    <div className="p-4 max-w-3xl">
      <div className="flex flex-wrap items-center gap-3 mb-1">
        <h1 className="text-xl font-semibold">Cash Flow Statement</h1>
        <label className="text-sm text-gray-500 flex items-center gap-1">Month
          <input type="month" value={month} onChange={e => setMonth(e.target.value)} className="border rounded px-2 py-1" /></label>
      </div>
      <p className="text-sm text-gray-500 mb-3">
        Direct method, from committed bank statements. Inter-account transfers excluded; all accounts pooled.
      </p>

      {/* Honest labeling — Phase A ships the statement; the US-GAAP net-income→OCF reconciliation
          (which needs a fixed-asset/depreciation register) is a separate follow-on. */}
      <div className="text-xs text-slate-600 bg-slate-50 border border-slate-200 rounded p-2.5 mb-3">
        US-GAAP classification: interest paid & taxes → Operating · capex → Investing · loans & owner draws → Financing.
        The net-income→operating-cash reconciliation is pending a fixed-asset/depreciation register.
      </div>

      {redacted && (
        <div className="text-sm text-indigo-800 bg-indigo-50 border border-indigo-200 rounded p-2.5 mb-3">
          Income figures are hidden for your role — outflows (spend) only, below. Cash-in totals, net
          cash flow, and the bank tie-out aren't shown since they'd reveal income.
        </div>
      )}

      {err && <div className="text-amber-700 bg-amber-50 border border-amber-200 rounded p-3 mb-3">{err}</div>}

      {rep && (
        <>
          <Section title="Operating activities" section={rep.operating} netLabel="Net cash from operating" redacted={redacted}
            inflowSummaryLabel="Total cash received (incl. GST)"
            footnote="Inflows are gross bank receipts — GST-inclusive, and cash actually banked. This is NOT accrual revenue and NOT net income, and no tax rate is applied anywhere. The GST collected isn't profit — it's remitted to the government, and those payments show as the GST / Taxes outflow above (actual tax paid, not a computed figure), so the section nets to real cash." />
          {!redacted && <Subtotal label="Operating Cash Flow" amount={rep.ocf} tone="emerald" />}

          <Section title="Investing activities" section={rep.investing} netLabel="Net cash from investing" redacted={redacted} />
          {!redacted && <Subtotal label="Free Cash Flow" amount={rep.fcf} caption="= OCF − capex" />}

          <Section title="Financing activities" section={rep.financing} netLabel="Net cash from financing" redacted={redacted} />
          {!redacted && <Subtotal label="Net Change in Cash" amount={rep.netChange} tone="emerald" />}

          {/* Tie-out to actual bank-balance movement — mixes income, so skipped entirely when redacted. */}
          {!redacted && <div className={`rounded-lg border px-4 py-3 mb-3 ${tiesOut ? 'border-emerald-200 bg-emerald-50' : 'border-rose-300 bg-rose-50'}`}>
            <div className="flex items-baseline justify-between text-sm">
              <span className="text-gray-600">Bank balance movement (Σ closing − opening)</span>
              <span className="tabular-nums font-medium"><Signed n={rep.balanceDelta} /></span>
            </div>
            {tiesOut
              ? <div className="text-sm text-emerald-700 mt-1">✓ Ties out to the statement.</div>
              : <div className="text-sm text-rose-700 mt-1 font-medium">
                  ⚠ Does not tie out by {rupees(rep.discrepancy)} — a bank line is mis-tagged or a balance is off. Check line tagging.
                </div>}
          </div>}

          {/* No silent drops — untagged lines are counted in Operating but surfaced here to be classified. */}
          {rep.flags.length > 0 && (
            <div className="rounded-lg border border-amber-300 bg-amber-50 px-4 py-3 mb-3">
              <div className="flex items-baseline justify-between gap-3">
                <div className="text-sm font-semibold text-amber-800">⚠ Untagged bank lines counted as Operating</div>
                <div className="text-sm font-semibold text-amber-900 tabular-nums whitespace-nowrap">{rupees(rep.flags.reduce((s, f) => s + f.amount, 0))}</div>
              </div>
              <div className="text-xs text-amber-700 mb-2">
                {rep.flags.length} line{rep.flags.length > 1 ? 's' : ''} with no category — tag them in the bank statement so they land in the right activity. Shown with the bank's own narration to help identify them.
              </div>
              <ul className="text-sm space-y-1">
                {rep.flags.map((f, i) => {
                  const primary = f.description || f.counterparty || (f.categoryLabel && f.categoryLabel !== '(untagged)' ? f.categoryLabel : '') || '(no narration on statement)'
                  return (
                    <li key={i} className="flex justify-between gap-3">
                      <span className="text-gray-800 break-words">
                        {primary}
                        {f.counterparty && f.description ? <span className="text-gray-400"> · {f.counterparty}</span> : null}
                        <span className="text-gray-400"> ({f.direction})</span>
                      </span>
                      <span className="tabular-nums whitespace-nowrap">{rupees(f.amount)}</span>
                    </li>
                  )
                })}
              </ul>
            </div>
          )}

          {rep.accountsMissing.length > 0 && (
            <div className="text-xs text-gray-500 bg-gray-50 border border-gray-200 rounded p-2.5">
              No committed statement this month for: <b>{rep.accountsMissing.join(', ')}</b>. The tie-out only covers accounts with a committed statement.
            </div>
          )}
        </>
      )}
    </div>
  )
}
