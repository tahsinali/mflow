import { useEffect, useMemo, useRef, useState } from 'react'
import { apiGet, apiPost } from '../api/client'
import { useStickyState, usePruneStaleFilter } from '../hooks/useStickyState'

// The Demand Dashboard — every sales order with a short LLM-written fulfilment narrative. The numbers
// are computed server-side (never by the model); the model only phrases them. Summaries are cached on
// the PoDraft, so the page paints instantly from cache and only asks the server to (re)generate the
// missing/stale ones after load.

interface Line {
  sku: string; orderedUnits: number; orderedKg: number
  codedUnits: number; packedUnits: number
  deliveredUnits: number; deliveredKg: number
  fillPct: number; jobStatus: string | null; cancelled: boolean
  qcStatus: 'held' | 'pending' | null
}
interface MakeupChild { shortId: string | null; targetUnits: number; status: string }
interface Row {
  id: string; soCode: string; poNumbers: string[]; clientName: string | null; clientShortName: string | null
  status: string; closeReason: 'all_dispatched' | 'expired' | null
  closed: boolean; dueStatus: 'past' | 'today' | 'future' | 'undated'
  dispatchTargetDate: string | null
  orderedUnits: number; orderedKg: number
  codedUnits: number; packedUnits: number
  deliveredUnits: number; deliveredKg: number; deliveredPct: number
  completionPct: number; qcHeldLines: number; qcPendingLines: number
  lines: Line[]; makeupChildren: MakeupChild[]
  summary: string | null; summaryStale: boolean
}
type RangeKey = 'today' | 'yesterday' | 'last7' | 'mtd' | 'custom'
interface Scope { total: number; open: number; closed: number; range: RangeKey; from: string; to: string }
const RANGE_LABELS: Record<RangeKey, string> = { today: 'Today', yesterday: 'Yesterday', last7: 'Last 7 days', mtd: 'Month to date', custom: 'Custom' }

const fmtDate = (s: string | null) => (s ? new Date(s).toLocaleDateString('en-IN', { day: '2-digit', month: 'short' }) : '—')
const kg = (n: number) => `${n.toLocaleString('en-IN')} kg`
const u = (n: number) => `${n.toLocaleString('en-IN')} u`

// Delivered % → chip colour. A short-close reads red, a healthy fill green, partial amber.
function pctTone(pct: number): string {
  if (pct >= 90) return 'bg-green-100 text-green-700'
  if (pct >= 50) return 'bg-amber-100 text-amber-700'
  return 'bg-red-100 text-red-700'
}
function statusTone(status: string): string {
  if (status === 'expired') return 'bg-red-100 text-red-700'
  if (status === 'completed') return 'bg-gray-200 text-gray-700'
  if (status === 'created') return 'bg-green-100 text-green-700'
  return 'bg-blue-100 text-blue-700' // review
}

// The AI summary is a bullet list ("- " per line). Render it as a real list; fall back to a paragraph
// for any single-line (or legacy prose) summary. Leading "- "/"• " markers are stripped.
function SummaryBullets({ text }: { text: string }) {
  const items = text.split('\n').map(l => l.replace(/^\s*[-•]\s*/, '').trim()).filter(Boolean)
  if (items.length <= 1) return <p className="text-sm text-gray-800 leading-snug">{items[0] ?? text}</p>
  return (
    <ul className="text-sm text-gray-800 leading-snug list-disc pl-4 space-y-0.5">
      {items.map((it, i) => <li key={i}>{it}</li>)}
    </ul>
  )
}
const statusLabel = (r: Row) =>
  r.status === 'completed' ? 'delivered' : r.status === 'expired' ? 'short-closed' : r.status === 'created' ? 'in production' : 'in review'

export default function DemandDashboardPage() {
  const [rows, setRows] = useState<Row[]>([])
  const [loading, setLoading] = useState(true)
  const [loaded, setLoaded] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const [busy, setBusy] = useState<Set<string>>(new Set())     // ids whose summary is generating
  const [open, setOpen] = useState<Record<string, boolean>>({})
  const [clientFilter, setClientFilter] = useStickyState('demand.dashboard.client')
  const [range, setRange] = useStickyState('demand.dashboard.range', 'last7')
  const [customFrom, setCustomFrom] = useStickyState('demand.dashboard.from', '')
  const [customTo, setCustomTo] = useStickyState('demand.dashboard.to', '')
  const [scope, setScope] = useState<Scope | null>(null)
  // A custom range is only actionable once both ends are picked; otherwise the server falls back.
  const customReady = range !== 'custom' || (!!customFrom && !!customTo)
  const generatedOnce = useRef(false)

  const markBusy = (ids: string[], on: boolean) =>
    setBusy(prev => { const n = new Set(prev); for (const id of ids) on ? n.add(id) : n.delete(id); return n })

  // Ask the server to (re)generate summaries for the given SOs and patch the returned prose in.
  async function generate(ids: string[], force = false) {
    if (!ids.length) return
    markBusy(ids, true)
    try {
      const { summaries } = await apiPost<{ summaries: Record<string, string> }>('/demand/summarize', { poIds: ids, force })
      setRows(prev => prev.map(r => summaries[r.id] ? { ...r, summary: summaries[r.id], summaryStale: false } : r))
    } catch (e) {
      setErr(String((e as Error).message ?? e))
    } finally {
      markBusy(ids, false)
    }
  }

  const load = async () => {
    setLoading(true); setErr(null)
    try {
      const q = new URLSearchParams({ range })
      if (range === 'custom' && customFrom && customTo) { q.set('from', customFrom); q.set('to', customTo) }
      const { rows, scope } = await apiGet<{ rows: Row[]; scope: Scope }>(`/demand/dashboard?${q.toString()}`)
      setRows(rows); setScope(scope)
      // Fill in the summaries that are missing or stale (crossing a due date makes a summary stale too).
      const need = rows.filter(r => r.summary == null || r.summaryStale).map(r => r.id)
      if (need.length) generate(need)
      generatedOnce.current = true
    } catch {
      setErr('The Demand Dashboard is available to plant and ops managers only.')
    } finally { setLoading(false); setLoaded(true) }
  }
  // Reload on preset change; for custom, only once both dates are set (avoids a pointless fallback fetch).
  useEffect(() => { if (customReady) load() }, [range, customFrom, customTo])   // eslint-disable-line react-hooks/exhaustive-deps

  // Filter value stays the full clientName (matches `visible`'s comparison below) — only the option's
  // LABEL prefers the short name, so switching to it never breaks an already-selected filter.
  const clients = useMemo(() => {
    const byName = new Map<string, string | null>()
    for (const r of rows) { const c = (r.clientName ?? '').trim(); if (c && !byName.has(c)) byName.set(c, r.clientShortName) }
    return [...byName.entries()].map(([name, short]) => ({ name, short })).sort((a, b) => a.name.localeCompare(b.name))
  }, [rows])
  usePruneStaleFilter(clientFilter, setClientFilter, clients.map(c => c.name), loaded)

  const visible = rows.filter(r => !clientFilter || (r.clientName ?? '').trim() === clientFilter)

  return (
    <div className="p-4 max-w-4xl mx-auto">
      <div className="flex items-center justify-between mb-1">
        <h1 className="text-lg font-semibold">Demand Dashboard</h1>
        <button onClick={load} disabled={loading}
          className="text-xs text-gray-500 hover:text-gray-800 disabled:opacity-50">↻ Refresh</button>
      </div>
      <p className="text-xs text-gray-400 mb-2">Every sales order, with a short summary of how its fulfilment is going. Numbers are exact; the wording is AI-generated.</p>

      {/* Scope — states exactly what's on screen: open orders are always shown; closed ones within the window. */}
      <div className="flex items-center gap-2 flex-wrap mb-3">
        {scope && (
          <span className="text-xs text-gray-500">
            <b className="text-gray-700">{scope.total}</b> sales order{scope.total === 1 ? '' : 's'}
            {clientFilter && <> · filtered to {clientFilter}</>}
            <span className="text-gray-400"> — {scope.open} open (all dates) · {scope.closed} closed in {(RANGE_LABELS[scope.range] ?? '').toLowerCase()}</span>
          </span>
        )}
        <span className="text-gray-300">·</span>
        <label className="flex items-center gap-1 text-xs text-gray-500">
          Closed orders
          <select value={range} onChange={e => setRange(e.target.value)}
            className="text-xs border border-gray-200 rounded-lg px-2 py-1 bg-white">
            {(Object.keys(RANGE_LABELS) as RangeKey[]).map(k => <option key={k} value={k}>{RANGE_LABELS[k]}</option>)}
          </select>
        </label>
        {range === 'custom' && (
          <label className="flex items-center gap-1 text-xs text-gray-500">
            <input type="date" value={customFrom} max={customTo || undefined} onChange={e => setCustomFrom(e.target.value)}
              className="text-xs border border-gray-200 rounded-lg px-2 py-1 bg-white" />
            <span className="text-gray-400">→</span>
            <input type="date" value={customTo} min={customFrom || undefined} onChange={e => setCustomTo(e.target.value)}
              className="text-xs border border-gray-200 rounded-lg px-2 py-1 bg-white" />
          </label>
        )}
        {clients.length >= 2 && (
          <label className="flex items-center gap-1 text-xs text-gray-500">
            Client
            <select value={clientFilter} onChange={e => setClientFilter(e.target.value)}
              className="text-xs border border-gray-200 rounded-lg px-2 py-1 bg-white max-w-[12rem]">
              <option value="">All clients</option>
              {clients.map(c => <option key={c.name} value={c.name}>{c.short || c.name}</option>)}
            </select>
          </label>
        )}
      </div>
      <p className="text-[11px] text-gray-400 mb-3 -mt-1">
        Open orders (in review / in production) are always shown regardless of date. The window only sets how much history to include: delivered and short-closed orders appear when their dispatch target falls within it
        {scope && scope.range !== 'custom' && <> ({fmtDate(scope.from)} – {fmtDate(scope.to)})</>}.
        {range === 'custom' && !customReady && <span className="text-amber-500"> Pick both dates.</span>}
      </p>

      {err && <p className="text-sm text-red-600 mb-2">{err}</p>}
      {loading && <p className="text-sm text-gray-500">Loading…</p>}

      <div className="space-y-3">
        {visible.map(r => {
          const generating = busy.has(r.id)
          const isOpen = !!open[r.id]
          const cancelledLines = r.lines.filter(l => l.cancelled).length
          const cancelledKids = r.makeupChildren.filter(c => c.status === 'cancelled').length
          return (
            <div key={r.id} className="border border-gray-200 rounded-lg overflow-hidden">
              {/* Header — PO number(s), client, target, status + delivered% */}
              <div className="flex items-start justify-between gap-3 px-4 pt-3">
                <div className="min-w-0">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="font-semibold text-gray-900">{r.soCode}</span>
                    <span className={`px-2 py-0.5 rounded text-[11px] ${statusTone(r.status)}`}>{statusLabel(r)}</span>
                    <span className={`px-2 py-0.5 rounded text-[11px] font-medium ${pctTone(r.deliveredPct)}`}>{r.deliveredPct}% {r.closed ? 'delivered' : 'shipped'}</span>
                    {/* Packing-completion score — production progress (batch-code→pack→dispatch), distinct
                        from delivered%. Only meaningful while open; a closed order is done by definition. */}
                    {!r.closed && (
                      <span className="px-2 py-0.5 rounded text-[11px] font-medium bg-indigo-50 text-indigo-700"
                        title="Packing completion: batch-code → pack → dispatch, weighted by units. Credits packed-but-not-yet-shipped work.">
                        {r.completionPct}% complete
                      </span>
                    )}
                    {r.qcHeldLines > 0 && (
                      <span className="px-2 py-0.5 rounded text-[11px] font-medium bg-red-100 text-red-700"
                        title="Line(s) quarantined on a failed quality gate — blocking dispatch">
                        ⚠ {r.qcHeldLines} QC hold
                      </span>
                    )}
                    {r.qcPendingLines > 0 && (
                      <span className="px-2 py-0.5 rounded text-[11px] font-medium bg-amber-100 text-amber-700"
                        title="Line(s) packed and awaiting QC sign-off">
                        {r.qcPendingLines} awaiting QC
                      </span>
                    )}
                    <span className={`text-xs font-medium ${r.dueStatus === 'past' && !r.closed ? 'text-red-600' : 'text-gray-600'}`}>
                      {r.closed ? 'target' : 'due'} {fmtDate(r.dispatchTargetDate)}
                    </span>
                  </div>
                  <div className="text-xs text-gray-500 mt-0.5" title={r.clientShortName ? (r.clientName ?? undefined) : undefined}>
                    {r.poNumbers.length ? r.poNumbers.join(' + ') : '(no PO number)'} · {r.clientShortName ?? r.clientName ?? '—'}
                  </div>
                </div>
                <div className="text-right text-xs text-gray-500 shrink-0">
                  <div>{u(r.deliveredUnits)} / {u(r.orderedUnits)}</div>
                  <div>{kg(r.deliveredKg)} / {kg(r.orderedKg)}</div>
                </div>
              </div>

              {/* AI narrative */}
              <div className="px-4 py-2">
                {generating
                  ? <p className="text-sm text-gray-400 italic">Generating summary…</p>
                  : r.summary
                    ? <div>
                        <SummaryBullets text={r.summary} />
                        {r.summaryStale && <span className="text-amber-500 text-xs" title="Underlying numbers changed since this was written">· stale</span>}
                      </div>
                    : <p className="text-sm text-gray-400 italic">No summary yet.</p>}
              </div>

              {/* Footer — expand + regenerate */}
              <div className="flex items-center justify-between px-4 pb-2">
                <button className="text-xs text-blue-600 hover:underline"
                  onClick={() => setOpen(o => ({ ...o, [r.id]: !o[r.id] }))}>
                  {isOpen ? '▾ Hide lines' : `▸ ${r.lines.length} line${r.lines.length === 1 ? '' : 's'}`}
                  {cancelledLines > 0 && <span className="text-red-500"> · {cancelledLines} cancelled</span>}
                  {cancelledKids > 0 && <span className="text-red-500"> · {cancelledKids} makeup cancelled</span>}
                </button>
                <button className="text-xs text-gray-400 hover:text-gray-700 disabled:opacity-40"
                  disabled={generating} onClick={() => generate([r.id], true)}>↻ Reword</button>
              </div>

              {isOpen && (
                <div className="border-t border-gray-100 bg-gray-50/60 px-4 py-2">
                  <table className="w-full text-sm">
                    <thead>
                      <tr className="text-[11px] text-gray-500">
                        <th className="text-left font-medium py-1">SKU</th>
                        <th className="text-right font-medium py-1">Ordered</th>
                        <th className="text-right font-medium py-1">Delivered</th>
                        <th className="text-right font-medium py-1">Fill</th>
                      </tr>
                    </thead>
                    <tbody>
                      {r.lines.map((l, i) => (
                        <tr key={i} className={`border-t border-gray-100 ${l.cancelled ? 'text-red-600' : 'text-gray-800'}`}>
                          <td className="py-1 pr-2">
                            {l.sku}
                            {l.cancelled && <span className="ml-1 text-[10px] uppercase tracking-wide">cancelled</span>}
                            {l.qcStatus === 'held' && <span className="ml-1 px-1 py-0.5 rounded text-[10px] bg-red-100 text-red-700">QC hold</span>}
                            {l.qcStatus === 'pending' && <span className="ml-1 px-1 py-0.5 rounded text-[10px] bg-amber-100 text-amber-700">awaiting QC</span>}
                          </td>
                          <td className="py-1 text-right whitespace-nowrap">{l.orderedUnits} u · {l.orderedKg} kg</td>
                          <td className="py-1 text-right whitespace-nowrap">{l.deliveredUnits} u · {l.deliveredKg} kg</td>
                          <td className="py-1 text-right">{l.fillPct}%</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                  {/* Packing funnel — where in-flight production stands, ahead of dispatch. */}
                  {(r.codedUnits > 0 || r.packedUnits > 0) && (
                    <div className="mt-2 flex items-center gap-1.5 flex-wrap text-[11px]">
                      <span className="text-gray-500">Funnel:</span>
                      <span className="px-1.5 py-0.5 rounded bg-gray-100 text-gray-700">{u(r.orderedUnits)} ordered</span>
                      <span className="text-gray-400">→</span>
                      <span className="px-1.5 py-0.5 rounded bg-gray-100 text-gray-700">{u(r.codedUnits)} batch-coded</span>
                      <span className="text-gray-400">→</span>
                      <span className="px-1.5 py-0.5 rounded bg-gray-100 text-gray-700">{u(r.packedUnits)} packed</span>
                      <span className="text-gray-400">→</span>
                      <span className="px-1.5 py-0.5 rounded bg-gray-100 text-gray-700">{u(r.deliveredUnits)} delivered</span>
                    </div>
                  )}
                  {r.makeupChildren.length > 0 && (
                    <div className="mt-2 flex items-center gap-1.5 flex-wrap">
                      <span className="text-[11px] text-gray-500">Makeup jobs:</span>
                      {r.makeupChildren.map((c, i) => (
                        <span key={i} className={`px-1.5 py-0.5 rounded text-[11px] ${c.status === 'cancelled' ? 'bg-red-100 text-red-700' : c.status === 'superseded' ? 'bg-gray-200 text-gray-600' : 'bg-gray-100 text-gray-700'}`}>
                          {c.shortId ?? '—'} · {c.targetUnits} u · {c.status}
                        </span>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>
          )
        })}
        {!loading && visible.length === 0 && (
          <p className="text-sm text-gray-500">{rows.length === 0 ? 'No sales orders yet.' : 'No sales orders match the current filter.'}</p>
        )}
      </div>
    </div>
  )
}
