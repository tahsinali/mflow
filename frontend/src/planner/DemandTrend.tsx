import { useEffect, useState } from 'react'
import { apiGet } from '../api/client'
import { fmtDateMonth, fmtDayMonth } from './dates'

// Incoming demand, the last 8 windows: units and kg ordered, two line charts side by side (Tahsin 2026-10-18) — the
// total and one line per channel (a company: FirstClub Bangalore + Hyderabad = FirstClub). Stored per window on the
// server (DemandWeek), recounted only when stale. Colour follows the channel (alphabetical, dataviz slots 1–4 in
// planner.css), never its rank; Total is ink. The open window is hollow on a dashed segment — it can still grow.
interface Channel { key: string; label: string; units: number; kg: number }
interface Week { start: string; end: string; units: number; kg: number; unsizedUnits: number; partial: boolean; byChannel: Channel[] }
interface Series { key: string; label: string; color: string; width: number; at: (w: Week) => number }

const SLOTS = 4   // validated categorical slots; more channels fold into "Other"

export default function DemandTrend({ start }: { start: string }) {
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
  for (const w of data ?? []) for (const c of w.byChannel ?? []) labels.set(c.key, c.label)
  const keys = [...labels].sort((a, b) => a[1].localeCompare(b[1])).map(([k]) => k)
  const shown = keys.slice(0, keys.length > SLOTS ? SLOTS - 1 : SLOTS), rest = keys.slice(shown.length)
  const series = (m: 'units' | 'kg'): Series[] => [
    // Light lines (Tahsin 2026-10-18: subtler): Total a touch heavier in soft ink, channels hairline-ish.
    { key: 'total', label: 'Total', color: 'var(--color-ink-soft)', width: 1.75, at: w => w[m] },
    ...shown.map((k, i) => ({ key: k, label: labels.get(k)!, color: `var(--series-${i + 1})`, width: 1.25, at: (w: Week) => w.byChannel?.find(c => c.key === k)?.[m] ?? 0 })),
    ...(rest.length ? [{ key: 'other', label: 'Other', color: `var(--series-${SLOTS})`, width: 1.25, at: (w: Week) => (w.byChannel ?? []).filter(c => rest.includes(c.key)).reduce((a, c) => a + c[m], 0) }] : []),
  ]
  const unsized = data?.reduce((a, w) => a + w.unsizedUnits, 0) ?? 0
  return (
    <div className="planner-viz grid grid-cols-1 gap-3 lg:grid-cols-2">
      <Line title="Units ordered · last 8 weeks" weeks={data} series={series('units')} fmt={n => Math.round(n).toLocaleString('en-IN')} unit="units" />
      <Line title="Weight ordered · last 8 weeks" weeks={data} series={series('kg')} fmt={n => `${Math.round(n).toLocaleString('en-IN')} kg`} unit="kg"
        note={unsized ? `${unsized.toLocaleString('en-IN')} units with no pack size are left out of kg.` : undefined} />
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

function Line({ title, weeks, series, fmt, unit, note }: {
  title: string; weeks: Week[] | null; series: Series[]; fmt: (n: number) => string; unit: string; note?: string
}) {
  const [hover, setHover] = useState<number | null>(null)
  const card = 'rounded-2xl border border-line bg-surface-solid p-3.5'
  if (!weeks) return <div className={`${card} h-[262px] text-sm text-ink-faint`}>{title}<p className="mt-2">Loading…</p></div>
  const vals = series.map(s => weeks.map(s.at))
  const grid = ticks(Math.max(...vals.flat()))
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
              <path d={path(v, firmIdx)} fill="none" stroke={s.color} strokeWidth={s.width} strokeOpacity={0.85} strokeLinejoin="round" strokeLinecap="round" />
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
        <text x={x(weeks.length - 1) - 8} y={y(vals[0][weeks.length - 1]) - 8} textAnchor="end" fontSize={10.5} fontWeight={600} fill="var(--color-ink-soft)">{short(vals[0][weeks.length - 1])}</text>
        {weeks.map((w, i) => (
          <rect key={w.start} x={x(i) - col / 2} y={T} width={col} height={H - T - B} fill="transparent"
            onMouseEnter={() => setHover(i)} onFocus={() => setHover(i)} tabIndex={0} aria-label={`${fmtDayMonth(w.start)}: ${series.map((s, si) => `${s.label} ${fmt(vals[si][i])}`).join(', ')}`} />
        ))}
      </svg>
      <p className="text-[11px] text-ink-faint">Each point is a 7-day window by its first day; hover a week for its numbers. Hollow = still open. {note ?? ''}</p>
      <table className="sr-only">
        <caption>{title}</caption>
        <thead><tr><th>Window</th>{series.map(s => <th key={s.key}>{s.label} ({unit})</th>)}</tr></thead>
        <tbody>{weeks.map((w, i) => <tr key={w.start}><td>{fmtDayMonth(w.start)} – {fmtDayMonth(w.end)}</td>{series.map((s, si) => <td key={s.key}>{fmt(vals[si][i])}</td>)}</tr>)}</tbody>
      </table>
    </figure>
  )
}
