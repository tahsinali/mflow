import { useEffect, useState } from 'react'
import { getWindow } from './progressFetch'
import DemandTrend, { type Metric } from './DemandTrend'
import { rangeName, type DemandRange, type Win } from './demandRange'
import { usePersisted } from './persist'
import type { ProgressResponse } from './types'
import { addDays, fmtDayMonth } from './dates'
import { eyebrow, withPack } from './ui'

// This week against last, by category (the planner's families): where the load went up and where it eased, so effort
// can follow it (Tahsin 2026-10-18). One measure at a time — ordered (units due that week, closed orders included),
// planned packing, packed, dispatched (challans) — in packs, with kg where pack sizes are known.
type Measure = 'ordered' | 'planned' | 'packed' | 'dispatched'
// Sorting by Change or % (Tahsin 2026-11-20): click a header for biggest first, again for smallest first, again to go
// back to the default (biggest this week first). New (nothing last week) counts as the biggest rise in %.
type SortKey = 'change' | 'pct'
type Sort = { key: SortKey; dir: 'desc' | 'asc' } | null
const nextSort = (s: Sort, key: SortKey): Sort => (s?.key !== key ? { key, dir: 'desc' } : s.dir === 'desc' ? { key, dir: 'asc' } : null)
const metric = (key: SortKey, now: number, was: number) => (key === 'change' ? now - was : was ? (now - was) / was : now ? Infinity : 0)
function bySort<T>(rows: T[], s: Sort, nowOf: (r: T) => number, wasOf: (r: T) => number): T[] {
  if (!s) return rows
  const sign = s.dir === 'desc' ? -1 : 1
  return [...rows].sort((a, b) => {
    const x = metric(s.key, nowOf(a), wasOf(a)), y = metric(s.key, nowOf(b), wasOf(b))
    return x === y ? 0 : sign * (x < y ? -1 : 1)
  })
}
const MEASURES: [Measure, string, string][] = [
  ['ordered', 'Ordered', 'Units on orders due that week (shipped or not)'],
  ['planned', 'Planned', 'Filling planned on those days'],
  ['packed', 'Packed', 'Filling counted on those days'],
  ['dispatched', 'Dispatched', 'Units on challans those days'],
]

// cur: this week's progress when the page already has it (else loaded here). measures: the ones offered (Incoming
// demand shows only Ordered).
// win / prevWin / range (Incoming demand's date range, Tahsin 2026-12-11): the window and the one it is compared with —
// any length, MTD against LMTD. Without them, the 7 days from `start` against the 7 before.
export default function WeekCompare({ start, win, prevWin, range, cur: given, families, sizeOf, familyOf, measures = MEASURES.map(x => x[0]), trend = false }: {
  start: string; win?: Win; prevWin?: Win; range?: DemandRange
  cur?: ProgressResponse | null; families: { id: string; name: string }[]; sizeOf: (ourSku: string) => number | null
  familyOf: (ourSku: string) => string | null   // the planner's family for a product only on an order
  measures?: Measure[]
  trend?: boolean   // the units / kg charts above the category table (Incoming demand)
}) {
  const end = win?.to ?? addDays(start, 6)
  const prevStart = prevWin?.from ?? addDays(start, -7), prevEnd = prevWin?.to ?? addDays(prevStart, 6)
  // Units / Weight (Tahsin 2026-12-11): the charts' toggle also drives the tables' Change and % (and their sort), so a
  // shift between pack sizes reads as the weight it is. Kept with the charts' choice.
  const [metric, setMetric] = usePersisted<Metric>('trendMetric', 'units')
  const byKg = trend && metric === 'kg'
  const [own, setOwn] = useState<{ start: string; data: ProgressResponse } | null>(null)
  useEffect(() => {
    if (given) return
    let live = true
    getWindow(start, end).then(r => { if (live) setOwn({ start, data: r }) }, () => {})
    return () => { live = false }
  }, [start, end, given])
  const cur = given ?? (own?.start === start ? own.data : null)
  const [prev, setPrev] = useState<{ start: string; data: ProgressResponse } | null>(null)
  const [picked, setM] = useState<Measure>(measures[0])
  const [catSort, setCatSort] = useState<Sort>(null)
  const [prodSort, setProdSort] = useState<Sort>(null)
  const m = measures.includes(picked) ? picked : measures[0]
  useEffect(() => {
    let live = true
    getWindow(prevStart, prevEnd).then(r => { if (live) setPrev({ start: prevStart, data: r }) }, () => {})
    return () => { live = false }
  }, [prevStart, prevEnd])
  const last = prev?.start === prevStart ? prev.data : null

  // Units per product for the measure in one week.
  const units = (d: ProgressResponse, from: string, to: string) => {
    const out = new Map<string, number>()
    const add = (sku: string, u: number) => out.set(sku, (out.get(sku) ?? 0) + u)
    if (m === 'ordered') { for (const r of d.runs ?? []) if (r.due >= from && r.due <= to) for (const i of r.items) add(i.ourSku, i.ordered) }
    else for (const p of d.products) add(p.ourSku, m === 'planned' ? p.planned : m === 'packed' ? p.packed : p.dispatched.reduce((a, x) => a + x.units, 0))
    return out
  }
  const sortHead = (s: Sort, set: (s: Sort) => void, key: SortKey, label: string) => (
    <th className="text-right" aria-sort={s?.key === key ? (s.dir === 'desc' ? 'descending' : 'ascending') : 'none'}>
      <button type="button" className="font-bold uppercase hover:underline" title="Click: biggest first · again: smallest first · again: back to the usual order"
        onClick={() => set(nextSort(s, key))}>{label}{s?.key === key ? (s.dir === 'desc' ? ' ↓' : ' ↑') : ''}</button>
    </th>
  )
  if (!cur) return <div className="rounded-2xl border border-line bg-surface p-3.5 text-sm text-ink-faint">Loading…</div>
  const famOf = new Map([...cur.products, ...(last?.products ?? [])].map(p => [p.ourSku, p.familyId ?? '']))
  // An order line carries its product's family (server); older answers fall back to this week's plan.
  for (const d of [cur, last]) for (const r of d?.runs ?? []) for (const i of r.items) if (!famOf.get(i.ourSku)) famOf.set(i.ourSku, i.familyId ?? familyOf(i.ourSku) ?? '')
  const name = new Map(families.map(f => [f.id, f.name]))
  const sum = (u: Map<string, number>, fam: string) => {
    let packs = 0, kg = 0, sized = true
    for (const [sku, n] of u) {
      if ((name.has(famOf.get(sku) ?? '') ? famOf.get(sku) : '') !== fam) continue
      packs += n
      const g = sizeOf(sku)
      if (g == null) { if (n) sized = false } else kg += (n * g) / 1000
    }
    return { packs, kg, sized }
  }
  const curU = units(cur, start, end)
  const lastU = last ? units(last, prevStart, prevEnd) : new Map<string, number>()
  const rows = [...families.map(f => f.id), ''].map(id => ({ id, label: id ? name.get(id)! : 'No category', now: sum(curU, id), was: sum(lastU, id) }))
    .filter(r => r.now.packs || r.was.packs)
    // Biggest this week first, then last week (Tahsin 2026-10-18).
    .sort((a, b) => b.now.packs - a.now.packs || b.was.packs - a.was.packs || a.label.localeCompare(b.label))
  // Product level (Tahsin 2026-10-18): the same columns per product, with its category.
  const label = new Map<string, string>()
  for (const d of [last, cur]) { for (const p of d?.products ?? []) label.set(p.ourSku, p.displayName); for (const r of d?.runs ?? []) for (const i of r.items) label.set(i.ourSku, i.displayName) }
  const prodRows = [...new Set([...curU.keys(), ...lastU.keys()])]
    .map(sku => ({ sku, name: withPack(label.get(sku) ?? sku.split(':').pop()!, sizeOf(sku)), cat: name.get(famOf.get(sku) ?? '') ?? 'No category', now: curU.get(sku) ?? 0, was: lastU.get(sku) ?? 0, g: sizeOf(sku) }))
    .map(x => ({ ...x, nowKg: x.g ? (x.now * x.g) / 1000 : 0, wasKg: x.g ? (x.was * x.g) / 1000 : 0 }))
    .filter(x => x.now || x.was)
    .sort((a, b) => b.now - a.now || b.was - a.was || a.name.localeCompare(b.name))
  const total = rows.reduce((a, r) => ({ now: a.now + r.now.packs, was: a.was + r.was.packs, nowKg: a.nowKg + r.now.kg, wasKg: a.wasKg + r.was.kg }), { now: 0, was: 0, nowKg: 0, wasKg: 0 })
  // Every order due in all 7 days, each week. A channel that sends a PO every day (NOICE) may still add some to a week
  // not over yet — a tooltip on its row says so (Tahsin 2026-10-18).
  const ongoing = cur.today >= start && cur.today < end
  const daily = (label: string) => /noice/i.test(label)
  // Named by their dates, not "this / last week" — the window can be any 7 days (Tahsin 2026-10-18).
  const span = (from: string, to: string) => `${fmtDayMonth(from)} – ${fmtDayMonth(to)}`
  const curName = range ? `${rangeName(range)} (${span(start, end)})` : span(start, end)
  const prevName = range ? `${rangeName(range, true)} (${span(prevStart, prevEnd)})` : span(prevStart, prevEnd)
  const curCol = range ? rangeName(range) : curName, prevCol = range ? rangeName(range, true) : prevName
  const n = (x: number) => Math.round(x).toLocaleString('en-IN')
  // In kg mode the difference is in kg (whole kg); `sized` false = some units had no pack size, so the kg is a floor (~).
  const delta = (now: number, was: number, sized = true) => {
    if (byKg && !sized && !now && !was) return <><td className="text-right font-mono text-ink-faint" title="No pack size: weight unknown">—</td><td className="text-right font-mono text-ink-faint">—</td></>
    const d = now - was
    const pct = was ? Math.round((d / was) * 100) : null
    // Change = this week − last week (+ = up). Up = green, down = amber (Tahsin 2026-10-18); flat = plain.
    const cls = !d ? 'text-ink-soft' : d > 0 ? 'text-good-ink' : 'text-warn'
    return <>
      <td className={`text-right font-mono font-bold ${cls}`}>{byKg && !sized ? '~' : ''}{d > 0 ? '+' : ''}{n(d)}{byKg ? ' kg' : ''}</td>
      <td className={`text-right font-mono ${cls}`}>{pct == null ? (now ? 'new' : '—') : `${pct > 0 ? '+' : ''}${pct}%`}</td>
    </>
  }

  return (
    <div className="rounded-2xl border border-line bg-surface p-3.5 backdrop-blur-lg">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="font-display text-base font-bold">{`${measures.length === 1 ? `${MEASURES.find(x => x[0] === m)![1]}: ` : ''}${curName} vs ${prevName}, by category`}</h3>
        {measures.length > 1 && <div className="flex flex-wrap gap-1" role="radiogroup" aria-label="Measure">
          {MEASURES.filter(x => measures.includes(x[0])).map(([k, label, title]) => (
            <button key={k} type="button" role="radio" aria-checked={m === k} title={title} onClick={() => setM(k)}
              className={`rounded-full px-3 py-1 text-xs font-bold ${m === k ? 'bg-accent text-white' : 'bg-surface-alt text-ink-soft hover:text-ink'}`}>{label}</button>
          ))}
        </div>}
      </div>
      <p className="text-xs text-ink-faint">
        {span(start, end)} against {span(prevStart, prevEnd)}. {MEASURES.find(x => x[0] === m)![2]}, in packs
        (kg below where pack sizes are known). Change = {curCol} − {prevCol}{byKg ? ', in kg' : ', in packs'}: <span className="text-good-ink">green</span> = up, <span className="text-warn">amber</span> = down.
        {byKg && ' Products with no pack size have no weight and show —.'}
      </p>
      {trend && <div className="mt-3"><DemandTrend start={start} range={range} metric={metric} setMetric={setMetric} /></div>}
      {!last ? <p className="mt-2 text-sm text-ink-faint">Loading {prevName}…</p> : (
        <div className="mt-2 overflow-x-auto">
          <table className="w-full min-w-[640px] text-[13px] tabular-nums">
            <thead><tr className={eyebrow}><th className="py-1 text-left">Category</th><th className="text-right" title={prevName}>{prevCol}</th><th className="text-right" title={curName}>{curCol}</th>{sortHead(catSort, setCatSort, 'change', 'Change')}{sortHead(catSort, setCatSort, 'pct', '%')}</tr></thead>
            <tbody>
              {bySort(rows, catSort, r => (byKg ? r.now.kg : r.now.packs), r => (byKg ? r.was.kg : r.was.packs)).map(r => (
                <tr key={r.id || 'none'} className="border-t border-line-soft">
                  <td className="py-1.5 pr-2 font-bold">{r.label}{ongoing && daily(r.label) && (
                    <span className="ml-1 cursor-help font-normal text-ink-faint" title="All orders for the week may not have arrived. Please check yourself.">ⓘ</span>)}</td>
                  <td className="text-right font-mono text-ink-soft">{n(r.was.packs)}{r.was.kg ? <span className="block text-[10px] text-ink-faint">{r.was.sized ? '' : '~'}{n(r.was.kg)} kg</span> : null}</td>
                  <td className="text-right font-mono">{n(r.now.packs)}{r.now.kg ? <span className="block text-[10px] text-ink-faint">{r.now.sized ? '' : '~'}{n(r.now.kg)} kg</span> : null}</td>
                  {byKg ? delta(r.now.kg, r.was.kg, r.now.sized && r.was.sized) : delta(r.now.packs, r.was.packs)}
                </tr>
              ))}
              {!rows.length && <tr><td colSpan={5} className="py-3 text-ink-faint">Nothing in either window.</td></tr>}
              {rows.length > 0 && (
                <tr className="border-t-2 border-line font-bold">
                  <td className="py-1.5">All categories</td>
                  <td className="text-right font-mono text-ink-soft">{n(total.was)}<span className="block text-[10px] font-normal text-ink-faint">{n(total.wasKg)} kg</span></td>
                  <td className="text-right font-mono">{n(total.now)}<span className="block text-[10px] font-normal text-ink-faint">{n(total.nowKg)} kg</span></td>
                  {byKg ? delta(total.nowKg, total.wasKg, rows.every(r => r.now.sized && r.was.sized)) : delta(total.now, total.was)}
                </tr>
              )}
            </tbody>
          </table>
          <h4 className="mt-5 font-display text-sm font-bold">By product</h4>
          <table className="mt-1 w-full min-w-[720px] text-[13px] tabular-nums">
            <thead><tr className={eyebrow}><th className="py-1 text-left">Product</th><th className="text-left">Category</th><th className="text-right" title={prevName}>{prevCol}</th><th className="text-right" title={curName}>{curCol}</th>{sortHead(prodSort, setProdSort, 'change', 'Change')}{sortHead(prodSort, setProdSort, 'pct', '%')}</tr></thead>
            <tbody>
              {bySort(prodRows, prodSort, x => (byKg ? x.nowKg : x.now), x => (byKg ? x.wasKg : x.was)).map(x => (
                <tr key={x.sku} className="border-t border-line-soft">
                  <td className="py-1.5 pr-2 font-bold">{x.name}</td>
                  <td className="pr-2 text-xs text-ink-soft">{x.cat}{ongoing && daily(x.cat) && (
                    <span className="ml-1 cursor-help text-ink-faint" title="All orders for the week may not have arrived. Please check yourself.">ⓘ</span>)}</td>
                  <td className="text-right font-mono text-ink-soft">{n(x.was)}{x.g && x.was ? <span className="block text-[10px] text-ink-faint">{n((x.was * x.g) / 1000)} kg</span> : null}</td>
                  <td className="text-right font-mono">{n(x.now)}{x.g && x.now ? <span className="block text-[10px] text-ink-faint">{n((x.now * x.g) / 1000)} kg</span> : null}</td>
                  {byKg ? delta(x.nowKg, x.wasKg, !!x.g) : delta(x.now, x.was)}
                </tr>
              ))}
              {!prodRows.length && <tr><td colSpan={6} className="py-3 text-ink-faint">Nothing in either window.</td></tr>}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}
