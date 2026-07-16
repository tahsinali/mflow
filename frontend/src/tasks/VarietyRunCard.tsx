import { useEffect, useState } from 'react'
import TaskCard from './TaskCard'
import { apiGet } from '../api/client'
import { daysFromToday, type VarietyRun } from './consolidation'
import { varietyStyle } from './varietyStyle'

// Title-case a variety string ("sharbati atta" → "Sharbati Atta").
function titleCase(s: string): string {
  return s.replace(/\b\w/g, (c) => c.toUpperCase())
}

// Round a kg sum to 1 decimal for display — summing many job quantities accrues float noise
// (e.g. 12034.800000000001), which shouldn't reach the floor.
const kg1 = (n: number): number => Math.round(n * 10) / 10

// Per-order / per-run ship label derived from days-from-today.
function dayLabel(days: number): string {
  if (days <= 0) return 'today'
  if (days === 1) return 'tomorrow'
  return `+${days} days`
}

interface ShipBadge {
  text: string
  badge: string // pill classes
  border: string // card left-border tint
}

// Ship-timing badge + matching left-border tint from days-from-today.
function shipBadge(days: number): ShipBadge {
  if (days <= 0) {
    return { text: 'Ships today', badge: 'bg-red-100 text-red-700', border: 'border-l-red-500' }
  }
  if (days === 1) {
    return { text: 'Ships tomorrow', badge: 'bg-amber-100 text-amber-700', border: 'border-l-amber-500' }
  }
  return { text: `In ${days} days`, badge: 'bg-gray-100 text-gray-600', border: 'border-l-gray-300' }
}

export default function VarietyRunCard({ run, role, onComplete, onRelease }: { run: VarietyRun; role: string; onComplete: () => void; onRelease?: () => void }) {
  const isSiever = role === 'siever'
  const runLabel = isSiever ? 'sieve run' : 'mill run'
  const nowVerb = isSiever ? 'to sieve now' : 'to mill now'

  const days = run.soonestDeadline === Infinity ? Infinity : daysFromToday(run.soonestDeadline, Date.now())
  const ship = shipBadge(days === Infinity ? 99 : days)

  // Siever supply gate: FLOUR milled so far for this variety vs. the near-horizon flour target. Pulls
  // the LIVE pooled figure (not the lead job's stale, apportioned milledTotalKg) so it rises in real
  // time as the miller loads — same source the Sieve Run card caps against. Uses `flourMilledKg` (grain
  // × yield), NOT raw grain, so it's the same unit as the target. Polled every 15s while a siever run.
  const [milledReady, setMilledReady] = useState(0)
  useEffect(() => {
    if (!isSiever || !run.variety) return
    let on = true
    const fetch = () => apiGet<{ flourMilledKg: number }>(`/mill-runs/pool?variety=${encodeURIComponent(run.variety)}`)
      .then(p => { if (on) setMilledReady(Number(p.flourMilledKg) || 0) }).catch(() => {})
    fetch()
    const id = setInterval(fetch, 15000)
    return () => { on = false; clearInterval(id) }
  }, [isSiever, run.variety])
  const ready = milledReady
  const target = run.toNowKg
  const supplyPct = target > 0 ? Math.min(100, (ready / target) * 100) : 0

  // Rush if any contributing job had its stage due date clamped to today.
  const isRush = run.tasks.some((t) => t.jobId?.rushClamped)

  const vs = varietyStyle(run.variety)
  // Variety code from a member job's shortId ("SH-7" -> "SH"); fallback to first 2 letters.
  const code = run.leadTask.jobId?.shortId?.split('-')[0] ?? run.variety.replace(/[^a-zA-Z0-9]/g, '').slice(0, 2).toUpperCase()

  const [phase, setPhase] = useState<'idle' | 'done' | 'removing'>('idle')
  const handleRunComplete = () => {
    setPhase('done')
    setTimeout(() => setPhase('removing'), 900)
    setTimeout(() => onComplete(), 1380)
  }

  return (
    <div className="border-l-4 rounded-lg p-4 shadow-sm" style={{
      borderLeftColor: vs.bar,
      overflow: 'hidden',
      transition: 'max-height .45s ease, opacity .35s ease, margin .45s ease, padding .45s ease, background-color .3s ease',
      maxHeight: phase === 'removing' ? 0 : 2000,
      opacity: phase === 'removing' ? 0 : 1,
      backgroundColor: phase === 'idle' ? '#fff' : '#ecfdf5',
    }}>
      {phase !== 'idle' && <p className="text-sm font-extrabold text-emerald-700 mb-1">Done ✓</p>}
      {/* Header */}
      <div className="flex items-start justify-between">
        <p className="font-semibold text-gray-900 flex items-center gap-2">
          <span className="font-mono text-sm font-extrabold px-2 py-0.5 rounded-md" style={{ background: vs.idBg, color: vs.idText }}>{code}</span>
          {titleCase(run.variety)}
          <span className="text-xs font-normal text-gray-400">· {runLabel}</span>
        </p>
        <div className="flex items-center gap-1.5">
          {isRush && (
            <span className="text-[10px] font-bold tracking-wide px-2 py-0.5 rounded-full bg-red-600 text-white">RUSH</span>
          )}
          <span className={`text-xs font-semibold px-2 py-0.5 rounded-full ${ship.badge}`}>{ship.text}</span>
        </div>
      </div>

      {/* Headline quantity */}
      <div className="mt-2 flex items-baseline gap-2">
        <span className="text-3xl font-bold text-gray-900">{kg1(run.toNowKg)}</span>
        <span className="text-xs text-gray-400">kg {nowVerb}</span>
      </div>

      {/* Day-split chips */}
      {run.daySplit.length > 0 && (
        <div className="mt-2 flex flex-wrap gap-1.5">
          {run.daySplit.map((d) => (
            <span key={d.label} className="text-xs bg-gray-50 border border-gray-200 rounded-md px-2 py-0.5 text-gray-700">
              {d.label} · {kg1(d.kg)}
            </span>
          ))}
        </div>
      )}

      {/* Siever supply gate */}
      {isSiever && (
        <div className="mt-3 bg-blue-50 border border-blue-100 rounded-lg px-3 py-2">
          <div className="flex justify-between text-xs text-blue-900">
            <span>Milled &amp; ready to sieve</span>
            <span><b>{kg1(ready)}</b> / {kg1(target)} kg</span>
          </div>
          <div className="mt-1.5 h-1.5 bg-blue-100 rounded-full overflow-hidden">
            <div className="h-full bg-blue-500" style={{ width: `${supplyPct}%` }} />
          </div>
        </div>
      )}

      {/* Expandable orders */}
      <details className="mt-3">
        <summary className="text-xs text-blue-600 cursor-pointer list-none">
          {run.orders.length} {run.orders.length === 1 ? 'order' : 'orders'} ▾
        </summary>
        <div className="mt-2 text-xs">
          {run.orders.map((o, i) => {
            const od = o.deadline === Infinity ? 'later' : dayLabel(daysFromToday(o.deadline, Date.now()))
            return (
              <div key={i} className="flex justify-between py-1 border-b border-gray-100 last:border-0">
                <span className="text-gray-700">
                  {o.shortId && <span className="font-mono font-bold mr-1" style={{ color: vs.idText }}>{o.shortId}</span>}
                  {o.skuShortLabel || o.product}{o.clientName ? ` ${o.clientName}` : ''}
                </span>
                <span className="text-gray-400">{kg1(o.qty)} kg · {od}</span>
              </div>
            )
          })}
        </div>
      </details>

      {/* Coming up (muted) */}
      {run.laterKg > 0 && (
        <div className="mt-2 pt-2 border-t border-dashed border-gray-200 text-xs text-gray-400 flex justify-between">
          <span>Coming up</span>
          <span>{kg1(run.laterKg)} kg</span>
        </div>
      )}

      {/* The actual work — current lead step, completing via merged-complete. The snapshot of
          contributing jobs scopes the backend fan-out to exactly what's shown here, so a
          same-variety PO landing after this render isn't silently swept into the completion. */}
      {/* One-tap release for a claimed run — hands the whole run back to the pool for peers. */}
      {run.leadTask.status === 'in_progress' && onRelease && (
        <div className="mt-2 text-right">
          <button onClick={onRelease} className="text-xs font-medium text-gray-500 hover:text-red-600 underline decoration-dotted">
            Release run
          </button>
        </div>
      )}

      <div className="mt-3">
        <TaskCard
          task={run.leadTask}
          merged
          mergedJobIds={run.nearJobIds}
          targetOverride={run.toNowKg}
          onStart={onComplete}
          onComplete={handleRunComplete}
        />
      </div>
    </div>
  )
}
