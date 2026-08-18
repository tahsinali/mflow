import { useEffect, useMemo, useState } from 'react'
import { BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip, Legend, ResponsiveContainer } from 'recharts'
import { fetchSkuProfit, type SkuProfitReport, type SkuProfitRow, type SkuProfitTotals } from './api'
import { useStickyState, usePruneStaleFilter } from '../hooks/useStickyState'
import { skuName } from '../lib/skuName'

type RangeKey = 'today' | 'last7' | 'last30' | 'mtd' | 'last90' | 'custom'
const RANGE_LABELS: Record<RangeKey, string> = { today: 'Today', last7: 'Last 7 days', last30: 'Last 30 days', mtd: 'Month to date', last90: 'Last 90 days', custom: 'Custom' }
type SortKey = 'units' | 'revenue' | 'marginPct' | 'profit'
const SORT_LABELS: Record<SortKey, string> = { units: 'Units', revenue: 'Revenue', marginPct: 'Margin', profit: 'Profit' }

const rupees = (n: number) => `₹${Math.round(Number(n) || 0).toLocaleString('en-IN')}`
const pct = (n: number) => `${(Number(n) * 100).toFixed(1)}%`
const fmtDate = (s: string) => new Date(`${s}T12:00:00Z`).toLocaleDateString('en-IN', { day: '2-digit', month: 'short' })
const namesOf = (clients: { clientName: string }[]) => {
  const names = clients.map(c => c.clientName)
  return names.length > 3 ? `${names.slice(0, 3).join(', ')} +${names.length - 3} more` : names.join(', ')
}
// Share of TOTAL report profit this row/client represents — negative when the total is positive but
// this line is a loss (correctly flags it as a drag), 0% when there's no profit pool to share.
const contribution = (profit: number, totalProfit: number) => (totalProfit !== 0 ? profit / totalProfit : 0)

const CHART_TOP_N = 10
const REVENUE_COLOR = '#2563eb'
const PROFIT_COLOR = '#16a34a'
const truncateLabel = (s: string) => (s.length > 16 ? `${s.slice(0, 14)}…` : s)

// Bar chart above the table — reads the SAME filtered report the table does (range + client), so it
// never needs its own fetch. Bars are ranked by profit regardless of the ₹/% toggle, so switching
// modes rescales the same bars instead of reshuffling them.
function SkuProfitChart({ skus, totals }: { skus: SkuProfitRow[]; totals: SkuProfitTotals }) {
  const [mode, setMode] = useStickyState('sku-profit.chartMode', 'rupees')
  const fmt = mode === 'percent' ? pct : rupees

  const ranked = useMemo(() => [...skus].sort((a, b) => b.profit - a.profit), [skus])
  const top = ranked.slice(0, CHART_TOP_N)
  const overflow = ranked.length - top.length
  const data = top.map(r => ({
    name: skuName(r),
    revenue: mode === 'percent' ? contribution(r.revenue, totals.revenue) : r.revenue,
    profit: mode === 'percent' ? contribution(r.profit, totals.profit) : r.profit,
  }))
  if (skus.length === 0) return null

  return (
    <div className="border border-gray-200 rounded-lg p-3 mb-3 bg-white">
      <div className="flex items-center justify-between mb-2">
        <p className="text-xs font-medium text-gray-500">Revenue &amp; profit by SKU</p>
        <div className="inline-flex rounded-lg border border-gray-200 overflow-hidden text-xs">
          <button onClick={() => setMode('rupees')} className={`px-2 py-1 ${mode === 'rupees' ? 'bg-gray-800 text-white' : 'bg-white text-gray-500 hover:bg-gray-50'}`}>₹</button>
          <button onClick={() => setMode('percent')} className={`px-2 py-1 ${mode === 'percent' ? 'bg-gray-800 text-white' : 'bg-white text-gray-500 hover:bg-gray-50'}`}>%</button>
        </div>
      </div>
      <ResponsiveContainer width="100%" height={300}>
        <BarChart data={data} margin={{ top: 0, right: 8, bottom: 32, left: 0 }} barGap={2} barCategoryGap="24%">
          <CartesianGrid strokeDasharray="3 3" stroke="#eee" vertical={false} />
          <XAxis dataKey="name" tickFormatter={truncateLabel} tick={{ fontSize: 10, fill: '#6b7280' }} tickLine={false}
            axisLine={{ stroke: '#e5e7eb' }} angle={-35} textAnchor="end" interval={0} height={56} />
          <YAxis tickFormatter={fmt} tick={{ fontSize: 10, fill: '#9ca3af' }} tickLine={false} axisLine={false} width={56} />
          <Tooltip formatter={(v) => fmt(Number(v))} labelStyle={{ fontSize: 11 }} contentStyle={{ fontSize: 11 }} />
          <Legend wrapperStyle={{ fontSize: 11, color: '#6b7280' }} />
          <Bar dataKey="revenue" name="Revenue" fill={REVENUE_COLOR} radius={[4, 4, 0, 0]} barSize={16} />
          <Bar dataKey="profit" name="Profit" fill={PROFIT_COLOR} radius={[4, 4, 0, 0]} barSize={16} />
        </BarChart>
      </ResponsiveContainer>
      {overflow > 0 && (
        <p className="text-[10px] text-gray-400 mt-1">Showing top {CHART_TOP_N} of {ranked.length} SKUs by profit — full breakdown in the table below.</p>
      )}
    </div>
  )
}

export default function SkuProfitPage() {
  const [range, setRange] = useStickyState('sku-profit.range', 'last7')
  const [customFrom, setCustomFrom] = useStickyState('sku-profit.from', '')
  const [customTo, setCustomTo] = useStickyState('sku-profit.to', '')
  const [clientGstin, setClientGstin] = useStickyState('sku-profit.client', '')
  const [report, setReport] = useState<SkuProfitReport | null>(null)
  const [err, setErr] = useState('')
  const [loading, setLoading] = useState(true)
  const [sortKey, setSortKey] = useState<SortKey>('profit')
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('desc')
  const [expanded, setExpanded] = useState<Record<string, boolean>>({})
  const customReady = range !== 'custom' || (!!customFrom && !!customTo)

  const load = async () => {
    setLoading(true); setErr('')
    try {
      const r = await fetchSkuProfit(range, range === 'custom' ? customFrom : undefined, range === 'custom' ? customTo : undefined, clientGstin || undefined)
      setReport(r)
    } catch (e: any) {
      setErr(/403|forbidden/i.test(e.message) ? 'Visible to the plant manager / accountant only.' : 'Failed to load.')
    } finally { setLoading(false) }
  }
  useEffect(() => { if (customReady) load() }, [range, customFrom, customTo, clientGstin])   // eslint-disable-line react-hooks/exhaustive-deps
  usePruneStaleFilter(clientGstin, setClientGstin, (report?.clients ?? []).map(c => c.clientGstin), !loading)

  const sortedSkus = useMemo(() => {
    if (!report) return []
    const dir = sortDir === 'asc' ? 1 : -1
    return [...report.skus].sort((a, b) => dir * (a[sortKey] - b[sortKey]))
  }, [report, sortKey, sortDir])

  const sortBy = (key: SortKey) => {
    if (key === sortKey) setSortDir(d => (d === 'asc' ? 'desc' : 'asc'))
    else { setSortKey(key); setSortDir('desc') }
  }

  const toggle = (sku: string) => setExpanded(prev => ({ ...prev, [sku]: !prev[sku] }))

  return (
    <div className="p-4 max-w-4xl mx-auto">
      <div className="flex items-center justify-between mb-1">
        <h1 className="text-lg font-semibold">Profit Opportunity</h1>
        <button onClick={load} disabled={loading} className="text-xs text-gray-500 hover:text-gray-800 disabled:opacity-50">↻ Refresh</button>
      </div>
      <p className="text-xs text-gray-400 mb-3">
        Profit ₹ each SKU represents from client orders with a dispatch target in this window (revenue − raw material − packing) — order-book demand, not yet-dispatched actuals. Use this to decide what to drop or promote.
      </p>

      <div className="flex items-center gap-2 flex-wrap mb-3">
        <label className="flex items-center gap-1 text-xs text-gray-500">
          Range
          <select value={range} onChange={e => setRange(e.target.value)} className="text-xs border border-gray-200 rounded-lg px-2 py-1 bg-white">
            {(Object.keys(RANGE_LABELS) as RangeKey[]).map(k => <option key={k} value={k}>{RANGE_LABELS[k]}</option>)}
          </select>
        </label>
        {range === 'custom' && (
          <label className="flex items-center gap-1 text-xs text-gray-500">
            <input type="date" value={customFrom} max={customTo || undefined} onChange={e => setCustomFrom(e.target.value)} className="text-xs border border-gray-200 rounded-lg px-2 py-1 bg-white" />
            <span className="text-gray-400">→</span>
            <input type="date" value={customTo} min={customFrom || undefined} onChange={e => setCustomTo(e.target.value)} className="text-xs border border-gray-200 rounded-lg px-2 py-1 bg-white" />
          </label>
        )}
        {range === 'custom' && !customReady && <span className="text-xs text-amber-500">Pick both dates.</span>}
        <span className="text-gray-300">·</span>
        <label className="flex items-center gap-1 text-xs text-gray-500">
          Client
          <select value={clientGstin} onChange={e => setClientGstin(e.target.value)} className="text-xs border border-gray-200 rounded-lg px-2 py-1 bg-white max-w-[12rem]">
            <option value="">All clients</option>
            {(report?.clients ?? []).map(c => <option key={c.clientGstin} value={c.clientGstin}>{c.clientName}</option>)}
          </select>
        </label>
        {report && <span className="text-xs text-gray-400">{fmtDate(report.from)} – {fmtDate(report.to)}</span>}
      </div>

      {err && <p className="text-sm text-red-600 mb-2">{err}</p>}
      {loading && <p className="text-sm text-gray-500">Loading…</p>}

      {report && report.costGapFlags.length > 0 && (
        <p className="text-xs text-amber-600 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2 mb-3">
          ⚠ {report.costGapFlags.length} line{report.costGapFlags.length === 1 ? '' : 's'} excluded — missing price or cost master ({[...new Set(report.costGapFlags.map(f => f.sku))].join(', ')}).
        </p>
      )}

      {report && report.costWarnings.length > 0 && (
        <p className="text-xs text-sky-700 bg-sky-50 border border-sky-200 rounded-lg px-3 py-2 mb-3">
          ⓘ {report.costWarnings.length} SKU{report.costWarnings.length === 1 ? '' : 's'} show ₹0 packing cost — no packing-material BOM mapped ({[...new Set(report.costWarnings.map(f => f.sku))].join(', ')}).
        </p>
      )}

      {report && <SkuProfitChart skus={report.skus} totals={report.totals} />}

      {report && (
        <div className="border border-gray-200 rounded-lg overflow-hidden">
          <div className="grid grid-cols-[1fr_5rem_6rem_5rem_6rem_5rem] gap-2 px-3 py-2 bg-gray-50 text-[11px] font-medium text-gray-500 uppercase">
            <span>SKU</span>
            {(['units', 'revenue', 'marginPct', 'profit'] as SortKey[]).map(k => (
              <button key={k} onClick={() => sortBy(k)} className="text-right hover:text-gray-800">
                {SORT_LABELS[k]}{sortKey === k ? (sortDir === 'asc' ? ' ▲' : ' ▼') : ''}
              </button>
            ))}
            <span className="text-right">Contribution %</span>
          </div>
          {sortedSkus.map(row => (
            <div key={row.clientSku} className="border-t border-gray-100">
              <button onClick={() => toggle(row.clientSku)}
                className="w-full grid grid-cols-[1fr_5rem_6rem_5rem_6rem_5rem] gap-2 px-3 py-2 text-sm text-left hover:bg-gray-50">
                <span className="truncate">
                  {skuName(row)}
                  <span className="text-gray-400"> — {namesOf(row.clients)}</span>
                </span>
                <span className="text-right">{row.units.toLocaleString('en-IN')}</span>
                <span className="text-right">{rupees(row.revenue)}</span>
                <span className={`text-right ${row.marginPct < 0 ? 'text-red-600' : 'text-gray-700'}`}>{pct(row.marginPct)}</span>
                <span className={`text-right font-medium ${row.profit < 0 ? 'text-red-600' : 'text-green-700'}`}>{rupees(row.profit)}</span>
                <span className={`text-right ${row.profit < 0 ? 'text-red-600' : 'text-gray-700'}`}>{pct(contribution(row.profit, report.totals.profit))}</span>
              </button>
              {expanded[row.clientSku] && (
                <div className="bg-gray-50 px-3 pb-2">
                  {[...row.clients].sort((a, b) => b.profit - a.profit).map(c => (
                    <div key={c.clientGstin} className="grid grid-cols-[1fr_5rem_6rem_5rem_6rem_5rem] gap-2 py-1 text-xs text-gray-600">
                      <span className="pl-4">{c.clientName}</span>
                      <span className="text-right">{c.units.toLocaleString('en-IN')}</span>
                      <span className="text-right">{rupees(c.revenue)}</span>
                      <span className={`text-right ${c.marginPct < 0 ? 'text-red-600' : ''}`}>{pct(c.marginPct)}</span>
                      <span className={`text-right ${c.profit < 0 ? 'text-red-600' : ''}`}>{rupees(c.profit)}</span>
                      <span className={`text-right ${c.profit < 0 ? 'text-red-600' : ''}`}>{pct(contribution(c.profit, report.totals.profit))}</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          ))}
          {sortedSkus.length === 0 && <p className="px-3 py-4 text-sm text-gray-400">No priced, costed demand in this range.</p>}
          <div className="grid grid-cols-[1fr_5rem_6rem_5rem_6rem_5rem] gap-2 px-3 py-2 border-t border-gray-200 bg-gray-50 text-sm font-medium">
            <span>Total</span>
            <span className="text-right">{report.totals.units.toLocaleString('en-IN')}</span>
            <span className="text-right">{rupees(report.totals.revenue)}</span>
            <span className="text-right">{pct(report.totals.marginPct)}</span>
            <span className="text-right">{rupees(report.totals.profit)}</span>
            <span className="text-right">{pct(contribution(report.totals.profit, report.totals.profit))}</span>
          </div>
        </div>
      )}
    </div>
  )
}
