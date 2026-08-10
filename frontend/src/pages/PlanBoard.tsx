import { useEffect, useMemo, useState } from 'react'
import { apiGet, apiPut, apiErrorMessage } from '../api/client'

// Milling Planner — demand-driven live board. Per-variety campaigns (flour to mill inside the
// horizon, netted against stock) ranked by urgency; the manager reviews the proposed target, edits
// it (with guardrail + drift flags), and commits. Committed targets drive the floor's Milling
// Production picker and the burn-down. Table on desktop, cards on mobile (what gets screenshotted to
// the miller). Data comes from GET /plan/demand; commits go to PUT /plan.

type Urgency = 'slipping' | 'run_now' | 'on_track' | 'queue'
interface Driver { poNumber: string; clientName: string; clientSku: string; dueDate: string; flourKg: number; fromBlend: boolean }
interface Campaign {
  variety: string
  demandKg: number; poolKg: number; proposedKg: number; producedKg: number
  committedKg: number | null
  lastMillableDay: string; urgency: Urgency; floorKg: number; norm7Kg: number
  drivers: Driver[]
}
interface AtRisk { poNumber: string; clientName: string; variety: string; flourKg: number; dueDate: string; lastMillableDay: string }
interface DemandResponse {
  day: string; horizonDays: number
  campaigns: Campaign[]; atRisk: AtRisk[]
  trend: { todayKg: number; yesterdayKg: number; avg7Kg: number }
}

const fmt = (n: number) => Math.round(n).toLocaleString('en-IN')
const nowHM = () => new Date().toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' })

const URGENCY: Record<Urgency, { label: string; chip: string; stripe: string }> = {
  slipping: { label: 'Slipping', chip: 'bg-red-50 text-red-700 ring-red-200', stripe: 'bg-red-500' },
  run_now:  { label: 'Run now',  chip: 'bg-amber-50 text-amber-700 ring-amber-200', stripe: 'bg-amber-500' },
  on_track: { label: 'On track', chip: 'bg-emerald-50 text-emerald-700 ring-emerald-200', stripe: 'bg-emerald-500' },
  queue:    { label: 'Queue',    chip: 'bg-gray-100 text-gray-600 ring-gray-200', stripe: 'bg-gray-400' },
}

interface Warn { level: 'warn' | 'crit'; msg: string }
function evalWarn(c: Campaign, target: number, horizonDays: number): Warn | null {
  if (!(target >= 0)) return null
  if (c.norm7Kg > 0 && target >= c.norm7Kg * 4 && target >= 1000)
    return { level: 'crit', msg: `That's ${(target / c.norm7Kg).toFixed(1)}× ${c.variety}'s recent daily average (${fmt(c.norm7Kg)} kg). Did you mean ${fmt(target / 10)} kg?` }
  if (target < c.floorKg)
    return { level: 'crit', msg: `Below the must-mill floor of ${fmt(c.floorKg)} kg — an order due today would miss its dispatch.` }
  if (target > c.proposedKg * 1.5 && target - c.proposedKg >= 150)
    return { level: 'warn', msg: `Above what the ${horizonDays}-day window needs (${fmt(c.proposedKg)} kg). ~${fmt(target - c.proposedKg)} kg would sit unsold and start aging.` }
  return null
}

// Drift: the committed target and the live proposal have diverged (a new order landed, one cancelled).
function driftFor(c: Campaign): { dir: 'up' | 'down'; to: number } | null {
  if (c.committedKg == null) return null
  const gap = c.proposedKg - c.committedKg
  if (Math.abs(gap) < 50 || Math.abs(gap) < c.committedKg * 0.1) return null
  return { dir: gap > 0 ? 'up' : 'down', to: c.proposedKg }
}

const lastMillableLabel = (iso: string, today: string) => {
  const diff = Math.round((Date.parse(`${iso}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / 86_400_000)
  if (diff < 0) return 'last-millable passed'
  if (diff === 0) return 'last-millable today'
  if (diff === 1) return 'last-millable tomorrow'
  return `last-millable in ${diff} days`
}

export default function PlanBoard() {
  const [data, setData] = useState<DemandResponse | null>(null)
  const [targets, setTargets] = useState<Record<string, number>>({})
  const [dismissedDrift, setDismissedDrift] = useState<Record<string, boolean>>({})
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [asOf, setAsOf] = useState(nowHM)
  const [horizon, setHorizon] = useState<number | null>(null)
  const [showShare, setShowShare] = useState(false)
  const [copied, setCopied] = useState(false)

  const load = async (h?: number) => {
    setError(null)
    try {
      const res = await apiGet<DemandResponse>(`/plan/demand${h != null ? `?horizon=${h}` : ''}`)
      setData(res)
      // seed the editable targets from committed (manager's prior intent) else the proposal
      setTargets(Object.fromEntries(res.campaigns.map(c => [c.variety, c.committedKg ?? Math.round(c.proposedKg)])))
      setDismissedDrift({})
      setHorizon(res.horizonDays) // reflect the server-clamped value in the stepper
      setAsOf(nowHM())
    } catch (e) {
      setError(apiErrorMessage(e))
    } finally {
      setLoading(false)
    }
  }
  useEffect(() => { load() }, [])

  const changeHorizon = (delta: number) => {
    const next = Math.max(1, Math.min(60, (horizon ?? data?.horizonDays ?? 5) + delta))
    setHorizon(next)
    load(next)
  }

  const setTarget = (variety: string, kg: number) => setTargets(prev => ({ ...prev, [variety]: kg }))

  const save = async () => {
    if (!data) return
    setSaving(true); setError(null)
    try {
      // Only persist meaningful targets — a 0-kg (or trivial) line just clutters the plan and the
      // floor's variety picker. Skipping a variety = its absence from the plan.
      const lines = data.campaigns
        .map(c => ({ variety: c.variety, targetKg: targets[c.variety] ?? 0 }))
        .filter(l => l.targetKg >= 1)
      await apiPut('/plan', { day: data.day, lines })
      await load()
    } catch (e) {
      setError(apiErrorMessage(e))
    } finally {
      setSaving(false)
    }
  }

  // Bucketing. Active = there's actually flour to mill (>=1 kg). Done = milled today, nothing left.
  // Everything else (nothing to mill AND nothing milled today — stock covers the orders) is just
  // "covered": never an active card (a 0-kg card is pure noise, even if a stale committed target
  // exists for it) and never "done".
  const { active, done, coveredCount } = useMemo(() => {
    const a: Campaign[] = [], d: Campaign[] = []
    let covered = 0
    for (const c of data?.campaigns ?? []) {
      if (c.proposedKg >= 1) a.push(c)
      else if (c.producedKg > 0) d.push(c)
      else covered++
    }
    return { active: a, done: d, coveredCount: covered }
  }, [data])

  const shareText = useMemo(() => {
    if (!data) return ''
    const lines = active.map((c, i) => {
      const tag = c.urgency === 'slipping' || c.urgency === 'run_now' ? '  (urgent)' : c.urgency === 'queue' ? '  (later)' : ''
      return `${i + 1}. ${c.variety} — ${fmt(targets[c.variety] ?? c.proposedKg)} kg${tag}`
    })
    return `🌾 Milling — ${data.day}\n${lines.join('\n')}`
  }, [data, active, targets])

  const copyShare = async () => {
    try { await navigator.clipboard.writeText(shareText); setCopied(true); setTimeout(() => setCopied(false), 1800) } catch { /* clipboard blocked; textarea is selectable */ }
  }

  if (loading) return <div className="p-6 text-gray-500">Loading…</div>

  const doneKg = done.reduce((s, c) => s + c.producedKg, 0)

  return (
    <div className="min-h-screen bg-gray-50 p-4 space-y-4 max-w-4xl mx-auto pb-24">
      <div className="flex items-start justify-between gap-3 flex-wrap">
        <div>
          <h1 className="font-semibold text-gray-900 text-lg">Milling Planner</h1>
          <p className="text-xs text-gray-400 mt-0.5">{data?.day} · proposals from open orders, netted against stock</p>
        </div>
        <div className="flex items-center gap-3">
          <button onClick={() => load(horizon ?? undefined)} className="text-xs text-gray-500 inline-flex items-center gap-1.5 hover:text-gray-700">
            <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 inline-block" /> as of {asOf} · refresh
          </button>
          <div className="inline-flex items-center gap-1.5 text-xs text-gray-500 border border-gray-200 rounded-full pl-3 pr-1.5 py-1">
            Horizon
            <button onClick={() => changeHorizon(-1)} aria-label="shorter horizon" className="w-5 h-5 rounded bg-gray-100 hover:bg-gray-200 text-gray-600 leading-none">−</button>
            <span className="font-semibold text-gray-800 tabular-nums">{data?.horizonDays ?? 5}d</span>
            <button onClick={() => changeHorizon(1)} aria-label="longer horizon" className="w-5 h-5 rounded bg-gray-100 hover:bg-gray-200 text-gray-600 leading-none">+</button>
          </div>
        </div>
      </div>

      {error && <div className="bg-red-50 text-red-700 text-sm rounded-lg px-3 py-2">{error}</div>}

      {/* workload trend */}
      {data && (
        <div className="grid grid-cols-3 gap-px bg-gray-200 rounded-lg overflow-hidden text-center">
          <Trend k="Milled today" v={`${fmt(data.trend.todayKg)} kg`} />
          <Trend k="vs yesterday" v={deltaLabel(data.trend.todayKg, data.trend.yesterdayKg)} sub={`${fmt(data.trend.yesterdayKg)} kg`} />
          <Trend k="vs 7-day avg" v={deltaLabel(data.trend.todayKg, data.trend.avg7Kg)} sub={`${fmt(data.trend.avg7Kg)} kg`} />
        </div>
      )}

      {/* at-risk banner */}
      {data && data.atRisk.length > 0 && (
        <div className="bg-red-50 ring-1 ring-red-200 rounded-lg px-4 py-3 text-sm text-gray-800">
          <span className="font-semibold text-red-700">{data.atRisk.length} order{data.atRisk.length > 1 ? 's' : ''} at risk.</span>{' '}
          {data.atRisk.slice(0, 3).map(o => `${o.clientName || o.poNumber} (${o.variety}, ${fmt(o.flourKg)} kg, due ${o.dueDate})`).join('; ')}
          {' '}— past the last-millable day; short-close, expedite, or call the client.
        </div>
      )}

      {active.length === 0 && <div className="bg-white rounded-lg p-6 text-sm text-gray-400 text-center shadow-sm">Nothing to mill in the next {data?.horizonDays} days.</div>}

      {/* cards (mobile) */}
      <div className="md:hidden space-y-3">
        {active.map(c => (
          <CampaignCard key={c.variety} c={c} today={data!.day} horizon={data!.horizonDays}
            target={targets[c.variety] ?? 0} setTarget={kg => setTarget(c.variety, kg)}
            drift={dismissedDrift[c.variety] ? null : driftFor(c)} onUpdateDrift={to => { setTarget(c.variety, to); setDismissedDrift(p => ({ ...p, [c.variety]: true })) }} />
        ))}
      </div>

      {/* table (desktop) */}
      {active.length > 0 && (
        <div className="hidden md:block bg-white rounded-lg shadow-sm overflow-hidden">
          <table className="w-full text-sm">
            <thead>
              <tr className="bg-gray-50 text-[11px] uppercase tracking-wide text-gray-400">
                <th className="text-left font-semibold px-4 py-3">Variety</th>
                <th className="text-left font-semibold px-4 py-3">Status</th>
                <th className="text-left font-semibold px-4 py-3">Timing</th>
                <th className="text-right font-semibold px-4 py-3">To mill</th>
                <th className="text-right font-semibold px-4 py-3">Milled</th>
                <th className="text-right font-semibold px-4 py-3">Stock</th>
                <th className="text-right font-semibold px-4 py-3">Today's target</th>
              </tr>
            </thead>
            <tbody>
              {active.map(c => (
                <PlanRow key={c.variety} c={c} today={data!.day} horizon={data!.horizonDays}
                  target={targets[c.variety] ?? 0} setTarget={kg => setTarget(c.variety, kg)}
                  drift={dismissedDrift[c.variety] ? null : driftFor(c)} onUpdateDrift={to => { setTarget(c.variety, to); setDismissedDrift(p => ({ ...p, [c.variety]: true })) }} />
              ))}
            </tbody>
          </table>
        </div>
      )}

      {/* done today */}
      {done.length > 0 && (
        <details className="bg-white rounded-lg shadow-sm">
          <summary className="px-4 py-3 text-sm text-gray-600 cursor-pointer flex items-center gap-2 list-none">
            <span className="w-5 h-5 rounded-full bg-emerald-50 text-emerald-600 ring-1 ring-emerald-200 inline-flex items-center justify-center text-xs">✓</span>
            <span className="text-gray-800">Done today — <b>{done.length} varieties</b> · <b>{fmt(doneKg)} kg</b> milled</span>
            <span className="text-gray-400 text-xs">nothing left in the window · reappears if demand rises</span>
          </summary>
          <div className="px-4 pb-3">
            {done.map(c => (
              <div key={c.variety} className="flex items-center gap-2 py-2 border-t border-gray-100 text-sm">
                <span className="font-medium text-gray-800">{c.variety}</span>
                <span className="text-gray-400 text-xs">demand {fmt(c.demandKg)} kg covered by stock + production</span>
                <span className="ml-auto text-gray-500 tabular-nums">{fmt(c.producedKg)} kg today</span>
              </div>
            ))}
          </div>
        </details>
      )}

      {coveredCount > 0 && (
        <p className="text-xs text-gray-400 text-center">{coveredCount} {coveredCount === 1 ? 'variety' : 'varieties'} with orders fully covered by stock — nothing to mill.</p>
      )}

      {/* share to miller */}
      {showShare && (
        <div className="bg-white rounded-lg shadow-sm p-4 space-y-2">
          <div className="flex items-center justify-between">
            <span className="text-sm font-semibold text-gray-800">Share to miller</span>
            <button onClick={() => setShowShare(false)} className="text-gray-400 hover:text-gray-600 text-lg leading-none">×</button>
          </div>
          <textarea readOnly value={shareText} rows={Math.min(10, active.length + 1)}
            className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm font-mono text-gray-800 bg-gray-50" onFocus={e => e.currentTarget.select()} />
          <button onClick={copyShare} className="bg-gray-900 text-white rounded px-3 py-1.5 text-xs font-semibold">
            {copied ? 'Copied ✓' : 'Copy for WhatsApp'}
          </button>
        </div>
      )}

      {/* action bar */}
      <div className="fixed bottom-0 inset-x-0 bg-white border-t border-gray-200 p-3">
        <div className="max-w-4xl mx-auto flex items-center gap-3">
          <button onClick={() => setShowShare(s => !s)} className="border border-gray-300 text-gray-700 rounded px-3 py-2 text-sm font-semibold">Share to miller</button>
          <div className="flex-1" />
          <button onClick={save} disabled={saving} className="bg-gray-900 text-white rounded px-4 py-2 text-sm font-semibold disabled:opacity-40">
            {saving ? 'Saving…' : 'Commit targets'}
          </button>
        </div>
      </div>
    </div>
  )
}

function deltaLabel(today: number, base: number): string {
  if (base <= 0) return '—'
  const pct = Math.round((today - base) / base * 100)
  return `${pct >= 0 ? '▲' : '▼'} ${Math.abs(pct)}%`
}

function Trend({ k, v, sub }: { k: string; v: string; sub?: string }) {
  return (
    <div className="bg-white px-3 py-3">
      <div className="text-[10px] uppercase tracking-wide text-gray-400">{k}</div>
      <div className="text-lg font-semibold text-gray-900 tabular-nums">{v}</div>
      {sub && <div className="text-[11px] text-gray-400 tabular-nums">{sub}</div>}
    </div>
  )
}

interface RowProps {
  c: Campaign; today: string; horizon: number
  target: number; setTarget: (kg: number) => void
  drift: { dir: 'up' | 'down'; to: number } | null; onUpdateDrift: (to: number) => void
}

function CampaignCard({ c, today, horizon, target, setTarget, drift, onUpdateDrift }: RowProps) {
  const [open, setOpen] = useState(false)
  const u = URGENCY[c.urgency]
  const warn = evalWarn(c, target, horizon)
  const pct = c.demandKg > 0 ? Math.min(100, Math.round(c.producedKg / c.demandKg * 100)) : 0
  return (
    <div className="bg-white rounded-lg shadow-sm overflow-hidden flex">
      <div className={`w-1.5 ${u.stripe}`} />
      <div className="p-4 flex-1">
        <div className="flex items-start justify-between gap-3">
          <div>
            <div className="font-semibold text-gray-900">{c.variety}</div>
            <div className="text-xs text-gray-500 mt-0.5">{lastMillableLabel(c.lastMillableDay, today)}</div>
          </div>
          <span className={`text-[11px] font-semibold px-2.5 py-1 rounded-full ring-1 ${u.chip}`}>{u.label}</span>
        </div>
        <div className="flex gap-5 flex-wrap mt-3">
          <Metric k="To mill" v={`${fmt(c.proposedKg)} kg`} big />
          <Metric k="Milled today" v={`${fmt(c.producedKg)} kg`} />
          <Metric k="In stock" v={`${fmt(c.poolKg)} kg`} />
        </div>
        <div className="h-1.5 bg-gray-100 rounded mt-3 overflow-hidden"><div className="h-full bg-gray-800" style={{ width: `${pct}%` }} /></div>

        <div className="flex items-center gap-2 flex-wrap mt-3 pt-3 border-t border-dashed border-gray-200">
          <span className="text-[11px] uppercase tracking-wide text-gray-400">Target</span>
          <input type="number" min={0} step={50} value={target} onChange={e => setTarget(Number(e.target.value))}
            className={`w-24 border rounded-lg px-2 py-1.5 text-sm text-right font-semibold tabular-nums ${warn ? (warn.level === 'crit' ? 'border-red-400' : 'border-amber-400') : 'border-gray-200'}`} /> <span className="text-xs text-gray-400">kg</span>
          <span className="text-xs text-gray-400">proposed {fmt(c.proposedKg)}</span>
          <div className="flex-1" />
          <button onClick={() => setTarget(0)} className="text-xs text-gray-500 border border-gray-200 rounded px-2 py-1 hover:text-gray-800">Not milling today → 0</button>
        </div>

        {warn && (
          <div className={`mt-2 text-xs rounded-lg px-3 py-2 flex gap-2 ${warn.level === 'crit' ? 'bg-red-50 text-gray-800 ring-1 ring-red-200' : 'bg-amber-50 text-gray-800 ring-1 ring-amber-200'}`}>
            <span className={warn.level === 'crit' ? 'text-red-600 font-bold' : 'text-amber-600 font-bold'}>!</span>{warn.msg}
          </div>
        )}
        {drift && (
          <div className="mt-2 text-xs rounded-lg px-3 py-2 flex items-center gap-2 bg-indigo-50 text-gray-800 ring-1 ring-indigo-200">
            <span className="text-indigo-600 font-bold">⟲</span>
            Demand {drift.dir === 'up' ? 'rose' : 'fell'} to <b>{fmt(drift.to)} kg</b> since you set {fmt(c.committedKg ?? 0)}.
            <button onClick={() => onUpdateDrift(drift.to)} className="ml-auto text-indigo-700 font-semibold border border-indigo-200 rounded px-2 py-0.5">Update → {fmt(drift.to)}</button>
          </div>
        )}

        {c.drivers.length > 0 && (
          <button onClick={() => setOpen(o => !o)} className="mt-3 text-xs text-indigo-600 font-medium">{open ? '▾' : '▸'} Orders driving this ({c.drivers.length})</button>
        )}
        {open && (
          <div className="mt-2 text-xs text-gray-600 space-y-1">
            {c.drivers.map((d, i) => (
              <div key={i} className="flex justify-between gap-3">
                <span>{d.clientName || d.poNumber}{d.fromBlend && <span className="ml-1 text-indigo-500">(blend)</span>} · due {d.dueDate}</span>
                <span className="tabular-nums">{fmt(d.flourKg)} kg</span>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  )
}

function PlanRow({ c, today, horizon, target, setTarget, drift, onUpdateDrift }: RowProps) {
  const [open, setOpen] = useState(false)
  const u = URGENCY[c.urgency]
  const warn = evalWarn(c, target, horizon)
  return (
    <>
      <tr className={`border-t border-gray-100 ${warn?.level === 'crit' ? 'bg-red-50' : warn?.level === 'warn' ? 'bg-amber-50' : ''}`}>
        <td className="px-4 py-3">
          <div className="flex items-center gap-2">
            <span className={`w-1 h-6 rounded ${u.stripe}`} />
            <span className="font-medium text-gray-800">{c.variety}</span>
          </div>
        </td>
        <td className="px-4 py-3"><span className={`text-[11px] font-semibold px-2 py-0.5 rounded-full ring-1 ${u.chip}`}>{u.label}</span></td>
        <td className="px-4 py-3 text-gray-600">{lastMillableLabel(c.lastMillableDay, today)}</td>
        <td className="px-4 py-3 text-right font-semibold tabular-nums">{fmt(c.proposedKg)}</td>
        <td className="px-4 py-3 text-right tabular-nums text-gray-600">{fmt(c.producedKg)}</td>
        <td className="px-4 py-3 text-right tabular-nums text-gray-600">{fmt(c.poolKg)}</td>
        <td className="px-4 py-3 text-right">
          <div className="inline-flex items-center gap-1">
            <input type="number" min={0} step={50} value={target} onChange={e => setTarget(Number(e.target.value))}
              className={`w-20 border rounded-lg px-2 py-1 text-sm text-right font-semibold tabular-nums ${warn ? (warn.level === 'crit' ? 'border-red-400' : 'border-amber-400') : 'border-gray-200'}`} />
            <span className="text-[11px] text-gray-400">kg</span>
          </div>
          <div className="text-[11px] text-gray-400 mt-1">
            proposed {fmt(c.proposedKg)} · <button onClick={() => setTarget(0)} className="text-indigo-600">skip →0</button>
            {c.drivers.length > 0 && <> · <button onClick={() => setOpen(o => !o)} className="text-indigo-600">{open ? 'hide' : 'orders'}</button></>}
          </div>
        </td>
      </tr>
      {(warn || drift || open) && (
        <tr className={warn?.level === 'crit' ? 'bg-red-50' : warn?.level === 'warn' ? 'bg-amber-50' : 'bg-gray-50'}>
          <td colSpan={7} className="px-4 pb-3 pt-0">
            {warn && <div className="text-xs text-gray-800 mb-1"><span className={warn.level === 'crit' ? 'text-red-600 font-bold' : 'text-amber-600 font-bold'}>! </span>{warn.msg}</div>}
            {drift && (
              <div className="text-xs text-gray-800 mb-1 flex items-center gap-2">
                <span className="text-indigo-600 font-bold">⟲</span>
                Demand {drift.dir === 'up' ? 'rose' : 'fell'} to {fmt(drift.to)} kg since you set {fmt(c.committedKg ?? 0)}.
                <button onClick={() => onUpdateDrift(drift.to)} className="text-indigo-700 font-semibold underline">Update → {fmt(drift.to)}</button>
              </div>
            )}
            {open && (
              <div className="text-xs text-gray-600 space-y-1 mt-1">
                {c.drivers.map((d, i) => (
                  <div key={i} className="flex gap-3"><span className="flex-1">{d.clientName || d.poNumber}{d.fromBlend && <span className="ml-1 text-indigo-500">(blend)</span>} · due {d.dueDate}</span><span className="tabular-nums">{fmt(d.flourKg)} kg</span></div>
                ))}
              </div>
            )}
          </td>
        </tr>
      )}
    </>
  )
}

function Metric({ k, v, big }: { k: string; v: string; big?: boolean }) {
  return (
    <div>
      <div className="text-[10px] uppercase tracking-wide text-gray-400">{k}</div>
      <div className={`${big ? 'text-xl' : 'text-sm'} font-semibold text-gray-900 tabular-nums`}>{v}</div>
    </div>
  )
}
