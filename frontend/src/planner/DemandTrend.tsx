import { useEffect, useState } from 'react'
import { apiGet } from '../api/client'
import { fmtDateMonth, fmtDayMonth } from './dates'

// Incoming demand, the last 8 windows: units and kg ordered, two line charts side by side (Tahsin 2026-10-18). The
// numbers are stored per window on the server (DemandWeek) and only recounted when stale. One series per chart: the
// title names it (no legend); the window still open is a hollow point on a dashed segment — it can still grow.
interface Week { start: string; end: string; units: number; kg: number; unsizedUnits: number; partial: boolean }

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
  const unsized = data?.reduce((a, w) => a + w.unsizedUnits, 0) ?? 0
  return (
    <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
      <Line title="Units ordered · last 8 weeks" weeks={data} value={w => w.units} fmt={n => Math.round(n).toLocaleString('en-IN')} unit="units" />
      <Line title="Weight ordered · last 8 weeks" weeks={data} value={w => w.kg} fmt={n => `${Math.round(n).toLocaleString('en-IN')} kg`} unit="kg"
        note={unsized ? `${unsized.toLocaleString('en-IN')} units with no pack size are left out of kg` : undefined} />
    </div>
  )
}

const W = 480, H = 190, L = 46, R = 16, T = 18, B = 30

// Round gridlines: a 1 / 2 / 5 step with up to 4 steps above 0 (10k, 20k, 30k — not 12.5k, 25k, 37.5k).
function ticks(v: number) {
  if (v <= 0) return [0, 1]
  const raw = v / 4, p = 10 ** Math.floor(Math.log10(raw)), m = raw / p
  const step = (m <= 1 ? 1 : m <= 2 ? 2 : m <= 5 ? 5 : 10) * p
  return Array.from({ length: Math.ceil(v / step) + 1 }, (_, i) => i * step)
}
const short = (n: number) => (n >= 1e5 ? `${Math.round(n / 1e3)}k` : n >= 1e3 ? `${(n / 1e3).toFixed(n >= 1e4 ? 0 : 1)}k` : `${Math.round(n)}`)

function Line({ title, weeks, value, fmt, unit, note }: {
  title: string; weeks: Week[] | null; value: (w: Week) => number; fmt: (n: number) => string; unit: string; note?: string
}) {
  const [hover, setHover] = useState<number | null>(null)
  const card = 'rounded-2xl border border-line bg-surface-solid p-3.5'
  if (!weeks) return <div className={`${card} h-[236px] text-sm text-ink-faint`}>{title}<p className="mt-2">Loading…</p></div>
  const vals = weeks.map(value)
  const grid = ticks(Math.max(...vals))
  const max = grid[grid.length - 1]
  const x = (i: number) => L + (i * (W - L - R)) / Math.max(1, weeks.length - 1)
  const y = (v: number) => T + (H - T - B) * (1 - v / max)
  const firm = weeks.map((w, i) => ({ w, i })).filter(p => !p.w.partial)
  const path = (pts: { i: number }[]) => pts.map((p, k) => `${k ? 'L' : 'M'}${x(p.i)},${y(vals[p.i])}`).join(' ')
  const lastFirm = firm[firm.length - 1]
  const open = weeks.map((w, i) => ({ w, i })).filter(p => p.w.partial)
  const h = hover ?? weeks.length - 1
  const hw = weeks[h]
  return (
    <figure className={card}>
      <figcaption className="flex items-baseline justify-between gap-2">
        <span className="font-display text-sm font-bold">{title}</span>
        <span className="text-xs text-ink-soft">
          {fmtDayMonth(hw.start)} – {fmtDayMonth(hw.end)}: <b className="font-mono text-ink">{fmt(vals[h])}</b>{hw.partial ? ' · in progress' : ''}
        </span>
      </figcaption>
      <svg viewBox={`0 0 ${W} ${H}`} className="mt-1 block h-auto w-full overflow-visible" role="img"
        aria-label={`${title}: ${weeks.map((w, i) => `${fmtDateMonth(w.start)} ${fmt(vals[i])}`).join(', ')}`}
        onMouseLeave={() => setHover(null)}>
        {/* recessive grid + y labels, 0 at the bottom */}
        {grid.map(v => (
          <g key={v}>
            <line x1={L} x2={W - R} y1={y(v)} y2={y(v)} stroke="var(--color-line)" strokeWidth={1} />
            <text x={L - 6} y={y(v) + 3.5} textAnchor="end" fontSize={10} fill="var(--color-ink-faint)">{short(v)}</text>
          </g>
        ))}
        {weeks.map((w, i) => (
          <text key={w.start} x={x(i)} y={H - 10} textAnchor="middle" fontSize={10} fill={i === h ? 'var(--color-ink)' : 'var(--color-ink-faint)'}>{fmtDateMonth(w.start)}</text>
        ))}
        {/* crosshair */}
        <line x1={x(h)} x2={x(h)} y1={T} y2={H - B} stroke="var(--color-ink-faint)" strokeWidth={1} strokeDasharray="3 3" opacity={hover == null ? 0 : 0.7} />
        <path d={path(firm)} fill="none" stroke="var(--color-accent)" strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />
        {lastFirm && open.length > 0 && (
          <path d={path([lastFirm, ...open])} fill="none" stroke="var(--color-accent)" strokeWidth={2} strokeDasharray="4 4" strokeLinecap="round" />
        )}
        {weeks.map((w, i) => (
          <circle key={w.start} cx={x(i)} cy={y(vals[i])} r={i === h ? 5 : 4} strokeWidth={2}
            fill={w.partial ? 'var(--color-surface-solid)' : 'var(--color-accent)'} stroke={w.partial ? 'var(--color-accent)' : 'var(--color-surface-solid)'} />
        ))}
        {/* the latest value, labelled at its point */}
        <text x={x(weeks.length - 1)} y={y(vals[weeks.length - 1]) - 9} textAnchor="end" fontSize={11} fontWeight={700} fill="var(--color-ink)">{short(vals[weeks.length - 1])}</text>
        {/* hit areas: one column per week, bigger than the point */}
        {weeks.map((w, i) => (
          <rect key={w.start} x={x(i) - (W - L - R) / (weeks.length - 1) / 2} y={T} width={(W - L - R) / (weeks.length - 1)} height={H - T - B}
            fill="transparent" onMouseEnter={() => setHover(i)} onFocus={() => setHover(i)} tabIndex={0} aria-label={`${fmtDayMonth(w.start)}: ${fmt(vals[i])}`} />
        ))}
      </svg>
      <p className="text-[11px] text-ink-faint">Each point is a 7-day window by its first day. Hollow = still open. {note ?? ''}</p>
      <table className="sr-only">
        <caption>{title}</caption>
        <thead><tr><th>Window</th><th>{unit}</th></tr></thead>
        <tbody>{weeks.map((w, i) => <tr key={w.start}><td>{fmtDayMonth(w.start)} – {fmtDayMonth(w.end)}</td><td>{fmt(vals[i])}</td></tr>)}</tbody>
      </table>
    </figure>
  )
}
