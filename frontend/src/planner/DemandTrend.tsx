import { useEffect, useState } from 'react'
import { apiGet } from '../api/client'
import { fmtDateMonth, fmtDayMonth } from './dates'
import { usePersisted } from './persist'

// Demand and fulfilment, the last 8 windows (Tahsin 2026-11-06): ordered on the left, dispatched on the right, with one
// Units / Weight switch and one scale so the two can be read against each other. Each chart has the
// total and one line per channel (a company: FirstClub Bangalore + Hyderabad = FirstClub). Stored per window on the
// server (DemandWeek), recounted only when stale. Colour follows the channel (alphabetical, dataviz slots 1–4 in
// planner.css), never its rank; Total is ink. The open window is hollow on a dashed segment — it can still grow.
interface Channel { key: string; label: string; units: number; kg: number }
interface Totals { units: number; kg: number; unsizedUnits: number; byChannel: Channel[] }
interface Week extends Totals { start: string; end: string; partial: boolean; shipped: Totals; shippedByDue: Totals }
interface Series { key: string; label: string; color: string; width: number; at: (w: Week) => number }

const SLOTS = 4   // validated categorical slots; more channels fold into "Other"

type Metric = 'units' | 'kg'
const METRICS: [Metric, string][] = [['units', 'Units'], ['kg', 'Weight']]
type Basis = 'due' | 'left'
const BASES: [Basis, string][] = [['due', 'By PO due date'], ['left', 'By day it left']]

export default function DemandTrend({ start }: { start: string }) {
  const [metric, setMetric] = usePersisted<Metric>('trendMetric', 'units')
  const [basis, setBasis] = usePersisted<Basis>('trendBasis', 'due')
  const [hover, setHover] = useState<number | null>(null)
  const [weeks, setWeeks] = useState<{ start: string; data: Week[] } | null>(null)
  const [err, setErr] = useState(false)
  useEffect(() => {
    let live = true
    apiGet<Week[]>(`/planner/demand-trend?start=${start}`).then(r => { if (live) { setWeeks({ start, data: r }); setErr(false) } }, () => { if (live) setErr(true) })
    return () => { live = false }
  }, [start])
  const data = weeks?.start === start ? weeks.data : null
  if (err) return <p className="text-xs text-bad">Could not load the 8-week trend.</p>
  // Channels across the 8 weeks, alphabetical: a fixed colour each, whatever the week.
  const labels = new Map<string, string>()
  for (const w of data ?? []) for (const c of [...(w.byChannel ?? []), ...(w.shipped?.byChannel ?? []), ...(w.shippedByDue?.byChannel ?? [])]) labels.set(c.key, c.label)
  const keys = [...labels].sort((a, b) => a[1].localeCompare(b[1])).map(([k]) => k)
  const shown = keys.slice(0, keys.length > SLOTS ? SLOTS - 1 : SLOTS), rest = keys.slice(shown.length)
  // The same channels and colours in both charts; `of` picks ordered or dispatched from a week.
  const series = (of: (w: Week) => Totals): Series[] => [
    // Light channel lines (Tahsin 2026-10-18: subtler); Total bold in ink so it leads.
    { key: 'total', label: 'Total', color: 'var(--color-ink)', width: 2.75, at: w => of(w)?.[metric] ?? 0 },
    ...shown.map((k, i) => ({ key: k, label: labels.get(k)!, color: `var(--series-${i + 1})`, width: 1.25, at: (w: Week) => of(w)?.byChannel?.find(c => c.key === k)?.[metric] ?? 0 })),
    ...(rest.length ? [{ key: 'other', label: 'Other', color: `var(--series-${SLOTS})`, width: 1.25, at: (w: Week) => (of(w)?.byChannel ?? []).filter(c => rest.includes(c.key)).reduce((a, c) => a + c[metric], 0) }] : []),
  ]
  const sentOf = (w: Week) => (basis === 'due' ? w.shippedByDue : w.shipped)
  const ordered = series(w => w), dispatched = series(sentOf)
  const top = data ? Math.max(...[...ordered, ...dispatched].flatMap(s => data.map(s.at))) : 0
  const fmt = metric === 'units' ? (n: number) => Math.round(n).toLocaleString('en-IN') : (n: number) => `${Math.round(n).toLocaleString('en-IN')} kg`
  const unit = metric === 'units' ? 'units' : 'kg'
  const noSize = (of: (w: Week) => Totals) => {
    const n = metric === 'kg' ? data?.reduce((a, w) => a + (of(w)?.unsizedUnits ?? 0), 0) ?? 0 : 0
    return n ? `${n.toLocaleString('en-IN')} units with no pack size are left out of kg.` : undefined
  }
  return (
    <div className="planner-viz">
      <div className="mb-2 flex flex-wrap items-center justify-end gap-3">
        <div className="flex flex-wrap gap-1" role="radiogroup" aria-label="Count Dispatched by">
          {BASES.map(([k, label]) => (
            <button key={k} type="button" role="radio" aria-checked={basis === k} onClick={() => setBasis(k)}
              className={`rounded-full px-3 py-1 text-xs font-bold ${basis === k ? 'bg-accent text-white' : 'bg-surface-alt text-ink-soft hover:text-ink'}`}>{label}</button>
          ))}
        </div>
        <div className="flex flex-wrap gap-1" role="radiogroup" aria-label="Units or weight">
          {METRICS.map(([k, label]) => (
            <button key={k} type="button" role="radio" aria-checked={metric === k} onClick={() => setMetric(k)}
              className={`rounded-full px-3 py-1 text-xs font-bold ${metric === k ? 'bg-accent text-white' : 'bg-surface-alt text-ink-soft hover:text-ink'}`}>{label}</button>
          ))}
        </div>
      </div>
      <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
        <Line title="Ordered · last 8 weeks" weeks={data} series={ordered} fmt={fmt} unit={unit} top={top} hover={hover} setHover={setHover}
          basis="By the PO's due date." note={noSize(w => w)} />
        <Line title="Dispatched · last 8 weeks" weeks={data} series={dispatched} fmt={fmt} unit={unit} top={top} hover={hover} setHover={setHover}
          basis={basis === 'due' ? 'From challans, counted in the week its PO was due, so it never exceeds Ordered. A week can still grow as late shipments go out.' : 'From challans, by the day it left, so a late shipment counts in a later week and a week can exceed Ordered.'} note={noSize(sentOf)} />
      </div>
    </div>
  )
}

const W = 480, H = 200, L = 46, R = 16, T = 14, B = 30

// Round gridlines: a 1 / 2 / 5 step with up to 4 steps above 0 (10k, 20k, 30k — not 12.5k, 25k, 37.5k).
function ticks(v: number) {
  if (v <= 0) return [0, 1]
  const raw = v / 4, p = 10 ** Math.floor(Math.log10(raw)), m = raw / p
  const step = (m <= 1 ? 1 : m <= 2 ? 2 : m <= 5 ? 5 : 10) * p
  return Array.from({ length: Math.ceil(v / step) + 1 }, (_, i) => i * step)
}
const short = (n: number) => (n >= 1e5 ? `${Math.round(n / 1e3)}k` : n >= 1e3 ? `${(n / 1e3).toFixed(n >= 1e4 ? 0 : 1)}k` : `${Math.round(n)}`)

function Line({ title, weeks, series, fmt, unit, top, hover, setHover, basis, note }: {
  title: string; weeks: Week[] | null; series: Series[]; fmt: (n: number) => string; unit: string
  top: number; hover: number | null; setHover: (i: number | null) => void; basis: string; note?: string
}) {
  const card = 'rounded-2xl border border-line bg-surface-solid p-3.5'
  if (!weeks) return <div className={`${card} h-[262px] text-sm text-ink-faint`}>{title}<p className="mt-2">Loading…</p></div>
  const vals = series.map(s => weeks.map(s.at))
  const grid = ticks(top)   // one scale across both charts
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
          <text key={w.start} x={x(i)} y={H - 10} textAnchor="middle" fontSize={10} fill={i === h ? 'var(--color-ink)' : 'var(--color-ink-faint)'}>{fmtDateMonth(w.start)}</text>
        ))}
        <line x1={x(h)} x2={x(h)} y1={T} y2={H - B} stroke="var(--color-ink-faint)" strokeWidth={1} strokeDasharray="3 3" opacity={hover == null ? 0 : 0.7} />
        {/* channels first, Total last (on top) */}
        {[...series.keys()].reverse().map(si => {
          const s = series[si], v = vals[si]
          return (
            <g key={s.key}>
              <path d={path(v, firmIdx)} fill="none" stroke={s.color} strokeWidth={s.width} strokeOpacity={s.key === 'total' ? 1 : 0.85} strokeLinejoin="round" strokeLinecap="round" />
              {lastFirm != null && openIdx.length > 0 && <path d={path(v, [lastFirm, ...openIdx])} fill="none" stroke={s.color} strokeWidth={s.width} strokeOpacity={0.7} strokeDasharray="3 3" strokeLinecap="round" />}
              {/* Points only where they say something: the hovered week, and the open week (hollow). */}
              {weeks.map((w, i) => (i === h || w.partial) && (
                <circle key={w.start} cx={x(i)} cy={y(v[i])} r={i === h ? 3 : 2.5} strokeWidth={1.25}
                  fill={w.partial ? 'var(--color-surface-solid)' : s.color} stroke={w.partial ? s.color : 'var(--color-surface-solid)'} />
              ))}
            </g>
          )
        })}
        {/* the total's latest value, labelled at its point */}
        <text x={x(weeks.length - 1) - 8} y={y(vals[0][weeks.length - 1]) - 8} textAnchor="end" fontSize={11} fontWeight={700} fill="var(--color-ink)">{short(vals[0][weeks.length - 1])}</text>
        {weeks.map((w, i) => (
          <rect key={w.start} x={x(i) - col / 2} y={T} width={col} height={H - T - B} fill="transparent"
            onMouseEnter={() => setHover(i)} onFocus={() => setHover(i)} tabIndex={0} aria-label={`${fmtDayMonth(w.start)}: ${series.map((s, si) => `${s.label} ${fmt(vals[si][i])}`).join(', ')}`} />
        ))}
      </svg>
      <p className="text-[11px] text-ink-faint">{basis} Each point is a 7-day window by its first day. Hollow = still open. {note ?? ''}</p>
      <div className="sr-only"><table>
        <caption>{title}</caption>
        <thead><tr><th>Window</th>{series.map(s => <th key={s.key}>{s.label} ({unit})</th>)}</tr></thead>
        <tbody>{weeks.map((w, i) => <tr key={w.start}><td>{fmtDayMonth(w.start)} – {fmtDayMonth(w.end)}</td>{series.map((s, si) => <td key={s.key}>{fmt(vals[si][i])}</td>)}</tr>)}</tbody>
      </table></div>
    </figure>
  )
}
