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
// Every millable variety, for milling to stock beyond current orders (covered varieties + no-order ones).
interface Millable { variety: string; poolKg: number; producedKg: number; committedKg: number | null; norm7Kg: number; hasDemand: boolean }
interface DemandResponse {
  day: string; horizonDays: number
  campaigns: Campaign[]; atRisk: AtRisk[]; millable: Millable[]
  trend: { todayKg: number; yesterdayKg: number; avg7Kg: number }
}
// A row in the "Mill to stock" section: a millable variety not in an active campaign, enriched with
// its campaign's order context (demand + drivers) when it has one.
interface StockRow { variety: string; poolKg: number; producedKg: number; committedKg: number | null; demandKg: number; norm7Kg: number; drivers: Driver[]; hasDemand: boolean }

const fmt = (n: number) => Math.round(n).toLocaleString('en-IN')
const nowHM = () => new Date().toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' })

const URGENCY: Record<Urgency, { label: string; chip: string; stripe: string }> = {
  slipping: { label: 'Slipping', chip: 'bg-bad-soft text-bad ring-bad', stripe: 'bg-bad' },
  run_now:  { label: 'Run now',  chip: 'bg-warn-soft text-warn ring-warn', stripe: 'bg-warn' },
  on_track: { label: 'On track', chip: 'bg-good-soft text-good ring-good', stripe: 'bg-good' },
  queue:    { label: 'Queue',    chip: 'bg-surface-alt text-ink-soft ring-line', stripe: 'bg-ink-faint' },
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

// Mill-to-stock guardrail: no demand floor to enforce (this is discretionary), just the fat-finger
// catch — a target that's a large multiple of the variety's recent daily average.
function evalStockWarn(row: StockRow, target: number): Warn | null {
  if (!(target > 0)) return null
  if (row.norm7Kg > 0 && target >= row.norm7Kg * 4 && target >= 1000)
    return { level: 'warn', msg: `That's ${(target / row.norm7Kg).toFixed(1)}× ${row.variety}'s recent daily average (${fmt(row.norm7Kg)} kg). Did you mean ${fmt(target / 10)} kg?` }
  return null
}

// Drift: the committed target and the live proposal have diverged (a new order landed, one cancelled).
function driftFor(c: Campaign): { dir: 'up' | 'down'; to: number } | null {
  if (c.committedKg == null) return null
  const gap = c.proposedKg - c.committedKg
  if (Math.abs(gap) < 50 || Math.abs(gap) < c.committedKg * 0.1) return null
  return { dir: gap > 0 ? 'up' : 'down', to: c.proposedKg }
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
  const [extraAdded, setExtraAdded] = useState<string[]>([]) // no-order varieties picked for make-to-stock
  const [picker, setPicker] = useState('')
  // Varieties the user has explicitly edited THIS session (via setTarget) — distinct from `targets`,
  // which is pre-seeded for every campaign/millable variety on load. Without this, save() can't tell
  // "user explicitly set 0" apart from "never touched, still following the live system proposal" — both
  // look identical in `targets` (a 0). See save() below.
  const [touched, setTouched] = useState<Set<string>>(new Set())

  const load = async (h?: number) => {
    setError(null)
    try {
      const res = await apiGet<DemandResponse>(`/plan/demand${h != null ? `?horizon=${h}` : ''}`)
      setData(res)
      // seed the editable targets from committed (manager's prior intent) else the proposal. Include
      // every millable variety so a committed make-to-stock target survives a reload (those varieties
      // may carry no campaign at all).
      const seed: Record<string, number> = {}
      for (const c of res.campaigns) seed[c.variety] = c.committedKg ?? Math.round(c.proposedKg)
      for (const m of res.millable) if (seed[m.variety] === undefined) seed[m.variety] = m.committedKg ?? 0
      setTargets(seed)
      setTouched(new Set())
      setDismissedDrift({})
      setExtraAdded([])
      setPicker('')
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

  const setTarget = (variety: string, kg: number) => {
    setTargets(prev => ({ ...prev, [variety]: kg }))
    setTouched(prev => (prev.has(variety) ? prev : new Set(prev).add(variety)))
  }

  // True if this variety already carries an explicit committed target from a PRIOR session (as opposed
  // to just following the live system proposal) — used by save() to preserve it even if the user didn't
  // touch it in the current session.
  const wasCommitted = (variety: string): boolean => {
    const c = data?.campaigns.find(x => x.variety === variety)
    if (c) return c.committedKg != null
    const m = data?.millable.find(x => x.variety === variety)
    return m ? m.committedKg != null : false
  }

  const addVariety = (v: string) => {
    if (!v) return
    setExtraAdded(prev => (prev.includes(v) ? prev : [...prev, v]))
    setTargets(prev => (prev[v] === undefined ? { ...prev, [v]: 0 } : prev))
    setPicker('')
  }

  const save = async () => {
    if (!data) return
    setSaving(true); setError(null)
    try {
      // Persist every meaningful target across the whole board — demand-driven campaigns AND
      // mill-to-stock rows (targets is keyed by variety, so both live in one map). Only send a line for
      // a variety the user actually acted on this session, or one that already carries a commitment from
      // before — everything else stays absent so the floor's variety picker doesn't fill up with 0-kg
      // rows for varieties nobody touched. Filtering by VALUE (old behavior: drop targetKg < 1) instead
      // of by intent silently discarded an explicit "skip → 0", since a 0 and an untouched default are
      // indistinguishable by value alone — that's what made "set to 0, commit" revert to the system
      // proposal on reload.
      const lines = Object.entries(targets)
        .filter(([variety]) => touched.has(variety) || wasCommitted(variety))
        .map(([variety, targetKg]) => ({ variety, targetKg: Number(targetKg) || 0 }))
        .filter(l => l.variety && l.targetKg >= 0)
      await apiPut('/plan', { day: data.day, lines })
      await load()
    } catch (e) {
      setError(apiErrorMessage(e))
    } finally {
      setSaving(false)
    }
  }

  // Bucketing. Active = there's actually flour to mill for orders (>=1 kg). Done = milled today,
  // nothing left. Everything else is a candidate for "mill to stock" (below): a 0-kg demand card is
  // pure noise, but the manager may still choose to build stock.
  const { active, done, stockRows, pickerOptions } = useMemo(() => {
    const a: Campaign[] = [], d: Campaign[] = []
    for (const c of data?.campaigns ?? []) {
      if (c.proposedKg >= 1) a.push(c)
      else if (c.producedKg > 0) d.push(c)
    }
    const shown = new Set([...a, ...d].map(c => c.variety))
    const campByVariety = new Map((data?.campaigns ?? []).map(c => [c.variety, c]))
    const extra = new Set(extraAdded)

    // Mill-to-stock rows: every millable variety NOT already in an active/done campaign that either
    // (a) has orders fully covered by stock, (b) already has a committed/started make-to-stock target,
    // or (c) was hand-picked this session. No-order varieties the manager hasn't touched stay hidden
    // (offered in the picker) so the board doesn't list every product with a 0.
    const rows: StockRow[] = []
    for (const m of data?.millable ?? []) {
      if (shown.has(m.variety)) continue
      const include = m.hasDemand || m.committedKg != null || m.producedKg > 0 || extra.has(m.variety)
      if (!include) continue
      const c = campByVariety.get(m.variety)
      rows.push({
        variety: m.variety, poolKg: m.poolKg, producedKg: m.producedKg, committedKg: m.committedKg,
        norm7Kg: m.norm7Kg, demandKg: c?.demandKg ?? 0, drivers: c?.drivers ?? [], hasDemand: m.hasDemand,
      })
    }
    rows.sort((x, y) => Number(y.hasDemand) - Number(x.hasDemand) || x.variety.localeCompare(y.variety))

    const inRows = new Set(rows.map(r => r.variety))
    const options = (data?.millable ?? [])
      .filter(m => !shown.has(m.variety) && !inRows.has(m.variety))
      .map(m => m.variety)
    return { active: a, done: d, stockRows: rows, pickerOptions: options }
  }, [data, extraAdded])

  // Commit state. save() only sends a line for a variety the user touched this session or that
  // already carries a commitment (see save()), so an untouched board has literally nothing to commit —
  // `touched` is therefore the exact "is there anything to save" predicate, not an approximation.
  const dirty = touched.size > 0
  const anyCommitted = (data?.campaigns.some(c => c.committedKg != null) ?? false)
    || (data?.millable.some(m => m.committedKg != null) ?? false)

  const shareStockRows = stockRows.filter(r => (targets[r.variety] ?? 0) >= 1)
  const shareText = useMemo(() => {
    if (!data) return ''
    // `active` is bucketed by the system-PROPOSED kg (see the useMemo above), which doesn't reflect a
    // target the user has since edited down to 0 (e.g. "skip -> 0") — filter on the live edited value so
    // a zeroed-out variety doesn't show up as "X - 0 kg" in the message sent to the miller.
    const lines = active
      .filter(c => (targets[c.variety] ?? c.proposedKg) >= 1)
      .map((c, i) => `${i + 1}. ${c.variety} — ${fmt(targets[c.variety] ?? c.proposedKg)} kg`)
    const stock = shareStockRows.map(r => `• ${r.variety} — ${fmt(targets[r.variety] ?? 0)} kg  (to stock)`)
    return `🌾 Milling — ${data.day}\n${[...lines, ...stock].join('\n')}`
  }, [data, active, shareStockRows, targets])

  const copyShare = async () => {
    try { await navigator.clipboard.writeText(shareText); setCopied(true); setTimeout(() => setCopied(false), 1800) } catch { /* clipboard blocked; textarea is selectable */ }
  }

  if (loading) return <div className="p-6 text-ink-soft">Loading…</div>

  const doneKg = done.reduce((s, c) => s + c.producedKg, 0)

  return (
    <div className="min-h-screen bg-surface-alt p-4 space-y-4 max-w-4xl mx-auto pb-24">
      <div className="flex items-start justify-between gap-3 flex-wrap">
        <div>
          <h1 className="font-semibold text-ink text-lg">Milling Planner</h1>
          <p className="text-xs text-ink-faint mt-0.5">{data?.day} · proposals from open orders, netted against stock</p>
        </div>
        <div className="flex items-center gap-3">
          <button onClick={() => load(horizon ?? undefined)} className="text-xs text-ink-soft inline-flex items-center gap-1.5 hover:text-ink-soft">
            <span className="w-1.5 h-1.5 rounded-full bg-good inline-block" /> as of {asOf} · refresh
          </button>
          <div className="inline-flex items-center gap-1.5 text-xs text-ink-soft border border-line rounded-full pl-3 pr-1.5 py-1">
            Horizon
            <button onClick={() => changeHorizon(-1)} aria-label="shorter horizon" className="w-5 h-5 rounded bg-surface-alt hover:bg-line text-ink-soft leading-none">−</button>
            <span className="font-semibold text-ink tabular-nums">{data?.horizonDays ?? 5}d</span>
            <button onClick={() => changeHorizon(1)} aria-label="longer horizon" className="w-5 h-5 rounded bg-surface-alt hover:bg-line text-ink-soft leading-none">+</button>
          </div>
        </div>
      </div>

      {error && <div className="bg-bad-soft text-bad text-sm rounded-lg px-3 py-2">{error}</div>}

      {/* workload trend */}
      {data && (
        <div className="grid grid-cols-3 gap-px bg-line rounded-lg overflow-hidden text-center">
          <Trend k="Milled today" v={`${fmt(data.trend.todayKg)} kg`} />
          <Trend k="vs yesterday" v={deltaLabel(data.trend.todayKg, data.trend.yesterdayKg)} sub={`${fmt(data.trend.yesterdayKg)} kg`} />
          <Trend k="vs 7-day avg" v={deltaLabel(data.trend.todayKg, data.trend.avg7Kg)} sub={`${fmt(data.trend.avg7Kg)} kg`} />
        </div>
      )}

      {/* at-risk banner */}
      {data && data.atRisk.length > 0 && (
        <div className="bg-bad-soft ring-1 ring-bad rounded-lg px-4 py-3 text-sm text-ink">
          <span className="font-semibold text-bad">{data.atRisk.length} order{data.atRisk.length > 1 ? 's' : ''} at risk.</span>{' '}
          {data.atRisk.slice(0, 3).map(o => `${o.clientName || o.poNumber} (${o.variety}, ${fmt(o.flourKg)} kg, due ${o.dueDate})`).join('; ')}
          {' '}— past the last-millable day; short-close, expedite, or call the client.
        </div>
      )}

      {active.length === 0 && <div className="bg-surface rounded-lg p-6 text-sm text-ink-faint text-center shadow-sm">Nothing to mill in the next {data?.horizonDays} days.</div>}

      {/* cards (mobile) */}
      <div className="md:hidden space-y-3">
        {active.map(c => (
          <CampaignCard key={c.variety} c={c} horizon={data!.horizonDays}
            target={targets[c.variety] ?? 0} setTarget={kg => setTarget(c.variety, kg)} edited={touched.has(c.variety)}
            drift={dismissedDrift[c.variety] ? null : driftFor(c)} onUpdateDrift={to => { setTarget(c.variety, to); setDismissedDrift(p => ({ ...p, [c.variety]: true })) }} />
        ))}
      </div>

      {/* table (desktop) */}
      {active.length > 0 && (
        <div className="hidden md:block bg-surface rounded-lg shadow-sm overflow-hidden">
          <table className="w-full text-sm">
            <thead>
              <tr className="bg-surface-alt text-[11px] uppercase tracking-wide text-ink-faint">
                <th className="text-left font-semibold px-4 py-3">Variety</th>
                <th className="text-left font-semibold px-4 py-3">Status</th>
                <th className="text-right font-semibold px-4 py-3">Demand</th>
                <th className="text-right font-semibold px-4 py-3">Stock</th>
                <th className="text-right font-semibold px-4 py-3">To Mill Total</th>
                <th className="text-right font-semibold px-4 py-3">Today's Target</th>
                <th className="text-right font-semibold px-4 py-3">Milled</th>
              </tr>
            </thead>
            <tbody>
              {active.map(c => (
                <PlanRow key={c.variety} c={c} horizon={data!.horizonDays}
                  target={targets[c.variety] ?? 0} setTarget={kg => setTarget(c.variety, kg)} edited={touched.has(c.variety)}
                  drift={dismissedDrift[c.variety] ? null : driftFor(c)} onUpdateDrift={to => { setTarget(c.variety, to); setDismissedDrift(p => ({ ...p, [c.variety]: true })) }} />
              ))}
            </tbody>
          </table>
        </div>
      )}

      {/* done today */}
      {done.length > 0 && (
        <details className="bg-surface rounded-lg shadow-sm">
          <summary className="px-4 py-3 text-sm text-ink-soft cursor-pointer flex items-center gap-2 list-none">
            <span className="w-5 h-5 rounded-full bg-good-soft text-good ring-1 ring-good inline-flex items-center justify-center text-xs">✓</span>
            <span className="text-ink">Done today — <b>{done.length} varieties</b> · <b>{fmt(doneKg)} kg</b> milled</span>
            <span className="text-ink-faint text-xs">nothing left in the window · reappears if demand rises</span>
          </summary>
          <div className="px-4 pb-3">
            {done.map(c => (
              <div key={c.variety} className="flex items-center gap-2 py-2 border-t border-line-soft text-sm">
                <span className="font-medium text-ink">{c.variety}</span>
                <span className="text-ink-faint text-xs">demand {fmt(c.demandKg)} kg covered by stock + production</span>
                <span className="ml-auto text-ink-soft tabular-nums">{fmt(c.producedKg)} kg today</span>
              </div>
            ))}
          </div>
        </details>
      )}

      {/* mill to stock — beyond current orders (covered varieties + no-order varieties) */}
      {data && (stockRows.length > 0 || pickerOptions.length > 0) && (() => {
        const coveredCount = stockRows.filter(r => r.hasDemand).length
        const toStockCount = stockRows.length - coveredCount
        const parts: string[] = []
        if (coveredCount) parts.push(`${coveredCount} covered by stock`)
        if (toStockCount) parts.push(`${toStockCount} milling to stock`)
        const summary = parts.length ? parts.join(' · ') : 'build stock beyond current orders'
        return (
          <details className="bg-surface rounded-lg shadow-sm">
            <summary className="px-4 py-3 text-sm cursor-pointer flex items-center gap-2 list-none">
              <span className="w-5 h-5 rounded-full bg-accent-soft text-accent ring-1 ring-accent inline-flex items-center justify-center text-xs">＋</span>
              <span className="text-ink font-medium">Mill to stock</span>
              <span className="text-ink-faint text-xs">— {summary}</span>
              <span className="ml-auto text-ink-faint">▾</span>
            </summary>
            <div className="px-4 pb-4">
              <p className="text-[11px] text-accent bg-accent-soft ring-1 ring-accent rounded-lg px-3 py-2 my-2 inline-block">
                A target here mills fungible stock — it isn't tied to any order. The floor picks it up in the milling queue and it burns down like any other target.
              </p>
              {stockRows.length > 0 && (
                <div className="divide-y divide-line">
                  {stockRows.map(r => (
                    <StockRowView key={r.variety} row={r}
                      target={targets[r.variety] ?? 0} setTarget={kg => setTarget(r.variety, kg)} edited={touched.has(r.variety)} />
                  ))}
                </div>
              )}
              {pickerOptions.length > 0 && (
                <div className="flex items-center gap-2 flex-wrap pt-3 mt-1 border-t border-dashed border-line">
                  <span className="text-xs text-ink-soft">Mill another variety to stock:</span>
                  <select value={picker} onChange={e => setPicker(e.target.value)}
                    className="border border-line rounded-lg px-2 py-1.5 text-sm bg-surface">
                    <option value="">Choose a variety…</option>
                    {pickerOptions.map(v => <option key={v} value={v}>{v}</option>)}
                  </select>
                  <button onClick={() => addVariety(picker)} disabled={!picker}
                    className="border border-line text-ink-soft rounded px-3 py-1.5 text-xs font-semibold disabled:opacity-40">＋ Add</button>
                  <span className="text-[11px] text-ink-faint ml-auto">milled varieties only · blends are assembled, not milled</span>
                </div>
              )}
            </div>
          </details>
        )
      })()}

      {/* share to miller */}
      {showShare && (
        <div className="bg-surface rounded-lg shadow-sm p-4 space-y-2">
          <div className="flex items-center justify-between">
            <span className="text-sm font-semibold text-ink">Share to miller</span>
            <button onClick={() => setShowShare(false)} className="text-ink-faint hover:text-ink-soft text-lg leading-none">×</button>
          </div>
          <textarea readOnly value={shareText} rows={Math.min(12, active.length + shareStockRows.length + 1)}
            className="w-full border border-line rounded-lg px-3 py-2 text-sm font-mono text-ink bg-surface-alt" onFocus={e => e.currentTarget.select()} />
          <button onClick={copyShare} className="bg-ink text-canvas rounded px-3 py-1.5 text-xs font-semibold">
            {copied ? 'Copied ✓' : 'Copy for WhatsApp'}
          </button>
        </div>
      )}

      {/* action bar */}
      <div className="fixed bottom-0 inset-x-0 bg-surface-solid border-t border-line p-3">
        <div className="max-w-4xl mx-auto flex items-center gap-3">
          <button onClick={() => setShowShare(s => !s)} className="border border-line text-ink-soft rounded px-3 py-2 text-sm font-semibold">Share to miller</button>
          <div className="flex-1" />
          {dirty && <span className="text-xs text-ink-soft tabular-nums">{touched.size} edited</span>}
          <button onClick={save} disabled={saving || !dirty} className="bg-ink text-canvas rounded px-4 py-2 text-sm font-semibold disabled:opacity-40">
            {saving ? 'Saving…' : dirty ? 'Commit targets' : anyCommitted ? 'Targets committed ✓' : 'No changes to commit'}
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
    <div className="bg-surface px-3 py-3">
      <div className="text-[10px] uppercase tracking-wide text-ink-faint">{k}</div>
      <div className="text-lg font-semibold text-ink tabular-nums">{v}</div>
      {sub && <div className="text-[11px] text-ink-faint tabular-nums">{sub}</div>}
    </div>
  )
}

interface RowProps {
  c: Campaign; horizon: number
  target: number; setTarget: (kg: number) => void; edited: boolean
  drift: { dir: 'up' | 'down'; to: number } | null; onUpdateDrift: (to: number) => void
}

function CampaignCard({ c, horizon, target, setTarget, edited, drift, onUpdateDrift }: RowProps) {
  const [open, setOpen] = useState(false)
  const u = URGENCY[c.urgency]
  const warn = evalWarn(c, target, horizon)
  const pct = c.demandKg > 0 ? Math.min(100, Math.round(c.producedKg / c.demandKg * 100)) : 0
  return (
    <div className="bg-surface rounded-lg shadow-sm overflow-hidden flex">
      <div className={`w-1.5 ${u.stripe}`} />
      <div className="p-4 flex-1">
        <div className="flex items-start justify-between gap-3">
          <div className="font-semibold text-ink">{c.variety}</div>
          <span className={`text-[11px] font-semibold px-2.5 py-1 rounded-full ring-1 ${u.chip}`}>{u.label}</span>
        </div>
        <div className="flex gap-5 flex-wrap mt-3">
          <Metric k="Demand" v={`${fmt(c.demandKg)} kg`} />
          <Metric k="Stock" v={`${fmt(c.poolKg)} kg`} />
          <Metric k="To Mill Total" v={`${fmt(c.proposedKg)} kg`} big />
        </div>
        <div className="h-1.5 bg-surface-alt rounded mt-3 overflow-hidden"><div className="h-full bg-ink" style={{ width: `${pct}%` }} /></div>

        <div className="flex items-center gap-2 flex-wrap mt-3 pt-3 border-t border-dashed border-line">
          <span className="text-[11px] uppercase tracking-wide text-ink-faint">Today's Target</span>
          <input type="number" min={0} step={50} value={target} onChange={e => setTarget(Number(e.target.value))}
            className={`w-24 border rounded-lg px-2 py-1.5 text-sm text-right font-semibold tabular-nums ${warn ? (warn.level === 'crit' ? 'border-bad' : 'border-warn') : 'border-line'}`} /> <span className="text-xs text-ink-faint">kg</span>
          <TargetState committedKg={c.committedKg} edited={edited} />
          <span className="text-xs text-ink-faint">proposed {fmt(c.proposedKg)}</span>
          <div className="flex-1" />
          <button onClick={() => setTarget(0)} className="text-xs text-ink-soft border border-line rounded px-2 py-1 hover:text-ink">Not milling today → 0</button>
        </div>

        <div className="mt-3"><Metric k="Milled" v={`${fmt(c.producedKg)} kg`} /></div>

        {warn && (
          <div className={`mt-2 text-xs rounded-lg px-3 py-2 flex gap-2 ${warn.level === 'crit' ? 'bg-bad-soft text-ink ring-1 ring-bad' : 'bg-warn-soft text-ink ring-1 ring-warn'}`}>
            <span className={warn.level === 'crit' ? 'text-bad font-bold' : 'text-warn font-bold'}>!</span>{warn.msg}
          </div>
        )}
        {drift && (
          <div className="mt-2 text-xs rounded-lg px-3 py-2 flex items-center gap-2 bg-accent-soft text-ink ring-1 ring-accent">
            <span className="text-accent font-bold">⟲</span>
            Demand {drift.dir === 'up' ? 'rose' : 'fell'} to <b>{fmt(drift.to)} kg</b> since you set {fmt(c.committedKg ?? 0)}.
            <button onClick={() => onUpdateDrift(drift.to)} className="ml-auto text-accent font-semibold border border-accent rounded px-2 py-0.5">Update → {fmt(drift.to)}</button>
          </div>
        )}

        {c.drivers.length > 0 && (
          <button onClick={() => setOpen(o => !o)} className="mt-3 text-xs text-accent font-medium">{open ? '▾' : '▸'} Orders driving this ({c.drivers.length})</button>
        )}
        {open && (
          <div className="mt-2 text-xs text-ink-soft space-y-1">
            {c.drivers.map((d, i) => (
              <div key={i} className="flex justify-between gap-3">
                <span>{d.clientName || d.poNumber}{d.fromBlend && <span className="ml-1 text-accent">(blend)</span>} · due {d.dueDate}</span>
                <span className="tabular-nums">{fmt(d.flourKg)} kg</span>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  )
}

function PlanRow({ c, horizon, target, setTarget, edited, drift, onUpdateDrift }: RowProps) {
  const [open, setOpen] = useState(false)
  const u = URGENCY[c.urgency]
  const warn = evalWarn(c, target, horizon)
  return (
    <>
      <tr className={`border-t border-line-soft ${warn?.level === 'crit' ? 'bg-bad-soft' : warn?.level === 'warn' ? 'bg-warn-soft' : ''}`}>
        <td className="px-4 py-3">
          <div className="flex items-center gap-2">
            <span className={`w-1 h-6 rounded ${u.stripe}`} />
            <span className="font-medium text-ink">{c.variety}</span>
          </div>
          {c.drivers.length > 0 && (
            <button onClick={() => setOpen(o => !o)} className="mt-1 ml-3 text-xs text-accent font-medium">
              {open ? '▾' : '▸'} {c.drivers.length} order{c.drivers.length > 1 ? 's' : ''} driving this
            </button>
          )}
        </td>
        <td className="px-4 py-3"><span className={`text-[11px] font-semibold px-2 py-0.5 rounded-full ring-1 ${u.chip}`}>{u.label}</span></td>
        <td className="px-4 py-3 text-right tabular-nums text-ink-soft">{fmt(c.demandKg)}</td>
        <td className="px-4 py-3 text-right tabular-nums text-ink-soft">{fmt(c.poolKg)}</td>
        <td className="px-4 py-3 text-right font-semibold tabular-nums">{fmt(c.proposedKg)}</td>
        <td className="px-4 py-3 text-right">
          <div className="inline-flex items-center gap-1">
            <input type="number" min={0} step={50} value={target} onChange={e => setTarget(Number(e.target.value))}
              className={`w-20 border rounded-lg px-2 py-1 text-sm text-right font-semibold tabular-nums ${warn ? (warn.level === 'crit' ? 'border-bad' : 'border-warn') : 'border-line'}`} />
            <span className="text-[11px] text-ink-faint">kg</span>
          </div>
          <div className="text-[11px] text-ink-faint mt-1 flex items-center justify-end gap-1.5">
            <TargetState committedKg={c.committedKg} edited={edited} />
            <span>proposed {fmt(c.proposedKg)} · <button onClick={() => setTarget(0)} className="text-accent">skip →0</button></span>
          </div>
        </td>
        <td className="px-4 py-3 text-right tabular-nums text-ink-soft">{fmt(c.producedKg)}</td>
      </tr>
      {(warn || drift || open) && (
        <tr className={warn?.level === 'crit' ? 'bg-bad-soft' : warn?.level === 'warn' ? 'bg-warn-soft' : 'bg-surface-alt'}>
          <td colSpan={7} className="px-4 pb-3 pt-0">
            {warn && <div className="text-xs text-ink mb-1"><span className={warn.level === 'crit' ? 'text-bad font-bold' : 'text-warn font-bold'}>! </span>{warn.msg}</div>}
            {drift && (
              <div className="text-xs text-ink mb-1 flex items-center gap-2">
                <span className="text-accent font-bold">⟲</span>
                Demand {drift.dir === 'up' ? 'rose' : 'fell'} to {fmt(drift.to)} kg since you set {fmt(c.committedKg ?? 0)}.
                <button onClick={() => onUpdateDrift(drift.to)} className="text-accent font-semibold underline">Update → {fmt(drift.to)}</button>
              </div>
            )}
            {open && (
              <div className="text-xs text-ink-soft space-y-1 mt-1">
                {c.drivers.map((d, i) => (
                  <div key={i} className="flex gap-3"><span className="flex-1">{d.clientName || d.poNumber}{d.fromBlend && <span className="ml-1 text-accent">(blend)</span>} · due {d.dueDate}</span><span className="tabular-nums">{fmt(d.flourKg)} kg</span></div>
                ))}
              </div>
            )}
          </td>
        </tr>
      )}
    </>
  )
}

function StockRowView({ row, target, setTarget, edited }: { row: StockRow; target: number; setTarget: (kg: number) => void; edited: boolean }) {
  const [open, setOpen] = useState(false)
  const warn = evalStockWarn(row, target)
  return (
    <div className="py-3">
      <div className="flex items-center gap-2 flex-wrap">
        <span className="font-medium text-ink">{row.variety}</span>
        {row.hasDemand
          ? <span className="text-[10px] font-semibold px-2 py-0.5 rounded-full ring-1 bg-accent-soft text-accent ring-accent">covered</span>
          : <span className="text-[10px] font-semibold px-2 py-0.5 rounded-full ring-1 bg-surface-alt text-ink-soft ring-line">no orders</span>}
        <span className="text-xs text-ink-faint">
          {row.hasDemand
            ? `${fmt(row.demandKg)} kg ordered · covered by ${fmt(row.poolKg)} kg stock`
            : `making to stock · ${fmt(row.poolKg)} kg in stock`}
        </span>
        {row.drivers.length > 0 && (
          <button onClick={() => setOpen(o => !o)} className="text-xs text-accent">{open ? 'hide' : `${row.drivers.length} order${row.drivers.length > 1 ? 's' : ''}`}</button>
        )}
        <div className="ml-auto flex items-center gap-1.5">
          <TargetState committedKg={row.committedKg} edited={edited} neutral="not set" />
          <input type="number" min={0} step={50} value={target} onChange={e => setTarget(Number(e.target.value))}
            className={`w-20 border rounded-lg px-2 py-1.5 text-sm text-right font-semibold tabular-nums ${warn ? 'border-warn' : 'border-line'}`} />
          <span className="text-[11px] text-ink-faint">kg</span>
        </div>
      </div>
      {warn && (
        <div className="mt-2 text-xs rounded-lg px-3 py-2 bg-warn-soft text-ink ring-1 ring-warn">
          <span className="text-warn font-bold">! </span>{warn.msg}
        </div>
      )}
      {open && row.drivers.length > 0 && (
        <div className="mt-2 text-xs text-ink-soft space-y-1">
          {row.drivers.map((d, i) => (
            <div key={i} className="flex justify-between gap-3">
              <span>{d.clientName || d.poNumber}{d.fromBlend && <span className="ml-1 text-accent">(blend)</span>} · due {d.dueDate}</span>
              <span className="tabular-nums">{fmt(d.flourKg)} kg</span>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

// What the number in the target box actually IS. A committed target and an untouched system proposal
// render identically otherwise — the seed in load() falls back from committedKg to proposedKg — so a
// manager can't tell whether a row is their pinned intent or just today's live suggestion.
function TargetState({ committedKg, edited, neutral = 'proposed' }: { committedKg: number | null; edited: boolean; neutral?: string }) {
  const [cls, label] = edited
    ? ['bg-warn-soft text-warn ring-warn', 'unsaved']
    : committedKg != null
      ? ['bg-good-soft text-good ring-good', 'committed']
      : ['bg-surface-alt text-ink-soft ring-line', neutral]
  return <span className={`text-[10px] font-semibold px-2 py-0.5 rounded-full ring-1 whitespace-nowrap ${cls}`}>{label}</span>
}

function Metric({ k, v, big }: { k: string; v: string; big?: boolean }) {
  return (
    <div>
      <div className="text-[10px] uppercase tracking-wide text-ink-faint">{k}</div>
      <div className={`${big ? 'text-xl' : 'text-sm'} font-semibold text-ink tabular-nums`}>{v}</div>
    </div>
  )
}
