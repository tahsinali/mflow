import { useEffect, useMemo, useState } from 'react'
import { apiGet } from '../api/client'
import { useChartTheme } from '../ui/chartTheme'
import { useAuth } from '../auth/AuthContext'

// Output vs. each worker's own normal. 100% = their long-run (90-day) average for whatever task type
// they did, so kg and units cancel and every worker fits one index. Oversight gets a roster (decliners
// first) and can drill into anyone; a worker sees only their own trend.

interface Series { date: string; index: number }
interface Breakdown {
  taskType: string; label: string; unit: 'kg' | 'units'
  sampleCount: number; building: boolean
  baseline: number | null; recentAvg: number | null; indexPct: number | null
}
interface Trend {
  uid: string; displayName: string; roles: string[]
  d7: number | null; d30: number | null; d90: number | null
  activeDays: number; status: 'ok' | 'building' | 'none'
  flag: 'falling' | 'watch' | null; series: Series[]
  breakdown: Breakdown[]
}
type RosterRow = Omit<Trend, 'breakdown'>

const OVERSIGHT = ['plant_manager', 'ops_manager', 'supervisor', 'quality_manager']

// index → text colour (above / near / below the worker's own normal)
const idxClass = (v: number | null) => v == null ? 'text-ink-faint' : v > 102 ? 'text-good' : v < 96 ? 'text-bad' : 'text-ink-soft'
const nf = (n: number) => n.toLocaleString('en-IN')

// ---- tiny SVG charts -----------------------------------------------------
function Sparkline({ series, w = 150, h = 34 }: { series: Series[]; w?: number; h?: number }) {
  const ct = useChartTheme()
  if (series.length < 2) return <span className="text-[11px] text-ink-faint">—</span>
  const vals = series.map(s => s.index)
  const min = Math.min(...vals, 88), max = Math.max(...vals, 112)
  const x = (i: number) => (i / (series.length - 1)) * w
  const y = (v: number) => h - ((v - min) / (max - min || 1)) * h
  const pts = series.map((s, i) => `${x(i).toFixed(1)},${y(s.index).toFixed(1)}`).join(' ')
  const last = vals[vals.length - 1], base = y(100)
  return (
    <svg width={w} height={h} viewBox={`0 0 ${w} ${h}`} className="overflow-visible" aria-hidden>
      <line x1={0} y1={base} x2={w} y2={base} stroke={ct.grid} strokeWidth={1} strokeDasharray="2 2" />
      <polyline points={pts} fill="none" stroke={ct.series[0]} strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />
      <circle cx={x(series.length - 1)} cy={y(last)} r={3.2} fill={last >= 100 ? ct.good : ct.bad} />
    </svg>
  )
}

function MainChart({ series }: { series: Series[] }) {
  const ct = useChartTheme()
  if (series.length < 2) return <p className="text-sm text-ink-faint py-8 text-center">Not enough days yet to draw a trend.</p>
  const W = 860, H = 210, padL = 34, padB = 22, padT = 10
  const iw = W - padL - 6, ih = H - padB - padT
  const min = Math.min(75, ...series.map(s => s.index)), max = Math.max(120, ...series.map(s => s.index))
  const x = (i: number) => padL + (i / (series.length - 1)) * iw
  const y = (v: number) => padT + ih - ((v - min) / (max - min || 1)) * ih
  const base = y(100)
  const line = series.map((s, i) => `${x(i).toFixed(1)},${y(s.index).toFixed(1)}`).join(' ')
  const areaTop = `${padL},${base} ` + series.map((s, i) => `${x(i).toFixed(1)},${y(Math.max(s.index, 100)).toFixed(1)}`).join(' ') + ` ${x(series.length - 1)},${base}`
  const areaBot = `${padL},${base} ` + series.map((s, i) => `${x(i).toFixed(1)},${y(Math.min(s.index, 100)).toFixed(1)}`).join(' ') + ` ${x(series.length - 1)},${base}`
  const ticks = [80, 90, 100, 110, 120].filter(v => v >= min && v <= max)
  const last = series[series.length - 1].index
  return (
    <svg width="100%" viewBox={`0 0 ${W} ${H}`} className="overflow-visible" role="img" aria-label="Daily self-index over 90 days">
      {ticks.map(v => (
        <g key={v}>
          <line x1={padL} y1={y(v)} x2={W} y2={y(v)} stroke={ct.grid} strokeWidth={1} />
          <text x={padL - 6} y={y(v) + 3} textAnchor="end" className="fill-ink-faint" fontSize={10}>{v}</text>
        </g>
      ))}
      <polygon points={areaTop} fill="rgba(22,163,74,0.12)" />
      <polygon points={areaBot} fill="rgba(220,38,38,0.12)" />
      <line x1={padL} y1={base} x2={W} y2={base} stroke={ct.axis} strokeWidth={1.5} strokeDasharray="4 3" />
      <polyline points={line} fill="none" stroke={ct.series[0]} strokeWidth={2} strokeLinejoin="round" />
      <circle cx={x(series.length - 1)} cy={y(last)} r={4} fill={last >= 100 ? ct.good : ct.bad} stroke={ct.surface} strokeWidth={1.5} />
      <text x={padL} y={H - 6} textAnchor="start" className="fill-ink-faint" fontSize={10}>90d ago</text>
      <text x={W} y={H - 6} textAnchor="end" className="fill-ink-faint" fontSize={10}>today</text>
    </svg>
  )
}

// ---- worker view ---------------------------------------------------------
function Tile({ k, v, cap, hero }: { k: string; v: string; cap?: React.ReactNode; hero?: boolean }) {
  return (
    <div className={`rounded-xl border border-line p-4 ${hero ? 'bg-accent-soft/60' : 'bg-surface'}`}>
      <div className="text-[11px] uppercase tracking-wide text-ink-faint font-semibold">{k}</div>
      <div className={`font-bold tracking-tight mt-0.5 tabular-nums ${hero ? 'text-4xl' : 'text-3xl'}`}>{v}</div>
      {cap && <div className="text-xs text-ink-soft mt-0.5">{cap}</div>}
    </div>
  )
}

function WorkerView({ trend, onBack }: { trend: Trend; onBack?: () => void }) {
  const idx = (v: number | null) => v == null ? '—' : `${v}%`
  const gap = trend.d7 != null && trend.d90 != null ? trend.d7 - trend.d90 : null
  return (
    <div className="space-y-5">
      {onBack && <button onClick={onBack} className="text-sm text-accent font-medium">‹ Team roster</button>}
      <div className="flex items-baseline gap-3 flex-wrap">
        <h2 className="text-xl font-semibold text-ink">{trend.displayName}</h2>
        <span className="text-sm text-ink-faint">{trend.roles.join(' · ') || '—'}</span>
      </div>

      {trend.status === 'none' ? (
        <p className="text-sm text-ink-faint py-10 text-center">No production logged in the last 90 days.</p>
      ) : (
        <>
          <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
            <Tile hero k="Self-index · 7-day" v={idx(trend.d7)} cap={
              trend.status === 'building' ? 'building baseline'
                : gap == null ? undefined
                  : <span className={gap <= -5 ? 'text-bad' : gap >= 5 ? 'text-good' : 'text-ink-soft'}>
                      {gap > 0 ? '▲ +' : gap < 0 ? '▼ ' : '▬ '}{Math.abs(gap)} pts</span>}
            />
            <Tile k="30-day" v={idx(trend.d30)} cap="medium-run" />
            <Tile k="90-day" v={idx(trend.d90)} cap="long-run normal" />
            <Tile k="Active days" v={String(trend.activeDays)} cap="days worked / 90" />
          </div>

          {trend.status === 'building' ? (
            <div className="rounded-xl border border-warn bg-warn-soft p-4 text-sm text-warn">
              Still building this worker's baseline — a task type needs at least 5 completed tasks in the
              last 90 days before it gets an index. Breakdown below shows progress.
            </div>
          ) : (
            <div className="rounded-2xl border border-line bg-surface p-4">
              <h3 className="text-sm font-semibold text-ink">Daily self-index</h3>
              <p className="text-xs text-ink-faint mt-0.5 mb-2">
                Each day = that day's tasks scored against this worker's own 90-day normal for each task type.
                Days not worked are skipped, never counted as zero.
              </p>
              <div className="flex flex-wrap gap-4 text-xs text-ink-soft mb-2">
                <span className="inline-flex items-center gap-1.5"><span className="inline-block w-5 border-t-2 border-accent" /> Daily index</span>
                <span className="inline-flex items-center gap-1.5"><span className="inline-block w-5 border-t border-dashed border-line" /> 100% = own normal</span>
                <span className="text-good">▲ above normal</span>
                <span className="text-bad">▼ below normal</span>
              </div>
              <MainChart series={trend.series} />
            </div>
          )}

          <div>
            <div className="text-[11px] uppercase tracking-wide text-ink-faint font-semibold mb-2">
              By task type — native units, 7-day avg vs 90-day normal
            </div>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              {trend.breakdown.map(b => (
                <div key={b.taskType} className="rounded-xl border border-line bg-surface p-4">
                  <div className="flex justify-between items-baseline">
                    <span className="font-semibold text-sm text-ink">{b.label}</span>
                    {b.building
                      ? <span className="text-[11px] px-2 py-0.5 rounded-full bg-warn-soft text-warn">building ({b.sampleCount}/5)</span>
                      : <span className={`font-bold text-[15px] tabular-nums ${idxClass(b.indexPct)}`}>{b.indexPct == null ? '—' : `${b.indexPct}%`}</span>}
                  </div>
                  <div className="text-xs text-ink-soft mt-0.5">
                    {b.recentAvg != null ? <>{nf(b.recentAvg)} {b.unit}/day recent</> : <span className="text-ink-faint">no work in last 7 days</span>}
                    {b.baseline != null && <> · normal {nf(b.baseline)} {b.unit}</>}
                  </div>
                  <div className="mt-2"><Sparkline series={b.building ? [] : trend.series} w={240} h={38} /></div>
                </div>
              ))}
            </div>
          </div>
        </>
      )}
    </div>
  )
}

// ---- roster --------------------------------------------------------------
function Roster({ rows, onPick }: { rows: RosterRow[]; onPick: (uid: string) => void }) {
  if (!rows.length) return <p className="text-sm text-ink-faint py-10 text-center">No production logged by any worker in the last 90 days.</p>
  const delta = (d7: number | null, ref: number | null) => {
    if (d7 == null || ref == null) return <span className="text-ink-faint">—</span>
    const d = d7 - ref, cls = d > 2 ? 'text-good' : d < -2 ? 'text-bad' : 'text-ink-faint'
    return <span className={cls}>{d > 2 ? '▲' : d < -2 ? '▼' : '▬'} {d > 0 ? '+' : ''}{d}</span>
  }
  return (
    <div className="overflow-x-auto bg-surface rounded-xl border border-line">
      <table className="w-full text-sm">
        <thead>
          <tr className="text-left text-[11px] uppercase tracking-wide text-ink-soft border-b border-line-soft">
            <th className="px-3 py-2.5 font-medium">Worker</th>
            <th className="px-3 py-2.5 font-medium text-right">7-day index</th>
            <th className="px-3 py-2.5 font-medium text-right">vs 30d · 90d</th>
            <th className="px-3 py-2.5 font-medium">Last 90 days</th>
          </tr>
        </thead>
        <tbody>
          {rows.map(r => (
            <tr key={r.uid} onClick={() => onPick(r.uid)} className="border-b border-line-soft last:border-0 cursor-pointer hover:bg-accent-soft/40">
              <td className="px-3 py-3">
                <div className="font-semibold text-ink">
                  {r.displayName}
                  {r.flag === 'falling' && <span className="ml-2 text-[11px] font-bold px-1.5 py-0.5 rounded-full bg-bad-soft text-bad">falling</span>}
                  {r.flag === 'watch' && <span className="ml-2 text-[11px] font-bold px-1.5 py-0.5 rounded-full bg-warn-soft text-warn">watch</span>}
                  {r.status === 'building' && <span className="ml-2 text-[11px] px-1.5 py-0.5 rounded-full bg-surface-alt text-ink-soft">building</span>}
                </div>
                <div className="text-xs text-ink-faint">{r.roles.join(' · ') || '—'}</div>
              </td>
              <td className="px-3 py-3 text-right"><span className={`font-bold text-base tabular-nums ${idxClass(r.d7)}`}>{r.d7 == null ? '—' : `${r.d7}%`}</span></td>
              <td className="px-3 py-3 text-right tabular-nums text-[13px] whitespace-nowrap">{delta(r.d7, r.d30)} · {delta(r.d7, r.d90)}</td>
              <td className="px-3 py-3"><Sparkline series={r.series} /></td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

// ---- page ----------------------------------------------------------------
export default function ProductivityTrendPage() {
  const { user } = useAuth()
  const oversight = useMemo(() => (user?.roles ?? []).some(r => OVERSIGHT.includes(r)), [user])

  const [roster, setRoster] = useState<RosterRow[]>([])
  const [selected, setSelected] = useState<Trend | null>(null)   // drill-in or self
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  // Initial load: oversight → roster; everyone else → their own trend.
  useEffect(() => {
    if (!user) return
    setLoading(true); setError(null)
    const p = oversight
      ? apiGet<{ roster: RosterRow[] }>('/productivity-trend/roster').then(r => setRoster(r.roster))
      : apiGet<{ trend: Trend }>('/productivity-trend/me').then(r => setSelected(r.trend))
    p.catch(e => setError(String(e))).finally(() => setLoading(false))
  }, [user, oversight])

  const pick = (uid: string) => {
    setLoading(true); setError(null)
    apiGet<{ trend: Trend }>(`/productivity-trend/worker/${uid}`)
      .then(r => setSelected(r.trend)).catch(e => setError(String(e))).finally(() => setLoading(false))
  }
  const back = () => setSelected(null)

  return (
    <div className="min-h-screen bg-surface-alt p-4 max-w-5xl mx-auto space-y-4">
      <div className="flex items-center justify-between">
        <h1 className="text-lg font-semibold text-ink">Productivity Trend</h1>
        <a href="/tasks" className="text-sm text-accent">← Back</a>
      </div>
      <p className="text-xs text-ink-soft -mt-2">
        Output measured against each worker's own normal. 100% = their 90-day average for whatever they did.
      </p>

      {error && <p className="text-sm text-bad">{error}</p>}
      {loading ? (
        <p className="text-sm text-ink-faint py-10 text-center">Loading…</p>
      ) : oversight && !selected ? (
        <Roster rows={roster} onPick={pick} />
      ) : selected ? (
        <WorkerView trend={selected} onBack={oversight ? back : undefined} />
      ) : (
        <p className="text-sm text-ink-faint py-10 text-center">Nothing to show.</p>
      )}
    </div>
  )
}
