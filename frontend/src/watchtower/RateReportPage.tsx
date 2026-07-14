import { useCallback, useEffect, useRef, useState } from 'react'
import { fetchProductivity, type ProductivityReport, type StageProductivity, type ProdStage } from './api'

const STAGE_LABEL: Record<ProdStage, string> = {
  milled: 'Milled', sieved: 'Sieved', batch_coded: 'Batch-coded',
  labeled: 'Labeled', packed: 'Packed', dispatched: 'Dispatched',
}

const PRESETS: { key: string; label: string; hours: number }[] = [
  { key: '1h', label: '1 hour', hours: 1 },
  { key: '6h', label: '6 hours', hours: 6 },
  { key: '24h', label: '24 hours', hours: 24 },
  { key: '3d', label: '3 days', hours: 72 },
  { key: '7d', label: '7 days', hours: 168 },
]

function toLocalInput(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`
}
const fmtStamp = (d: Date) => d.toLocaleString('en-GB', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })
const num = (n: number) => n.toLocaleString()

function StageCard({ s }: { s: StageProductivity }) {
  const [open, setOpen] = useState(false)
  const hasWorkers = s.workers.length > 0
  return (
    <div className="border border-gray-200 rounded-lg p-4 bg-white">
      <div className="flex items-baseline justify-between">
        <span className="font-semibold text-gray-800">{STAGE_LABEL[s.stage]}</span>
        <span className="text-xs text-gray-400">{s.unit}</span>
      </div>
      <div className="mt-1 flex items-baseline gap-1">
        <span className="text-2xl font-bold text-gray-900">{num(s.perHour)}</span>
        <span className="text-sm text-gray-500">{s.unit}/hr</span>
      </div>
      <div className="text-xs text-gray-500 mt-0.5">{num(s.actual)} {s.unit} logged in window</div>
      {hasWorkers && (
        <button onClick={() => setOpen(o => !o)} className="text-xs text-blue-600 font-medium mt-2">
          {open ? '▲ hide workers' : `▼ ${s.workers.length} worker${s.workers.length > 1 ? 's' : ''}`}
        </button>
      )}
      {open && hasWorkers && (
        <div className="mt-2 divide-y divide-gray-100">
          {s.workers.map(w => (
            <div key={w.name} className="flex items-baseline justify-between py-1 text-sm">
              <span className={w.name === 'Unattributed' ? 'text-gray-400 italic' : 'text-gray-700'}>{w.name}</span>
              <span className="text-gray-800 tabular-nums"><b>{num(w.perHour)}</b> <span className="text-gray-400">{s.unit}/hr</span> · {num(w.actual)}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

export default function RateReportPage() {
  const [report, setReport] = useState<ProductivityReport | null>(null)
  const [rangeKey, setRangeKey] = useState('24h')
  const [rangeLabel, setRangeLabel] = useState('last 24 hours')
  const [err, setErr] = useState<string | null>(null)
  const [showCustom, setShowCustom] = useState(false)
  const [from, setFrom] = useState(() => toLocalInput(new Date(Date.now() - 24 * 3600_000)))
  const [to, setTo] = useState(() => toLocalInput(new Date()))
  // Active window rule: presets are rolling (re-anchored to now on each refresh); custom is fixed.
  const activeRef = useRef<{ mode: 'preset'; hours: number } | { mode: 'custom'; from: Date; to: Date }>({ mode: 'preset', hours: 24 })

  const load = useCallback(async () => {
    const a = activeRef.current
    const t = a.mode === 'preset' ? new Date() : a.to
    const f = a.mode === 'preset' ? new Date(t.getTime() - a.hours * 3600_000) : a.from
    try { setReport(await fetchProductivity(f, t)); setErr(null) }
    catch { setErr("Couldn't load productivity for this range.") }
  }, [])

  // Initial load + live refresh every 30s (real-time as entries are logged).
  useEffect(() => {
    let live = true
    const run = () => { if (live) load() }
    run()
    const id = setInterval(run, 30_000)
    return () => { live = false; clearInterval(id) }
  }, [load])

  const pickPreset = (p: typeof PRESETS[number]) => {
    activeRef.current = { mode: 'preset', hours: p.hours }
    setRangeKey(p.key); setRangeLabel(`last ${p.label}`); setShowCustom(false); load()
  }
  const applyCustom = () => {
    const f = new Date(from); const t = new Date(to)
    if (isNaN(f.getTime()) || isNaN(t.getTime()) || t <= f) { setErr('Pick a valid range — end after start.'); return }
    activeRef.current = { mode: 'custom', from: f, to: t }
    setRangeKey('custom'); setRangeLabel(`${fmtStamp(f)} → ${fmtStamp(t)}`); load()
  }

  return (
    <div className="p-4 md:p-6">
      <h1 className="text-xl font-semibold mb-1">Observed Productivity</h1>
      <p className="text-sm text-gray-500 mb-4">
        Actual output logged per hour, from live production events — never task targets, never waiting for a task
        to be marked done. Updates every 30s as workers log, exactly like stock.
      </p>

      <div className="flex flex-wrap gap-2 items-center mb-3">
        {PRESETS.map(p => (
          <button key={p.key} onClick={() => pickPreset(p)}
            className={`px-3 py-1 rounded-full text-sm border ${rangeKey === p.key && !showCustom ? 'bg-gray-900 text-white border-gray-900' : 'bg-white text-gray-700'}`}>
            {p.label}
          </button>
        ))}
        <button onClick={() => setShowCustom(s => !s)}
          className={`px-3 py-1 rounded-full text-sm border ${rangeKey === 'custom' || showCustom ? 'bg-gray-900 text-white border-gray-900' : 'bg-white text-gray-700'}`}>
          Custom…
        </button>
      </div>

      {showCustom && (
        <div className="flex flex-wrap gap-2 items-center mb-3 text-sm text-gray-600">
          <label>From <input type="datetime-local" value={from} max={to} onChange={e => setFrom(e.target.value)} className="border rounded px-2 py-1" /></label>
          <label>To <input type="datetime-local" value={to} onChange={e => setTo(e.target.value)} className="border rounded px-2 py-1" /></label>
          <button onClick={applyCustom} className="px-3 py-1 rounded-full text-sm border bg-white">Apply</button>
        </div>
      )}

      <div className="text-xs text-gray-500 mb-4">
        Showing <b>{rangeLabel}</b>{report ? ` · ${report.hours} h window` : ''} · live
      </div>
      {err && <p className="text-sm text-red-600 mb-3">{err}</p>}

      {!report ? (
        <p className="text-sm text-gray-400">Loading…</p>
      ) : (
        <div className="grid gap-3" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 200px), 1fr))', maxWidth: '900px' }}>
          {report.stages.map(s => <StageCard key={s.stage} s={s} />)}
        </div>
      )}
    </div>
  )
}
