import { useEffect, useState } from 'react'
import { apiGet } from '../api/client'
import type { ProgressResponse } from './types'
import { addDays, fmtDayMonth } from './dates'
import { eyebrow, withPack } from './ui'

// This week against last, by category (the planner's families): where the load went up and where it eased, so effort
// can follow it (Tahsin 2026-10-18). One measure at a time — ordered (units due that week, closed orders included),
// planned packing, packed, dispatched (challans) — in packs, with kg where pack sizes are known.
type Measure = 'ordered' | 'planned' | 'packed' | 'dispatched'
const MEASURES: [Measure, string, string][] = [
  ['ordered', 'Ordered', 'Units on orders due that week (shipped or not)'],
  ['planned', 'Planned', 'Filling planned on those days'],
  ['packed', 'Packed', 'Filling counted on those days'],
  ['dispatched', 'Dispatched', 'Units on challans those days'],
]

// cur: this week's progress when the page already has it (else loaded here). measures: the ones offered (Incoming
// demand shows only Ordered).
export default function WeekCompare({ start, cur: given, families, sizeOf, familyOf, measures = MEASURES.map(x => x[0]) }: {
  start: string; cur?: ProgressResponse | null; families: { id: string; name: string }[]; sizeOf: (ourSku: string) => number | null
  familyOf: (ourSku: string) => string | null   // the planner's family for a product only on an order
  measures?: Measure[]
}) {
  const prevStart = addDays(start, -7)
  const [own, setOwn] = useState<{ start: string; data: ProgressResponse } | null>(null)
  useEffect(() => {
    if (given) return
    let live = true
    apiGet<ProgressResponse>(`/planner/progress?start=${start}`).then(r => { if (live) setOwn({ start, data: r }) }, () => {})
    return () => { live = false }
  }, [start, given])
  const cur = given ?? (own?.start === start ? own.data : null)
  const [prev, setPrev] = useState<{ start: string; data: ProgressResponse } | null>(null)
  const [picked, setM] = useState<Measure>(measures[0])
  const m = measures.includes(picked) ? picked : measures[0]
  useEffect(() => {
    let live = true
    apiGet<ProgressResponse>(`/planner/progress?start=${prevStart}`).then(r => { if (live) setPrev({ start: prevStart, data: r }) }, () => {})
    return () => { live = false }
  }, [prevStart])
  const last = prev?.start === prevStart ? prev.data : null

  // Units per product for the measure in one week.
  const units = (d: ProgressResponse, from: string, to: string) => {
    const out = new Map<string, number>()
    const add = (sku: string, u: number) => out.set(sku, (out.get(sku) ?? 0) + u)
    if (m === 'ordered') { for (const r of d.runs ?? []) if (r.due >= from && r.due <= to) for (const i of r.items) add(i.ourSku, i.ordered) }
    else for (const p of d.products) add(p.ourSku, m === 'planned' ? p.planned : m === 'packed' ? p.packed : p.dispatched.reduce((a, x) => a + x.units, 0))
    return out
  }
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
  const curU = units(cur, start, addDays(start, 6))
  const lastU = last ? units(last, prevStart, addDays(prevStart, 6)) : new Map<string, number>()
  const rows = [...families.map(f => f.id), ''].map(id => ({ id, label: id ? name.get(id)! : 'No category', now: sum(curU, id), was: sum(lastU, id) }))
    .filter(r => r.now.packs || r.was.packs)
  // Product level (Tahsin 2026-10-18): the same columns per product, grouped under its category in the same order.
  const label = new Map<string, string>()
  for (const d of [last, cur]) { for (const p of d?.products ?? []) label.set(p.ourSku, p.displayName); for (const r of d?.runs ?? []) for (const i of r.items) label.set(i.ourSku, i.displayName) }
  const famIdx = (sku: string) => { const f = famOf.get(sku) ?? ''; const i = families.findIndex(x => x.id === f); return i < 0 ? families.length : i }
  const prodRows = [...new Set([...curU.keys(), ...lastU.keys()])]
    .map(sku => ({ sku, name: withPack(label.get(sku) ?? sku.split(':').pop()!, sizeOf(sku)), cat: name.get(famOf.get(sku) ?? '') ?? 'No category', now: curU.get(sku) ?? 0, was: lastU.get(sku) ?? 0, g: sizeOf(sku) }))
    .filter(x => x.now || x.was)
    .sort((a, b) => famIdx(a.sku) - famIdx(b.sku) || a.name.localeCompare(b.name))
  const total = rows.reduce((a, r) => ({ now: a.now + r.now.packs, was: a.was + r.was.packs, nowKg: a.nowKg + r.now.kg, wasKg: a.wasKg + r.was.kg }), { now: 0, was: 0, nowKg: 0, wasKg: 0 })
  // Every order due in all 7 days, each week. A channel that sends a PO every day (NOICE) may still add some to a week
  // not over yet — a tooltip on its row says so (Tahsin 2026-10-18).
  const ongoing = cur.today >= start && cur.today < addDays(start, 6)
  const daily = (label: string) => /noice/i.test(label)
  const n = (x: number) => Math.round(x).toLocaleString('en-IN')
  const delta = (now: number, was: number) => {
    const d = now - was
    const pct = was ? Math.round((d / was) * 100) : null
    // Change = this week − last week (+ = up). Up = green, down = amber (Tahsin 2026-10-18); flat = plain.
    const cls = !d ? 'text-ink-soft' : d > 0 ? 'text-good-ink' : 'text-warn'
    return <>
      <td className={`text-right font-mono font-bold ${cls}`}>{d > 0 ? '+' : ''}{n(d)}</td>
      <td className={`text-right font-mono ${cls}`}>{pct == null ? (now ? 'new' : '—') : `${pct > 0 ? '+' : ''}${pct}%`}</td>
    </>
  }

  return (
    <div className="rounded-2xl border border-line bg-surface p-3.5 backdrop-blur-lg">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="font-display text-base font-bold">{measures.length === 1 ? `${MEASURES.find(x => x[0] === m)![1]}: this week vs last week, by category` : 'This week vs last week, by category'}</h3>
        {measures.length > 1 && <div className="flex flex-wrap gap-1" role="radiogroup" aria-label="Measure">
          {MEASURES.filter(x => measures.includes(x[0])).map(([k, label, title]) => (
            <button key={k} type="button" role="radio" aria-checked={m === k} title={title} onClick={() => setM(k)}
              className={`rounded-full px-3 py-1 text-xs font-bold ${m === k ? 'bg-accent text-white' : 'bg-surface-alt text-ink-soft hover:text-ink'}`}>{label}</button>
          ))}
        </div>}
      </div>
      <p className="text-xs text-ink-faint">
        {fmtDayMonth(start)} – {fmtDayMonth(addDays(start, 6))} against {fmtDayMonth(prevStart)} – {fmtDayMonth(addDays(prevStart, 6))}. {MEASURES.find(x => x[0] === m)![2]}, in packs
        (kg below where pack sizes are known). Change = this week − last week: <span className="text-good-ink">green</span> = up, <span className="text-warn">amber</span> = down.
      </p>
      {!last ? <p className="mt-2 text-sm text-ink-faint">Loading last week…</p> : (
        <div className="mt-2 overflow-x-auto">
          <table className="w-full min-w-[640px] text-[13px] tabular-nums">
            <thead><tr className={eyebrow}><th className="py-1 text-left">Category</th><th className="text-right">Last week</th><th className="text-right">This week</th><th className="text-right">Change</th><th className="text-right">%</th></tr></thead>
            <tbody>
              {rows.map(r => (
                <tr key={r.id || 'none'} className="border-t border-line-soft">
                  <td className="py-1.5 pr-2 font-bold">{r.label}{ongoing && daily(r.label) && (
                    <span className="ml-1 cursor-help font-normal text-ink-faint" title="All orders for the week may not have arrived. Please check yourself.">ⓘ</span>)}</td>
                  <td className="text-right font-mono text-ink-soft">{n(r.was.packs)}{r.was.kg ? <span className="block text-[10px] text-ink-faint">{r.was.sized ? '' : '~'}{n(r.was.kg)} kg</span> : null}</td>
                  <td className="text-right font-mono">{n(r.now.packs)}{r.now.kg ? <span className="block text-[10px] text-ink-faint">{r.now.sized ? '' : '~'}{n(r.now.kg)} kg</span> : null}</td>
                  {delta(r.now.packs, r.was.packs)}
                </tr>
              ))}
              {!rows.length && <tr><td colSpan={5} className="py-3 text-ink-faint">Nothing either week.</td></tr>}
              {rows.length > 0 && (
                <tr className="border-t-2 border-line font-bold">
                  <td className="py-1.5">All categories</td>
                  <td className="text-right font-mono text-ink-soft">{n(total.was)}<span className="block text-[10px] font-normal text-ink-faint">{n(total.wasKg)} kg</span></td>
                  <td className="text-right font-mono">{n(total.now)}<span className="block text-[10px] font-normal text-ink-faint">{n(total.nowKg)} kg</span></td>
                  {delta(total.now, total.was)}
                </tr>
              )}
            </tbody>
          </table>
          <h4 className="mt-5 font-display text-sm font-bold">By product</h4>
          <table className="mt-1 w-full min-w-[720px] text-[13px] tabular-nums">
            <thead><tr className={eyebrow}><th className="py-1 text-left">Product</th><th className="text-left">Category</th><th className="text-right">Last week</th><th className="text-right">This week</th><th className="text-right">Change</th><th className="text-right">%</th></tr></thead>
            <tbody>
              {prodRows.map((x, i) => (
                <tr key={x.sku} className={`border-t ${i > 0 && prodRows[i - 1].cat !== x.cat ? 'border-line' : 'border-line-soft'}`}>
                  <td className="py-1.5 pr-2 font-bold">{x.name}</td>
                  <td className="pr-2 text-xs text-ink-soft">{x.cat}{ongoing && daily(x.cat) && (
                    <span className="ml-1 cursor-help text-ink-faint" title="All orders for the week may not have arrived. Please check yourself.">ⓘ</span>)}</td>
                  <td className="text-right font-mono text-ink-soft">{n(x.was)}{x.g && x.was ? <span className="block text-[10px] text-ink-faint">{n((x.was * x.g) / 1000)} kg</span> : null}</td>
                  <td className="text-right font-mono">{n(x.now)}{x.g && x.now ? <span className="block text-[10px] text-ink-faint">{n((x.now * x.g) / 1000)} kg</span> : null}</td>
                  {delta(x.now, x.was)}
                </tr>
              ))}
              {!prodRows.length && <tr><td colSpan={6} className="py-3 text-ink-faint">Nothing either week.</td></tr>}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}
