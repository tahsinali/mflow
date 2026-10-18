import { Fragment, useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { apiGet } from '../api/client'
import Badge from '../ui/Badge'
import { plannerBadge, type OpenPo } from '../challans/openPos'
import { fmtDayMonth } from './dates'

// Which POs make up the plan (Tahsin 2026-10-18): every open PO the planner counts, with its remaining units and kg —
// so a number that looks wrong can be traced to the orders behind it, and a stray one closed on the Dispatcher.
// Same server list as the Dispatcher's Open POs view; `counted` mirrors plannerDemand.openDemand.
const n = (x: number) => x.toLocaleString('en-IN')
const kg = (x: number) => `${x.toLocaleString('en-IN', { maximumFractionDigits: 1 })} kg`

export default function PlanPos() {
  const [rows, setRows] = useState<OpenPo[] | null>(null)
  const [err, setErr] = useState(false)
  const [open, setOpen] = useState<Record<string, boolean>>({})
  useEffect(() => {
    let live = true
    apiGet<{ rows: OpenPo[] }>('/challans/open-pos').then(r => { if (live) setRows(r.rows) }, () => { if (live) setErr(true) })
    return () => { live = false }
  }, [])
  if (err) return <p className="text-xs text-bad">Could not load the POs behind the plan.</p>
  if (!rows) return null
  const counted = rows.filter(r => r.counted)
  const left = rows.length - counted.length
  const units = counted.reduce((a, r) => a + r.remainingUnits, 0)
  const kgs = counted.reduce((a, r) => a + r.remainingKg, 0)
  const unsized = counted.reduce((a, r) => a + r.unsizedUnits, 0)
  return (
    <details className="rounded-2xl border border-line bg-surface px-3.5 py-2.5 text-sm">
      <summary className="cursor-pointer">
        <b>POs in the plan: {counted.length}</b>
        <span className="ml-2 text-ink-soft">{n(units)} units · {kg(kgs)}{unsized ? ` + ${n(unsized)} units with no pack size` : ''} still to ship</span>
        {left > 0 && <span className="ml-2 text-ink-faint">· {left} more open PO{left === 1 ? '' : 's'} the plan does not count</span>}
      </summary>
      <p className="mt-1 text-xs text-ink-soft">
        Every open order the planner plans for — all dates, not just this week: due today or later, or late but not yet past its expiry.
        A PO that should not be here is closed on the <Link to="/sales-order-dispatcher?view=open" className="font-bold text-accent-ink underline">Dispatcher's Open POs</Link>,
        which also lists the open POs the plan ignores.
      </p>
      <table className="mt-2 w-full text-xs tabular-nums">
        <thead><tr className="text-left text-ink-faint">
          <th className="py-1">Client</th><th>PO</th><th>Target</th><th>Expiry</th><th></th><th className="text-right">Units left</th><th className="text-right">Kg left</th><th></th>
        </tr></thead>
        <tbody>
          {counted.map(r => {
            const k = `${r.poNumber}|${r.clientGstin}`, b = plannerBadge(r)
            return (
              <Fragment key={`${r.draftId}|${k}`}>
                <tr className="border-t border-line-soft">
                  <td className="py-1 pr-2">{r.client}</td>
                  <td className="pr-2 font-mono">
                    <button type="button" className="hover:underline" title="Show the items" onClick={() => setOpen(o => ({ ...o, [k]: !o[k] }))}>{open[k] ? '▾' : '▸'} {r.poNumber}</button>
                  </td>
                  <td className="pr-2">{r.target ? fmtDayMonth(r.target) : '—'}</td>
                  <td className="pr-2 text-ink-soft">{r.expiry ? fmtDayMonth(r.expiry) : '—'}</td>
                  <td className="pr-2"><span title={b.title}><Badge tone={b.tone}>{r.planner === 'late_open' ? `${r.daysLate} d late` : 'due'}</Badge></span></td>
                  <td className="pr-2 text-right">{n(r.remainingUnits)}</td>
                  <td className="pr-2 text-right">{kg(r.remainingKg)}{r.unsizedUnits ? '*' : ''}</td>
                  <td className="text-right"><Link to={`/sales-order-dispatcher?view=open&q=${encodeURIComponent(r.poNumber)}`} className="font-semibold text-accent-ink hover:underline">Close…</Link></td>
                </tr>
                {open[k] && r.lines.map(l => (
                  <tr key={l.clientSku} className="text-ink-soft">
                    <td></td><td colSpan={4} className="pl-4">{l.label ?? l.clientSku} <span className="font-mono text-ink-faint">{l.clientSku}</span></td>
                    <td className="pr-2 text-right">{n(l.remainingUnits)}</td>
                    <td className="pr-2 text-right">{l.remainingKg == null ? '—' : kg(l.remainingKg)}</td><td></td>
                  </tr>
                ))}
              </Fragment>
            )
          })}
        </tbody>
      </table>
      {unsized > 0 && <p className="mt-1 text-[11px] text-ink-faint">* includes items with no pack size on file — their units are counted, their kg is not.</p>}
    </details>
  )
}
