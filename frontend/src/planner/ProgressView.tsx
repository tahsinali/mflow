import { Fragment, useEffect, useMemo, useState } from 'react'
import { usePersisted } from './persist'
import type { OrderStatus, ProgressResponse, ProgressRun, RunState } from './types'
import { addDays, fmtDayMonth } from './dates'
import { btn, eyebrow, field } from './ui'
import WeekCompare from './WeekCompare'
import { getProgress, clearProgressCache } from './progressFetch'
import ClosePo from './ClosePo'

// What got done over the planner's 7-day window, and how each order due in it is doing. Same window as the grid
// (one start date for both tabs). Packed = filling counts from the week board; dispatched = challans. A day with
// a plan but no count is "not counted" — never guessed. Orders: by channel, then order run (a batch of POs with
// one due date), then item; completed runs due in the window stay listed, so a week that has shipped keeps its fill.
const ITEM: Record<OrderStatus, { label: (o: { short: number }) => string; cls: string }> = {
  short: { label: o => `Short ${o.short.toLocaleString('en-IN')}`, cls: 'bg-bad-soft text-bad' },
  unknown: { label: () => "Can't tell", cls: 'border border-dashed border-ink-faint text-ink-soft' },
  on_track: { label: () => 'On track', cls: 'bg-good-soft text-good-ink' },
  ready: { label: () => 'Packed', cls: 'bg-good-soft text-good-ink' },
}
const RUN: Record<RunState, { label: (r: ProgressRun) => string; cls: string }> = {
  late: { label: r => `Late · ${(r.ordered - r.dispatched).toLocaleString('en-IN')} not shipped`, cls: 'bg-bad-soft text-bad' },
  // Expired: the PO lapsed and nobody has closed or extended it yet — still a call to make.
  expired: { label: r => `Expired · ${(r.ordered - r.dispatched).toLocaleString('en-IN')} not shipped`, cls: 'bg-[#7f1d1d] text-white' },
  // Closed by a person before it all shipped: grey, with why (Tahsin 2026-11-04). Settled — not at risk.
  closed_short: { label: r => `Closed${r.closeNote ? ` · ${r.closeNote}` : ''} · ${(r.ordered - r.dispatched).toLocaleString('en-IN')} not shipped`, cls: 'bg-line text-ink-soft' },
  short: { label: r => `Short ${r.short.toLocaleString('en-IN')}: plan more before ${fmtDayMonth(r.due)}`, cls: 'bg-bad-soft text-bad' },
  unknown: { label: r => `Can't tell: ${r.missing.map(fmtDayMonth).join(', ')} not counted`, cls: 'border border-dashed border-ink-faint text-ink-soft' },
  on_track: { label: () => 'On track', cls: 'bg-good-soft text-good-ink' },
  ready: { label: () => 'Packed, ready to dispatch', cls: 'bg-good-soft text-good-ink' },
  dispatched: { label: () => 'Dispatched', cls: 'bg-good-soft text-good-ink' },
}
const AT_RISK: RunState[] = ['late', 'expired', 'short']
// One colour per channel (alphabetical), as a band down the left of its section.
const CHANNEL_COLORS = ['#3d6fe0', '#e0742f', '#169c6f', '#c9449c', '#8358d1', '#b8901a', '#1f9fae', '#d93d54', '#5f8a26', '#9a5a2e']
const pct = (a: number, b: number) => (b ? `${Math.round((Math.min(a, b) / b) * 100)}%` : '—')

// families: the planner's product families — the categories (Spice in jars, NOICE Flour, …), in their order.
// sizeOf: a product's pack size in grams, for kg totals (a category mixes 400 g and 5 kg packs).
// onChanged: a PO was closed or reopened here — the grid and Incoming demand reload too.
export default function ProgressView({ start, today, onStart, onChanged, families = [], sizeOf = () => null, familyOf = () => null }: {
  start: string; today: string; onStart: (start: string) => void; onChanged?: () => void
  families?: { id: string; name: string }[]; sizeOf?: (ourSku: string) => number | null; familyOf?: (ourSku: string) => string | null
}) {
  const [data, setData] = useState<ProgressResponse | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const [riskOnly, setRiskOnly] = usePersisted('riskOnly', false)
  const [ver, setVer] = useState(0)
  const [note, setNote] = useState<string | null>(null)
  const closedDone = (text: string) => { setNote(text); clearProgressCache(); setVer(v => v + 1); onChanged?.() }
  const [shownStart, setShownStart] = useState(start)
  useEffect(() => {
    let live = true
    // A new week blanks the view; a refresh after closing a PO keeps it (no jump) until the new answer lands.
    if (shownStart !== start) { setData(null); setShownStart(start) }
    getProgress(start)
      .then(r => { if (live) { setData(r); setErr(null) } })
      .catch(() => { if (live) setErr('Could not load progress.') })
    return () => { live = false }
  }, [start, ver])
  const n = (x: number) => x.toLocaleString('en-IN')
  const card = 'rounded-2xl border border-line bg-surface p-3.5 backdrop-blur-lg'
  const end = addDays(start, 6)

  const channels = useMemo(() => {
    const runs = (data?.runs ?? []).filter(r => !riskOnly || AT_RISK.includes(r.state))
    const by = new Map<string, ProgressRun[]>()
    for (const r of runs) by.set(r.channel, [...(by.get(r.channel) ?? []), r])
    const names = [...new Set((data?.runs ?? []).map(r => r.channel))].sort((a, b) => a.localeCompare(b))
    return [...by].sort((a, b) => a[0].localeCompare(b[0])).map(([name, rs]) => ({ name, runs: rs, color: CHANNEL_COLORS[names.indexOf(name) % CHANNEL_COLORS.length] }))
  }, [data, riskOnly])

  return (
    <section className="flex flex-col gap-3">
      {/* The planner's own window: one start date for the grid and Progress. */}
      <div className="flex flex-wrap items-center gap-2 rounded-2xl border border-line bg-surface px-3 py-2 backdrop-blur-lg" aria-label="Dates shown">
        <h2 className="mr-auto font-display text-lg font-bold">Progress · {fmtDayMonth(start)} – {fmtDayMonth(end)}</h2>
        <button type="button" className={btn} aria-label="Previous 7 days" onClick={() => onStart(addDays(start, -7))}>‹</button>
        <label className={`inline-flex items-center gap-1.5 ${eyebrow}`}>
          Start <input type="date" className={field} aria-label="Progress start date" value={start} onChange={e => e.target.value && onStart(e.target.value)} />
        </label>
        <button type="button" className={btn} aria-label="Next 7 days" onClick={() => onStart(addDays(start, 7))}>›</button>
        {(today < start || today > end) && <button type="button" className={btn} onClick={() => onStart(today)}>This week</button>}
      </div>
      {err && <p className="text-xs text-bad">{err}</p>}
      {note && <p role="status" className="text-xs text-good">{note}</p>}
      {!data && !err && <p className="text-sm text-ink-soft">Loading…</p>}
      {data && (() => {
        const counted = data.products.reduce((a, p) => a + p.planned - p.notCounted, 0)
        const packed = data.products.reduce((a, p) => a + p.packed, 0)
        const shippedOf = (p: typeof data.products[number]) => p.dispatched.reduce((x, d) => x + d.units, 0)
        // Dispatch fill rate: shipped (challans) against the Dispatch cells planned, product by product, capped at
        // the plan — an extra shipment of one product never hides a shortfall on another.
        const dPlanned = data.products.reduce((a, p) => a + (p.dispatchPlanned ?? 0), 0)
        const dFilled = data.products.reduce((a, p) => a + Math.min(shippedOf(p), p.dispatchPlanned ?? 0), 0)
        const dExtra = data.products.reduce((a, p) => a + Math.max(0, shippedOf(p) - (p.dispatchPlanned ?? 0)), 0)
        // Order fill rate: what has shipped on the orders due by today in this window (later ones are not due yet).
        const due = (data.runs ?? []).filter(r => r.due <= data.today)
        const oOrdered = due.reduce((a, r) => a + r.ordered, 0), oShipped = due.reduce((a, r) => a + Math.min(r.dispatched, r.ordered), 0)
        const risk = (data.runs ?? []).filter(r => AT_RISK.includes(r.state)).length
        const anyPast = start <= data.today
        return (
          <>
            <div className="grid grid-cols-[repeat(auto-fit,minmax(170px,1fr))] gap-2.5">
              <div className={card}><span className={eyebrow}>Order fill rate</span>
                <b className={`block font-display text-2xl ${oOrdered && oShipped < oOrdered ? 'text-warn' : ''}`}>{oOrdered ? pct(oShipped, oOrdered) : '—'}</b>
                <span className="text-xs text-ink-faint">{oOrdered ? `${n(oShipped)} of ${n(oOrdered)} ordered shipped, on orders due by today` : 'no orders due yet in these days'}</span></div>
              <div className={card}><span className={eyebrow}>Dispatch vs plan</span>
                <b className={`block font-display text-2xl ${dPlanned && dFilled < dPlanned ? 'text-warn' : ''}`}>{dPlanned ? pct(dFilled, dPlanned) : '—'}</b>
                <span className="text-xs text-ink-faint">{dPlanned ? `${n(dFilled)} of ${n(dPlanned)} planned dispatch packs shipped` : 'no dispatch planned up to today'}{data.to >= data.today && anyPast ? ' · today still counting' : ''}{dExtra ? ` · ${n(dExtra)} beyond the plan` : ''}</span></div>
              <div className={card}><span className={eyebrow}>Packed vs plan</span><b className="block font-display text-2xl">{counted ? pct(packed, counted) : '—'}</b>
                <span className="text-xs text-ink-faint">{counted ? `${n(packed)} packed of ${n(counted)} planned on the lines counted` : 'nothing counted yet'}</span></div>
              <div className={card}><span className={eyebrow}>Lines counted</span><b className="block font-display text-2xl">{data.lines.counted} / {data.lines.total}</b>
                <span className="text-xs text-ink-faint">{!data.lines.total ? 'nothing planned up to today' : data.lines.total - data.lines.counted ? `${data.lines.total - data.lines.counted} still to enter on the weekly roster` : 'all in'}</span></div>
              <div className={card}><span className={eyebrow}>Orders at risk</span><b className={`block font-display text-2xl ${risk ? 'text-bad' : ''}`}>{risk}</b><span className="text-xs text-ink-faint">late, short, or closed without shipping all</span></div>
            </div>

            <div className={card}>
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <h3 className="font-display text-base font-bold">Orders due {fmtDayMonth(start)} – {fmtDayMonth(end)}</h3>
                <label className="inline-flex cursor-pointer items-center gap-1.5 text-xs font-bold text-ink-soft">
                  <input type="checkbox" className="accent-accent" checked={riskOnly} onChange={e => setRiskOnly(e.target.checked)} /> Only orders short or at risk
                </label>
              </div>
              <p className="text-xs text-ink-faint">By channel, then order (a batch of POs due together), then item. Shipped = challans; fill = shipped ÷ ordered. Completed orders stay listed.</p>
              <div className="mt-2 overflow-x-auto">
                <table className="w-full min-w-[820px] border-separate border-spacing-0 text-[13px] tabular-nums">
                  <thead><tr className={eyebrow}>
                    <th className="py-1 pl-3 text-left">Item</th><th className="text-right">Ordered</th><th className="text-right">Shipped</th><th className="text-right">Fill</th><th className="text-right">Still to pack</th><th className="pl-3 text-left">Status</th>
                  </tr></thead>
                  {channels.map(ch => {
                    const o = ch.runs.reduce((a, r) => a + r.ordered, 0), s = ch.runs.reduce((a, r) => a + Math.min(r.dispatched, r.ordered), 0)
                    const band = { boxShadow: `inset 4px 0 0 ${ch.color}` }
                    return (
                      <tbody key={ch.name}>
                        <tr>
                          <td colSpan={6} style={{ ...band, background: `color-mix(in srgb, ${ch.color} 16%, var(--color-surface-solid))` }} className="rounded-t-lg px-3 pb-1.5 pt-2.5">
                            <span className="font-display text-[15px] font-bold">{ch.name}</span>
                            <span className="ml-2 text-xs text-ink-soft">{ch.runs.length} order{ch.runs.length === 1 ? '' : 's'} · {n(s)} of {n(o)} shipped · {pct(s, o)} filled</span>
                          </td>
                        </tr>
                        {ch.runs.map(r => (
                          <Fragment key={r.key}>
                            <tr>
                              <td colSpan={6} style={{ ...band, background: `color-mix(in srgb, ${ch.color} 7%, var(--color-surface-solid))` }} className={`border-t border-line-soft px-3 py-1.5 ${r.state === 'closed_short' ? 'text-ink-faint' : ''}`}>
                                <span className="font-mono text-xs font-bold">{r.poNumbers.join(' · ') || '—'}</span>
                                <span className="ml-2 text-xs text-ink-soft">due {fmtDayMonth(r.due)} · {n(Math.min(r.dispatched, r.ordered))} of {n(r.ordered)} shipped ({pct(r.dispatched, r.ordered)})</span>
                                <span className={`ml-2 inline-block rounded-full px-2 py-0.5 text-[11px] font-bold ${RUN[r.state].cls}`}>{RUN[r.state].label(r)}</span>
                                {data.canClose && r.clientGstin && r.poNumbers.length > 0 && r.state !== 'dispatched' && (['review', 'created', 'completed', 'expired'] as string[]).includes(r.poStatus) && (
                                  <span className="text-xs"><ClosePo closed={r.poStatus === 'completed'} onDone={closedDone}
                                    pos={r.poNumbers.map(poNumber => ({ poNumber, clientGstin: r.clientGstin! }))} /></span>
                                )}
                              </td>
                            </tr>
                            {r.items.map(i => (
                              <tr key={i.ourSku}>
                                <td style={band} className="border-t border-line-soft py-1 pl-6 pr-2">{i.displayName}</td>
                                <td className="border-t border-line-soft text-right font-mono">{n(i.ordered)}</td>
                                <td className="border-t border-line-soft text-right font-mono">{n(i.dispatched)}</td>
                                <td className={`border-t border-line-soft text-right font-mono ${i.dispatched < i.ordered && r.due <= data.today ? 'font-bold text-warn' : ''}`}>{pct(i.dispatched, i.ordered)}</td>
                                <td className="border-t border-line-soft text-right font-mono">{i.status ? n(i.toPack) : ''}</td>
                                <td className="border-t border-line-soft pl-3">{i.status && i.dispatched < i.ordered ? <span className={`inline-block rounded-full px-2 py-0.5 text-[11px] font-bold ${ITEM[i.status].cls}`}>{ITEM[i.status].label(i)}</span> : null}</td>
                              </tr>
                            ))}
                          </Fragment>
                        ))}
                        <tr><td colSpan={6} className="h-2" /></tr>
                      </tbody>
                    )
                  })}
                  {!channels.length && <tbody><tr><td colSpan={6} className="py-3 text-ink-faint">{riskOnly ? 'No orders short or at risk in these days.' : 'No orders due in these days.'}</td></tr></tbody>}
                </table>
              </div>
            </div>

            <WeekCompare start={start} cur={data} families={families} sizeOf={sizeOf} familyOf={familyOf} />

            {/* By category (the planner's families), the same columns summed — packs, plus kg where the pack size is
                known, since a category mixes sizes (Tahsin 2026-10-18). */}
            {(() => {
              const order = new Map(families.map((f, i) => [f.id, i]))
              const name = new Map(families.map(f => [f.id, f.name]))
              const groups = new Map<string, typeof data.products>()
              for (const p of data.products) { const k = p.familyId && name.has(p.familyId) ? p.familyId : ''; groups.set(k, [...(groups.get(k) ?? []), p]) }
              const rows = [...groups.entries()].sort((a, b) => (a[0] ? order.get(a[0])! : 999) - (b[0] ? order.get(b[0])! : 999)).map(([k, ps]) => {
                const sum = (f: (p: typeof ps[number]) => number) => ps.reduce((a, p) => a + f(p), 0)
                const kg = (f: (p: typeof ps[number]) => number) => sum(p => (sizeOf(p.ourSku) ?? 0) * f(p)) / 1000
                return {
                  key: k || 'none', label: k ? name.get(k)! : 'No category', count: ps.length, sized: ps.every(p => sizeOf(p.ourSku) != null),
                  planned: sum(p => p.planned), packed: sum(p => p.packed), notCounted: sum(p => p.notCounted), later: sum(p => p.plannedLater ?? 0),
                  dispatchPlanned: sum(p => p.dispatchPlanned ?? 0), shipped: sum(shippedOf), packedKg: kg(p => p.packed), plannedKg: kg(p => p.planned),
                }
              })
              if (!rows.length) return null
              const kgTxt = (x: number) => `${Math.round(x).toLocaleString('en-IN')} kg`
              return (
                <div className={card}>
                  <h3 className="font-display text-base font-bold">Production: packed and dispatched by category</h3>
                  <p className="text-xs text-ink-faint">Each category is a product family from Rhythm &amp; setup; the products below, added up. Packs, with kg where the pack size is known (~ = some sizes unknown).</p>
                  <div className="mt-2 overflow-x-auto">
                    <table className="w-full min-w-[900px] text-[13px] tabular-nums">
                      <thead><tr className={eyebrow}><th className="py-1 text-left">Category</th><th className="text-right">Planned</th><th className="text-right">Packed</th><th className="text-right">Gap</th><th className="w-24" /><th className="text-right">Later</th><th className="pl-3 text-right">Dispatch plan</th><th className="pl-3 text-right">Dispatched</th><th className="text-right">Fill</th></tr></thead>
                      <tbody>
                        {rows.map(r => {
                          const gap = r.packed - (r.planned - r.notCounted)
                          return (
                            <tr key={r.key} className="border-t border-line-soft">
                              <td className="py-1.5 pr-2 font-bold">{r.label} <span className="text-[11px] font-normal text-ink-faint">· {r.count} product{r.count === 1 ? '' : 's'}</span></td>
                              <td className="text-right font-mono">{r.planned ? n(r.planned) : '—'}{r.planned && r.plannedKg ? <span className="block text-[10px] text-ink-faint">{r.sized ? '' : '~'}{kgTxt(r.plannedKg)}</span> : null}</td>
                              <td className="text-right font-mono">{n(r.packed)}{r.notCounted ? <span className="ml-1 rounded-full border border-dashed border-ink-faint px-1.5 text-[10px] text-ink-soft">{n(r.notCounted)} not counted</span> : null}
                                {r.packedKg ? <span className="block text-[10px] text-ink-faint">{r.sized ? '' : '~'}{kgTxt(r.packedKg)}</span> : null}</td>
                              <td className={`text-right font-mono ${gap < 0 ? 'font-bold text-bad' : 'text-good-ink'}`}>{r.planned - r.notCounted > 0 ? (gap < 0 ? n(gap) : '✓') : ''}</td>
                              <td className="pl-2"><div className="h-1.5 overflow-hidden rounded bg-line-soft"><i className={`block h-full ${gap < 0 ? 'bg-warn' : 'bg-good'}`} style={{ width: `${r.planned ? Math.min(100, (r.packed / r.planned) * 100) : 0}%` }} /></div></td>
                              <td className="text-right font-mono text-ink-soft">{r.later ? n(r.later) : ''}</td>
                              <td className="pl-3 text-right font-mono">{r.dispatchPlanned ? n(r.dispatchPlanned) : '—'}</td>
                              <td className="pl-3 text-right font-mono">{r.shipped ? n(r.shipped) : '—'}</td>
                              <td className={`text-right font-mono ${r.dispatchPlanned && r.shipped < r.dispatchPlanned ? 'font-bold text-warn' : 'text-good-ink'}`}>{r.dispatchPlanned ? pct(r.shipped, r.dispatchPlanned) : ''}</td>
                            </tr>
                          )
                        })}
                      </tbody>
                    </table>
                  </div>
                </div>
              )
            })()}

            <div className={card}>
              <h3 className="font-display text-base font-bold">Production: packed and dispatched by product</h3>
              <p className="text-xs text-ink-faint">Packing is not done per order (one pouch serves every client), so this stays by product. Packed = filling counts up to today; later = filling planned after today. Dispatch plan = the grid's Dispatch row; Dispatched = challans.</p>
              <div className="mt-2 overflow-x-auto">
                <table className="w-full min-w-[900px] text-[13px] tabular-nums">
                  <thead><tr className={eyebrow}><th className="py-1 text-left">Product</th><th className="text-right">Planned</th><th className="text-right">Packed</th><th className="text-right">Gap</th><th className="w-24" /><th className="text-right">Later</th><th className="pl-3 text-right">Dispatch plan</th><th className="pl-3 text-left">Dispatched</th><th className="text-right">Fill</th></tr></thead>
                  <tbody>
                    {data.products.map(p => {
                      const gap = p.packed - (p.planned - p.notCounted)
                      return (
                        <tr key={p.ourSku} className="border-t border-line-soft">
                          <td className="py-1.5 pr-2 font-bold">{p.displayName}</td>
                          <td className="text-right font-mono">{p.planned ? n(p.planned) : '—'}</td>
                          <td className="text-right font-mono">{n(p.packed)}{p.notCounted ? <span className="ml-1 rounded-full border border-dashed border-ink-faint px-1.5 text-[10px] text-ink-soft">{n(p.notCounted)} not counted</span> : null}</td>
                          <td className={`text-right font-mono ${gap < 0 ? 'font-bold text-bad' : 'text-good-ink'}`}>{p.planned - p.notCounted > 0 ? (gap < 0 ? n(gap) : '✓') : ''}</td>
                          <td className="pl-2"><div className="h-1.5 overflow-hidden rounded bg-line-soft"><i className={`block h-full ${gap < 0 ? 'bg-warn' : 'bg-good'}`} style={{ width: `${p.planned ? Math.min(100, (p.packed / p.planned) * 100) : 0}%` }} /></div></td>
                          <td className="text-right font-mono text-ink-soft">{p.plannedLater ? n(p.plannedLater) : ''}</td>
                          <td className="pl-3 text-right font-mono">{p.dispatchPlanned ? n(p.dispatchPlanned) : '—'}</td>
                          <td className="pl-3 text-xs">{p.dispatched.length ? p.dispatched.map(d => `${d.brand} ${n(d.units)}`).join(' · ') : '—'}</td>
                          <td className={`text-right font-mono ${p.dispatchPlanned && shippedOf(p) < p.dispatchPlanned ? 'font-bold text-warn' : 'text-good-ink'}`}>{p.dispatchPlanned ? pct(shippedOf(p), p.dispatchPlanned) : ''}</td>
                        </tr>
                      )
                    })}
                    {!data.products.length && <tr><td colSpan={9} className="py-3 text-ink-faint">Nothing planned or dispatched on these days.</td></tr>}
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
