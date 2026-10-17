import { useEffect, useState } from 'react'
import { apiGet } from '../api/client'
import SegmentedControl from '../ui/SegmentedControl'
import type { OrderStatus, ProgressResponse } from './types'
import { addDays, fmtDayMonth } from './dates'
import { eyebrow } from './ui'

// What got done and whether each open order is on track. Packed = filling counts from the week board;
// dispatched = challans. A day with a plan but no count is "not counted" — never guessed.
const STATUS: Record<OrderStatus, { label: (o: { short: number; missing: string[]; due: string }) => string; cls: string }> = {
  short: { label: o => `Short ${o.short.toLocaleString('en-IN')}: plan more before ${fmtDayMonth(o.due)}`, cls: 'bg-bad-soft text-bad' },
  unknown: { label: o => `Can't tell: ${o.missing.map(fmtDayMonth).join(', ')} not counted`, cls: 'border border-dashed border-ink-faint text-ink-soft' },
  on_track: { label: () => 'On track', cls: 'bg-good-soft text-good-ink' },
  ready: { label: () => 'Packed, ready to dispatch', cls: 'bg-good-soft text-good-ink' },
}

export default function ProgressView({ today }: { today: string }) {
  const [span, setSpan] = useState<'0' | '1' | '7'>('1')
  const [data, setData] = useState<ProgressResponse | null>(null)
  const [err, setErr] = useState<string | null>(null)
  useEffect(() => {
    let live = true
    const to = span === '0' ? today : addDays(today, -1), from = span === '7' ? addDays(today, -7) : to
    setData(null)
    apiGet<ProgressResponse>(`/planner/progress?from=${from}&to=${to}`)
      .then(r => { if (live) { setData(r); setErr(null) } })
      .catch(() => { if (live) setErr('Could not load progress.') })
    return () => { live = false }
  }, [span, today])
  const n = (x: number) => x.toLocaleString('en-IN')
  const card = 'rounded-2xl border border-line bg-surface p-3.5 backdrop-blur-lg'
  return (
    <section className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="font-display text-lg font-bold">
          {data ? (data.from === data.to ? `${data.from === data.today ? 'Today' : 'Yesterday'} · ${fmtDayMonth(data.from)}` : `${fmtDayMonth(data.from)} – ${fmtDayMonth(data.to)}`) : 'Progress'}
        </h2>
        <SegmentedControl options={[{ value: '0', label: 'Today' }, { value: '1', label: 'Yesterday' }, { value: '7', label: 'Last 7 days' }]} value={span} onChange={setSpan} />
      </div>
      {err && <p className="text-xs text-bad">{err}</p>}
      {!data && !err && <p className="text-sm text-ink-soft">Loading…</p>}
      {data && (() => {
        const planned = data.products.reduce((a, p) => a + p.planned, 0)
        const counted = data.products.reduce((a, p) => a + p.planned - p.notCounted, 0)
        const packed = data.products.reduce((a, p) => a + p.packed, 0)
        const shipped = data.products.reduce((a, p) => a + p.dispatched.reduce((x, d) => x + d.units, 0), 0)
        // Dispatch fill rate: shipped (challans) against the Dispatch cells planned, product by product, capped at
        // the plan — an extra shipment of one product never hides a shortfall on another.
        const shippedOf = (p: typeof data.products[number]) => p.dispatched.reduce((x, d) => x + d.units, 0)
        const dPlanned = data.products.reduce((a, p) => a + (p.dispatchPlanned ?? 0), 0)
        const dFilled = data.products.reduce((a, p) => a + Math.min(shippedOf(p), p.dispatchPlanned ?? 0), 0)
        const dExtra = data.products.reduce((a, p) => a + Math.max(0, shippedOf(p) - (p.dispatchPlanned ?? 0)), 0)
        const risk = data.orders.filter(o => o.status === 'short').length, unknown = data.orders.filter(o => o.status === 'unknown').length
        return (
          <>
            <div className="grid grid-cols-[repeat(auto-fit,minmax(170px,1fr))] gap-2.5">
              <div className={card}><span className={eyebrow}>Lines counted</span><b className="block font-display text-2xl">{data.lines.counted} / {data.lines.total}</b>
                <span className="text-xs text-ink-faint">{!data.lines.total ? 'nothing was planned' : data.lines.total - data.lines.counted ? `${data.lines.total - data.lines.counted} still to enter on the week board` : 'all in'}</span></div>
              <div className={card}><span className={eyebrow}>Packed vs plan</span><b className="block font-display text-2xl">{counted ? Math.round((packed / counted) * 100) : 0}%</b>
                <span className="text-xs text-ink-faint">Filling: {n(packed)} packed of {n(counted)} planned on the lines counted so far{planned - counted > 0 ? ` · ${n(planned - counted)} more planned, not counted yet` : ''}</span></div>
              <div className={card}><span className={eyebrow}>Dispatch fill rate</span>
                <b className={`block font-display text-2xl ${dPlanned && dFilled < dPlanned ? 'text-warn' : ''}`}>{dPlanned ? `${Math.round((dFilled / dPlanned) * 100)}%` : '—'}</b>
                <span className="text-xs text-ink-faint">{dPlanned ? `${n(dFilled)} of ${n(dPlanned)} planned dispatch packs shipped (challans)` : 'no dispatch planned on these days'}{data.to === data.today ? ' · today still counting' : ''}{dExtra ? ` · ${n(dExtra)} shipped beyond the plan` : ''}</span></div>
              <div className={card}><span className={eyebrow}>Dispatched</span><b className="block font-display text-2xl">{n(shipped)}</b><span className="text-xs text-ink-faint">packs, from challans</span></div>
              <div className={card}><span className={eyebrow}>Orders at risk</span><b className={`block font-display text-2xl ${risk ? 'text-bad' : ''}`}>{risk}</b><span className="text-xs text-ink-faint">{unknown} can't tell yet</span></div>
            </div>
            <div className={card}>
              <h3 className="font-display text-base font-bold">Packed and dispatched</h3>
              <p className="text-xs text-ink-faint">Packed = filling counts. Dispatch plan = the Dispatch row of the grid; Dispatched = challans; Fill = shipped ÷ planned (capped at 100%). Rolls (NOICE) are their own row; pouch products are shared by clients, so dispatch names the client.</p>
              <div className="mt-2 overflow-x-auto">
                <table className="w-full min-w-[820px] text-[13px] tabular-nums">
                  <thead><tr className={eyebrow}><th className="py-1 text-left">Product</th><th className="text-right">Planned</th><th className="text-right">Packed</th><th className="text-right">Gap</th><th className="w-28" /><th className="pl-3 text-right">Dispatch plan</th><th className="text-left pl-3">Dispatched</th><th className="text-right">Fill</th></tr></thead>
                  <tbody>
                    {data.products.map(p => {
                      const gap = p.packed - (p.planned - p.notCounted)
                      return (
                        <tr key={p.ourSku} className="border-t border-line-soft">
                          <td className="py-1.5 pr-2 font-bold">{p.displayName}</td>
                          <td className="text-right font-mono">{p.planned ? n(p.planned) : '—'}</td>
                          <td className="text-right font-mono">{n(p.packed)}{p.notCounted ? <span className="ml-1 rounded-full border border-dashed border-ink-faint px-1.5 text-[10px] text-ink-soft">{n(p.notCounted)} not counted{data.to === data.today ? ' yet' : ''}</span> : null}</td>
                          <td className={`text-right font-mono ${gap < 0 ? 'font-bold text-bad' : 'text-good-ink'}`}>{p.planned - p.notCounted > 0 ? (gap < 0 ? n(gap) : '✓') : ''}</td>
                          <td className="pl-2"><div className="h-1.5 overflow-hidden rounded bg-line-soft"><i className={`block h-full ${gap < 0 ? 'bg-warn' : 'bg-good'}`} style={{ width: `${p.planned ? Math.min(100, (p.packed / p.planned) * 100) : 0}%` }} /></div></td>
                          <td className="pl-3 text-right font-mono">{p.dispatchPlanned ? n(p.dispatchPlanned) : '—'}</td>
                          <td className="pl-3 text-xs">{p.dispatched.length ? p.dispatched.map(d => `${d.brand} ${n(d.units)}`).join(' · ') : '—'}</td>
                          <td className={`text-right font-mono ${p.dispatchPlanned && shippedOf(p) < p.dispatchPlanned ? 'font-bold text-warn' : 'text-good-ink'}`}>
                            {p.dispatchPlanned ? `${Math.round((Math.min(shippedOf(p), p.dispatchPlanned) / p.dispatchPlanned) * 100)}%` : ''}</td>
                        </tr>
                      )
                    })}
                    {!data.products.length && <tr><td colSpan={8} className="py-3 text-ink-faint">Nothing planned or dispatched on these days.</td></tr>}
                  </tbody>
                </table>
              </div>
            </div>
            <div className={card}>
              <h3 className="font-display text-base font-bold">Open orders: on track?</h3>
              <p className="text-xs text-ink-faint">Still to pack against filling planned before the due date. Short ones need more planned; “can’t tell” ones need yesterday’s counts.</p>
              <div className="mt-2 overflow-x-auto">
                <table className="w-full min-w-[900px] text-[13px] tabular-nums">
                  <thead><tr className={eyebrow}><th className="py-1 text-left">PO</th><th className="text-left">Client</th><th className="text-left">Product</th><th className="text-left">Due</th>
                    <th className="text-right">Open</th><th className="text-right">Packed</th><th className="text-right">Dispatched</th><th className="text-right">Still to pack</th><th className="text-right">Planned before due</th><th className="pl-3 text-left">Status</th></tr></thead>
                  <tbody>
                    {data.orders.map(o => (
                      <tr key={`${o.key}-${o.ourSku}`} className="border-t border-line-soft">
                        <td className="py-1.5 pr-2 font-mono text-xs">{o.poNumbers.join(', ') || '—'}</td>
                        <td className="pr-2">{o.brand}</td>
                        <td className="pr-2">{o.displayName}</td>
                        <td className="pr-2 whitespace-nowrap">{fmtDayMonth(o.due)}</td>
                        <td className="text-right font-mono">{n(o.remaining)}</td>
                        <td className="text-right font-mono">{n(o.packed)}</td>
                        <td className="text-right font-mono">{n(o.dispatched)}</td>
                        <td className="text-right font-mono">{n(o.toPack)}</td>
                        <td className="text-right font-mono">{n(o.plannedAhead)}</td>
                        <td className="pl-3"><span className={`inline-block rounded-full px-2 py-0.5 text-[11px] font-bold ${STATUS[o.status].cls}`}>{STATUS[o.status].label(o)}</span></td>
                      </tr>
                    ))}
                    {!data.orders.length && <tr><td colSpan={10} className="py-3 text-ink-faint">No open orders with a due date.</td></tr>}
                  </tbody>
                </table>
              </div>
            </div>
          </>
        )
      })()}
    </section>
  )
}
