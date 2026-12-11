import { Fragment, useEffect, useState } from 'react'
import type { ProgressResponse } from './types'
import { fmtDayMonth } from './dates'
import { getWindow } from './progressFetch'
import { rangeName, type DemandRange, type Win } from './demandRange'
import { withPack } from './ui'

// Incoming demand's PO list (Tahsin 2026-10-21): the POs whose target date falls in the window, with what they
// ordered — so a person can check every intended PO is counted. Ordered only: no shipped / left / late / close
// (that is Progress and the Dispatcher, not demand). Same server answer as the category table (getProgress is cached).
// GRN done / Shipped (Shobhit 2026-12-08): units the client's GRNs accepted against what we shipped; "—" before the
// slash until a GRN is filed.
const n = (x: number) => x.toLocaleString('en-IN')
// Nothing shipped and no GRN → a plain dash; otherwise "GRN done / shipped", GRN side "—" until one is filed.
const grnOverShipped = (grned: number | null | undefined, shipped: number) =>
  grned == null && !shipped ? '—' : `${grned == null ? '—' : n(grned)} / ${n(shipped)}`

export default function DemandPos({ range, win, sizeOf }: { range: DemandRange; win: Win; sizeOf: (ourSku: string) => number | null }) {
  const { from: start, to: end } = win
  const [d, setD] = useState<{ start: string; data: ProgressResponse } | null>(null)
  const [open, setOpen] = useState<Record<string, boolean>>({})
  useEffect(() => {
    let live = true
    getWindow(start, end).then(r => { if (live) setD({ start, data: r }) }, () => {})
    return () => { live = false }
  }, [start, end])
  const span = range === 'mtd' ? 'this month so far' : `the last ${range} days`
  const runs = d?.start === start ? (d.data.runs ?? []).filter(r => r.due >= start && r.due <= end).sort((a, b) => a.due.localeCompare(b.due) || a.channel.localeCompare(b.channel)) : null
  const kgOf = (items: { ourSku: string; ordered: number }[]) => items.reduce((a, i) => a + (sizeOf(i.ourSku) ?? 0) * i.ordered / 1000, 0)
  const units = (runs ?? []).reduce((a, r) => a + r.items.reduce((s, i) => s + i.ordered, 0), 0)
  return (
    <details className="rounded-2xl border border-line bg-surface px-3.5 py-2.5 text-sm">
      <summary className="cursor-pointer">
        <b>POs due {range === 'mtd' ? 'month to date' : `in the ${rangeName(range).toLowerCase()}`}, {fmtDayMonth(start)} – {fmtDayMonth(end)}: {runs ? runs.reduce((a, r) => a + r.poNumbers.length, 0) : '…'}</b>
        {runs && <span className="ml-2 text-ink-soft">{n(units)} units ordered</span>}
      </summary>
      <p className="mt-1 text-xs text-ink-soft">
        These are the POs whose target date falls in {span}. Target dates are set by rules and may
        not reflect changes made after the PO was issued — please check that every PO you expect is in the list below.
      </p>
      {runs && (runs.length ? (
        <table className="mt-2 w-full text-xs tabular-nums">
          <thead><tr className="text-left text-ink-faint">
            <th className="py-1">Client</th><th>PO</th><th>Target</th><th className="text-right">Units ordered</th><th className="pr-2 text-right">Kg ordered</th><th className="text-right" title="Units accepted on the client's GRNs / units we shipped, for this PO">GRN done / Shipped</th>
          </tr></thead>
          <tbody>
            {runs.map(r => (
              <Fragment key={r.key}>
                <tr className={`border-t border-line-soft ${r.state === 'closed_short' ? 'text-ink-faint' : ''}`} title={r.state === 'closed_short' ? `Closed${r.closeNote ? `: ${r.closeNote}` : ''} — not planned. It still counts as ordered.` : undefined}>
                  <td className="py-1 pr-2">{r.channel}{r.state === 'closed_short' && <span className="ml-1.5 rounded-full bg-line px-1.5 py-0.5 text-[10px] font-bold text-ink-soft">Closed{r.closeNote ? ` · ${r.closeNote}` : ''}</span>}</td>
                  <td className="pr-2 font-mono">
                    <button type="button" className="text-left hover:underline" title="Show the items" onClick={() => setOpen(o => ({ ...o, [r.key]: !o[r.key] }))}>
                      {open[r.key] ? '▾' : '▸'} {r.poNumbers.join(', ')}
                    </button>
                  </td>
                  <td className="pr-2">{fmtDayMonth(r.due)}</td>
                  <td className="pr-2 text-right">{n(r.items.reduce((s, i) => s + i.ordered, 0))}</td>
                  <td className="pr-2 text-right">{n(Math.round(kgOf(r.items) * 10) / 10)} kg</td>
                  <td className="text-right">{grnOverShipped(r.grned, r.dispatched)}</td>
                </tr>
                {open[r.key] && r.items.map(i => (
                  <tr key={i.ourSku} className="text-ink-soft">
                    <td></td><td colSpan={2} className="pl-4">{withPack(i.displayName, sizeOf(i.ourSku))}</td>
                    <td className="pr-2 text-right">{n(i.ordered)}</td>
                    <td className="pr-2 text-right">{sizeOf(i.ourSku) ? `${n(Math.round((sizeOf(i.ourSku)! * i.ordered) / 100) / 10)} kg` : '—'}</td>
                    <td className="text-right">{grnOverShipped(i.grned, i.dispatched)}</td>
                  </tr>
                ))}
              </Fragment>
            ))}
          </tbody>
        </table>
      ) : <p className="mt-2 text-xs text-ink-faint">No PO has a target date in {span}.</p>)}
    </details>
  )
}
