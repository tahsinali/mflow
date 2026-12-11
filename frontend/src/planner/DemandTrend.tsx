import { useEffect, useState } from 'react'
import { apiGet } from '../api/client'
import { fmtDateMonth, fmtDayMonth } from './dates'
import { usePersisted } from './persist'
import type { DemandRange } from './demandRange'

// Demand and fulfilment, the last 8 windows. One small chart per channel (Tahsin 2026-11-09), each with two lines: Ordered
// and Dispatched against those same POs, so a channel's fill gap reads straight off its own chart. An "All channels"
// chart leads. A channel is a company (FirstClub Bangalore + Hyderabad = FirstClub). Each chart has its own scale:
// channels differ by 10x and one shared scale would flatten the small ones. Stored per window on the server (DemandWeek),
// recounted only when stale. The open window is hollow on a dashed segment — it can still grow.
// rs (₹ at PO line prices, ex-GST) and unpricedUnits arrive only for a plant manager — the server strips them otherwise.
interface Channel { key: string; label: string; units: number; kg: number; rs?: number }
interface Totals { units: number; kg: number; unsizedUnits: number; rs?: number; unpricedUnits?: number; byChannel: Channel[] }
interface Week extends Totals { start: string; end: string; partial: boolean; shippedByDue: Totals }
interface Series { key: string; label: string; color: string; width: number; at: (w: Week) => number }

export type Metric = 'units' | 'kg' | 'rs'
const METRICS: [Metric, string][] = [['units', 'Units'], ['kg', 'Weight'], ['rs', '₹']]
// Same two colours in every chart: identity is Ordered vs Dispatched, never the channel.
const ORDERED_COLOR = 'var(--color-ink)', DISPATCHED_COLOR = 'var(--series-1)'

// range: Incoming demand's date range (Last 7 / 15 / 30 days, MTD — 8 windows of it, ending today); without it, the
// 8 weeks ending with `start`'s. metric: owned by the caller when given, so the tables below follow the same toggle.
export default function DemandTrend({ start, range, metric: given, setMetric: setGiven }: {
  start: string; range?: DemandRange; metric?: Metric; setMetric?: (m: Metric) => void
}) {
  const [own, setOwn] = usePersisted<Metric>('trendMetric', 'units')
  const chosen = given ?? own, setMetric = setGiven ?? setOwn
  const [hover, setHover] = useState<number | null>(null)
  const [weeks, setWeeks] = useState<{ q: string; data: Week[] } | null>(null)
  const [err, setErr] = useState(false)
  const q = range ? `range=${range}` : `start=${start}`
  useEffect(() => {
    let live = true
    apiGet<Week[]>(`/planner/demand-trend?${q}`).then(r => { if (live) { setWeeks({ q, data: r }); setErr(false) } }, () => { if (live) setErr(true) })
    return () => { live = false }
  }, [q])
  const data = weeks?.q === q ? weeks.data : null
  // ₹ (Tahsin 2026-12-11): offered only when the server sent it, i.e. to a plant manager.
  const hasRs = !!data?.length && data[0].rs !== undefined
  const metric: Metric = chosen === 'rs' && !hasRs ? 'units' : chosen
  if (err) return <p className="text-xs text-bad">Could not load the trend.</p>
  const what = !range || range === '7' ? 'Last 8 weeks, each point a 7-day window by its first day'
    : range === 'mtd' ? 'Last 8 months, each point the 1st of the month up to today\'s day (month to date)'
    : `Last 8 windows of ${range} days, each point ${range} days ending on its last day`
  const fmt = metric === 'units' ? (n: number) => Math.round(n).toLocaleString('en-IN')
    : metric === 'rs' ? (n: number) => `₹${Math.round(n).toLocaleString('en-IN')}` : (n: number) => `${Math.round(n).toLocaleString('en-IN')} kg`
  const unit = metric === 'units' ? 'units' : metric === 'rs' ? '₹' : 'kg'
  const pick = (t: Totals | undefined, key: string | null) => (key == null ? t?.[metric] ?? 0 : t?.byChannel?.find(c => c.key === key)?.[metric] ?? 0)
  const pair = (key: string | null): Series[] => [
    { key: 'ordered', label: 'Ordered', color: ORDERED_COLOR, width: 2.25, at: w => pick(w, key) },
    { key: 'dispatched', label: 'Dispatched', color: DISPATCHED_COLOR, width: 2.25, at: w => pick(w.shippedByDue, key) },
  ]
  // Every channel seen in the 8 weeks, biggest ordered first.
  const labels = new Map<string, string>()
  for (const w of data ?? []) for (const c of [...(w.byChannel ?? []), ...(w.shippedByDue?.byChannel ?? [])]) labels.set(c.key, c.label)
  const orderedSum = (k: string) => (data ?? []).reduce((a, w) => a + pick(w, k), 0)
  const channels = [...labels.keys()].sort((a, b) => orderedSum(b) - orderedSum(a) || labels.get(a)!.localeCompare(labels.get(b)!))
  const charts = [{ key: 'all', title: 'All channels', series: pair(null) }, ...channels.map(k => ({ key: k, title: labels.get(k)!, series: pair(k) }))]
  const unsized = metric === 'kg' ? (data ?? []).reduce((a, w) => a + (w.unsizedUnits ?? 0) + (w.shippedByDue?.unsizedUnits ?? 0), 0) : 0
  const unpriced = metric === 'rs' ? (data ?? []).reduce((a, w) => a + (w.unpricedUnits ?? 0), 0) : 0
  return (
    <div className="planner-viz">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-3">
        <p className="text-[11px] text-ink-faint">
          {what}; hollow = still open. Ordered is by the PO's due date. Dispatched is from challans,
          counted in the window its PO was due, so it never exceeds Ordered and can still grow as late shipments go out. Each chart has its own scale.
          {unsized ? ` ${unsized.toLocaleString('en-IN')} units with no pack size are left out of kg.` : ''}
          {metric === 'rs' ? ` ₹ = units × the PO line's price, before GST.${unpriced ? ` ${unpriced.toLocaleString('en-IN')} ordered units had no price on their PO and are left out.` : ''}` : ''}
        </p>
        <div className="flex flex-wrap gap-1" role="radiogroup" aria-label="Units or weight">
          {METRICS.filter(([k]) => k !== 'rs' || hasRs).map(([k, label]) => (
            <button key={k} type="button" role="radio" aria-checked={metric === k} onClick={() => setMetric(k)}
              className={`rounded-full px-3 py-1 text-xs font-bold ${metric === k ? 'bg-accent text-white' : 'bg-surface-alt text-ink-soft hover:text-ink'}`}>{label}</button>
          ))}
        </div>
      </div>
      <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3">
        {data && !channels.length && <p className="text-sm text-ink-faint">No orders in these 8 windows.</p>}
        {(data ? charts : [{ key: 'all', title: 'All channels', series: pair(null) }]).map(c => {
          const top = data ? Math.max(0, ...c.series.flatMap(s => data.map(s.at))) : 0
          return <Line key={c.key} title={c.title} weeks={data} series={c.series} fmt={fmt} unit={unit} top={top} hover={hover} setHover={setHover} />
        })}
      </div>
    </div>
  )
}

const W = 480, H = 200, L = 46, R = 16, T = 14, B = 30
// Each point is a 7-day window: the axis names the whole window ("14–20 Nov"), not its first day (Tahsin 2026-11-20 —
// "14 Nov" read as if the data stopped on the 14th).
function span(start: string, end: string) {
  const [d1, m1] = fmtDateMonth(start).split(' '), [d2, m2] = fmtDateMonth(end).split(' ')
  return m1 === m2 ? `${d1}–${d2} ${m2}` : `${d1} ${m1}–${d2} ${m2}`
}

// Round gridlines: a 1 / 2 / 5 step with up to 4 steps above 0 (10k, 20k, 30k — not 12.5k, 25k, 37.5k).
function ticks(v: number) {
  if (v <= 0) return [0, 1]
  const raw = v / 4, p = 10 ** Math.floor(Math.log10(raw)), m = raw / p
  const step = (m <= 1 ? 1 : m <= 2 ? 2 : m <= 5 ? 5 : 10) * p
  return Array.from({ length: Math.ceil(v / step) + 1 }, (_, i) => i * step)
}
// From 1 lakh up, in lakh (₹ totals run into lakhs): 1.5L, 12L.
const short = (n: number) => (n >= 1e5 ? `${(n / 1e5).toFixed(n >= 1e6 ? 0 : 1).replace(/\.0$/, '')}L` : n >= 1e3 ? `${(n / 1e3).toFixed(n >= 1e4 ? 0 : 1)}k` : `${Math.round(n)}`)

function Line({ title, weeks, series, fmt, unit, top, hover, setHover }: {
  title: string; weeks: Week[] | null; series: Series[]; fmt: (n: number) => string; unit: string
  top: number; hover: number | null; setHover: (i: number | null) => void
}) {
  const card = 'rounded-2xl border border-line bg-surface-solid p-3.5'
  if (!weeks) return <div className={`${card} h-[262px] text-sm text-ink-faint`}>{title}<p className="mt-2">Loading…</p></div>
  const vals = series.map(s => weeks.map(s.at))
  const grid = ticks(top)   // this chart's own scale
  const max = grid[grid.length - 1]
  const x = (i: number) => L + (i * (W - L - R)) / Math.max(1, weeks.length - 1)
  const y = (v: number) => T + (H - T - B) * (1 - v / max)
  const firmIdx = weeks.map((w, i) => (w.partial ? -1 : i)).filter(i => i >= 0)
  const openIdx = weeks.map((w, i) => (w.partial ? i : -1)).filter(i => i >= 0)
  const path = (v: number[], idx: number[]) => idx.map((i, k) => `${k ? 'L' : 'M'}${x(i)},${y(v[i])}`).join(' ')
  const lastFirm = firmIdx[firmIdx.length - 1]
  const h = hover ?? weeks.length - 1
  const hw = weeks[h]
  const col = (W - L - R) / Math.max(1, weeks.length - 1)
  return (
    <figure className={card}>
      <figcaption className="font-display text-sm font-bold">{title}</figcaption>
      {/* legend (always, with ≥ 2 series) + the hovered week's value per series: identity never by colour alone */}
      <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11px] text-ink-soft">
        <span className="text-ink-faint">{fmtDayMonth(hw.start)} – {fmtDayMonth(hw.end)}{hw.partial ? ' (open)' : ''}:</span>
        {series.map((s, si) => (
          <span key={s.key} className="inline-flex items-center gap-1">
            <span className="inline-block h-0.5 w-3.5 rounded" style={{ background: s.color, height: s.width }} />
            {s.label} <b className="font-mono text-ink">{fmt(vals[si][h])}</b>
          </span>
        ))}
      </div>
      <svg viewBox={`0 0 ${W} ${H}`} className="mt-1 block h-auto w-full overflow-visible" role="img"
        aria-label={`${title}. ${series.map((s, si) => `${s.label}: ${weeks.map((w, i) => `${fmtDateMonth(w.start)} ${fmt(vals[si][i])}`).join(', ')}`).join('. ')}`}
        onMouseLeave={() => setHover(null)}>
        {grid.map(v => (
          <g key={v}>
            <line x1={L} x2={W - R} y1={y(v)} y2={y(v)} stroke="var(--color-line-soft)" strokeWidth={1} />
            <text x={L - 6} y={y(v) + 3.5} textAnchor="end" fontSize={10} fill="var(--color-ink-faint)">{short(v)}</text>
          </g>
        ))}
        {weeks.map((w, i) => (
          <text key={w.start} x={x(i)} y={H - 10} textAnchor="middle" fontSize={9} fill={i === h ? 'var(--color-ink)' : 'var(--color-ink-faint)'}>{span(w.start, w.end)}</text>
        ))}
        <line x1={x(h)} x2={x(h)} y1={T} y2={H - B} stroke="var(--color-ink-faint)" strokeWidth={1} strokeDasharray="3 3" opacity={hover == null ? 0 : 0.7} />
        {/* Dispatched first, Ordered last (on top) */}
        {[...series.keys()].reverse().map(si => {
          const s = series[si], v = vals[si]
          return (
            <g key={s.key}>
              <path d={path(v, firmIdx)} fill="none" stroke={s.color} strokeWidth={s.width} strokeOpacity={1} strokeLinejoin="round" strokeLinecap="round" />
              {lastFirm != null && openIdx.length > 0 && <path d={path(v, [lastFirm, ...openIdx])} fill="none" stroke={s.color} strokeWidth={s.width} strokeOpacity={0.7} strokeDasharray="3 3" strokeLinecap="round" />}
              {/* Points only where they say something: the hovered week, and the open week (hollow). */}
              {weeks.map((w, i) => (i === h || w.partial) && (
                <circle key={w.start} cx={x(i)} cy={y(v[i])} r={i === h ? 3 : 2.5} strokeWidth={1.25}
                  fill={w.partial ? 'var(--color-surface-solid)' : s.color} stroke={w.partial ? s.color : 'var(--color-surface-solid)'} />
              ))}
            </g>
          )
        })}
        {/* Ordered's latest value, labelled at its point */}
        <text x={x(weeks.length - 1) - 8} y={y(vals[0][weeks.length - 1]) - 8} textAnchor="end" fontSize={11} fontWeight={700} fill="var(--color-ink)">{short(vals[0][weeks.length - 1])}</text>
        {weeks.map((w, i) => (
          <rect key={w.start} x={x(i) - col / 2} y={T} width={col} height={H - T - B} fill="transparent"
            onMouseEnter={() => setHover(i)} onFocus={() => setHover(i)} tabIndex={0} aria-label={`${fmtDayMonth(w.start)}: ${series.map((s, si) => `${s.label} ${fmt(vals[si][i])}`).join(', ')}`} />
        ))}
      </svg>
      <div className="sr-only"><table>
        <caption>{title}</caption>
        <thead><tr><th>Window</th>{series.map(s => <th key={s.key}>{s.label} ({unit})</th>)}</tr></thead>
        <tbody>{weeks.map((w, i) => <tr key={w.start}><td>{fmtDayMonth(w.start)} – {fmtDayMonth(w.end)}</td>{series.map((s, si) => <td key={s.key}>{fmt(vals[si][i])}</td>)}</tr>)}</tbody>
      </table></div>
    </figure>
  )
}
