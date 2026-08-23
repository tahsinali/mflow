import { useEffect, useMemo, useState } from 'react'
import { Treemap, Tooltip, ResponsiveContainer, BarChart, Bar, XAxis, YAxis, CartesianGrid, Legend } from 'recharts'
import { fetchSkuProfit, type SkuProfitReport, type SkuProfitRow } from './api'
import { useStickyState, usePruneStaleFilter } from '../hooks/useStickyState'
import { skuName } from '../lib/skuName'
import { toCsv, downloadCsv, csvStamp, CsvButton } from '../lib/csv'

type RangeKey = 'today' | 'last7' | 'last30' | 'mtd' | 'last90' | 'custom'
const RANGE_LABELS: Record<RangeKey, string> = { today: 'Today', last7: 'Last 7 days', last30: 'Last 30 days', mtd: 'Month to date', last90: 'Last 90 days', custom: 'Custom' }
type SortKey = 'units' | 'revenue' | 'marginPct' | 'profit'
const SORT_LABELS: Record<SortKey, string> = { units: 'Units', revenue: 'Revenue', marginPct: 'Margin', profit: 'Profit' }

const rupees = (n: number) => `₹${Math.round(Number(n) || 0).toLocaleString('en-IN')}`
const pct = (n: number) => `${(Number(n) * 100).toFixed(1)}%`
const fmtDate = (s: string) => new Date(`${s}T12:00:00Z`).toLocaleDateString('en-IN', { day: '2-digit', month: 'short' })
const namesOf = (clients: { clientName: string; clientShortName?: string | null }[]) => {
  const names = clients.map(c => c.clientShortName || c.clientName)
  return names.length > 3 ? `${names.slice(0, 3).join(', ')} +${names.length - 3} more` : names.join(', ')
}
// Share of TOTAL report profit this row/client represents — negative when the total is positive but
// this line is a loss (correctly flags it as a drag), 0% when there's no profit pool to share.
const contribution = (profit: number, totalProfit: number) => (totalProfit !== 0 ? profit / totalProfit : 0)

const truncateLabel = (s: string) => (s.length > 16 ? `${s.slice(0, 14)}…` : s)
const REVENUE_COLOR = '#2563eb'
const PROFIT_COLOR = '#16a34a'

// Diverging red↔gray↔green — mirrors the red-600/green-700 already used for negative/positive
// margin everywhere else on this page, rather than introducing an unrelated hue pair.
const MARGIN_RED = '#dc2626'
const MARGIN_NEUTRAL = '#e5e7eb'
const MARGIN_GREEN = '#16a34a'
const hexToRgb = (hex: string): [number, number, number] => {
  const n = parseInt(hex.slice(1), 16)
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255]
}
const lerpColor = (a: string, b: string, t: number) => {
  const [ar, ag, ab] = hexToRgb(a), [br, bg, bb] = hexToRgb(b)
  const round = (v: number) => Math.round(v).toString(16).padStart(2, '0')
  return `#${round(ar + (br - ar) * t)}${round(ag + (bg - ag) * t)}${round(ab + (bb - ab) * t)}`
}
// Text needs to clear contrast against whichever fill it sits on — pick ink or white by luminance.
const textOn = (hex: string) => {
  const [r, g, b] = hexToRgb(hex)
  return (0.299 * r + 0.587 * g + 0.114 * b) / 255 > 0.6 ? '#1f2937' : '#ffffff'
}

function TreemapCell(props: any) {
  const { x, y, width, height, name, marginPct, colorForMargin } = props
  if (width == null || height == null) return null   // recharts renders a rootless probe pass first
  const fill = colorForMargin(marginPct)
  const showLabel = width > 54 && height > 26
  const showMargin = showLabel && height > 40
  const ink = textOn(fill)
  return (
    <g>
      <rect x={x} y={y} width={width} height={height} fill={fill} stroke="#fff" strokeWidth={2} />
      {showLabel && <text x={x + 6} y={y + 14} fontSize={10} fill={ink}>{truncateLabel(name)}</text>}
      {showMargin && <text x={x + 6} y={y + 28} fontSize={10} fontWeight={600} fill={ink}>{pct(marginPct)}</text>}
    </g>
  )
}

function TreemapTooltip({ active, payload }: any) {
  if (!active || !payload?.length) return null
  const d = payload[0].payload
  return (
    <div className="bg-white border border-gray-200 rounded-lg shadow-sm px-2.5 py-1.5 text-xs max-w-xs">
      <p className="font-medium text-gray-800 truncate">{d.name}</p>
      <p className="text-gray-500">{rupees(d.revenue)} revenue · {rupees(d.profit)} profit · {pct(d.marginPct)} margin</p>
      <p className="text-gray-400">{d.units.toLocaleString('en-IN')} units — {namesOf(d.clients)}</p>
    </div>
  )
}

type ChartView = 'revenue' | 'profit' | 'bar'
const VIEW_LABELS: Record<ChartView, string> = { revenue: 'Revenue', profit: 'Profit', bar: 'Bar' }
const VIEW_CAPTIONS: Record<ChartView, string> = {
  revenue: 'Revenue by SKU — box size = revenue, color = margin',
  profit: 'Profit contribution by SKU — box size = |profit|, color = margin (small box ≠ safe: it can mean either tiny revenue or thin margin)',
  bar: 'Revenue & profit by SKU (₹) — every SKU in this window',
}

// Chart block above the table — reads the SAME filtered report the table does (range + client), so
// it never needs its own fetch. Three views, all showing EVERY SKU (no top-N cap):
//   Revenue treemap — box area = revenue, so it answers "who's biggest in the order book".
//   Profit treemap  — box area = |profit|, so a high-revenue/thin-margin SKU shrinks down and a
//                      smaller-revenue/fat-margin one grows — answers "who's actually driving profit".
//   Bar chart       — precise per-SKU ₹ readout, horizontal so it scales by height, not width.
// Both treemaps share the same margin-based diverging color scale, so switching views re-sizes the
// same boxes rather than restyling them.
function SkuProfitChart({ skus }: { skus: SkuProfitRow[] }) {
  const [view, setView] = useStickyState('sku-profit.chartView', 'revenue')

  const [domainMin, domainMax] = useMemo(() => {
    const margins = skus.map(r => r.marginPct)
    return [Math.min(0, ...margins), Math.max(0, ...margins)]
  }, [skus])
  const colorForMargin = (v: number) => (v >= 0
    ? lerpColor(MARGIN_NEUTRAL, MARGIN_GREEN, domainMax > 0 ? Math.min(1, v / domainMax) : 0)
    : lerpColor(MARGIN_NEUTRAL, MARGIN_RED, domainMin < 0 ? Math.min(1, v / domainMin) : 0))

  const treemapData = useMemo(() => skus.map(r => ({
    name: skuName(r), size: view === 'profit' ? Math.max(Math.abs(r.profit), 0.01) : r.revenue,
    revenue: r.revenue, profit: r.profit, marginPct: r.marginPct, units: r.units, clients: r.clients,
  })), [skus, view])

  const barData = useMemo(() => [...skus].sort((a, b) => b.profit - a.profit)
    .map(r => ({ name: skuName(r), revenue: r.revenue, profit: r.profit })), [skus])
  const barHeight = Math.max(200, barData.length * 30 + 40)

  if (skus.length === 0) return null

  return (
    <div className="border border-gray-200 rounded-lg p-3 mb-3 bg-white">
      <div className="flex items-center justify-between mb-2">
        <p className="text-xs font-medium text-gray-500">{VIEW_CAPTIONS[view as ChartView]}</p>
        <div className="flex items-center gap-2">
          {view !== 'bar' && (
            <div className="flex items-center gap-1.5 text-[10px] text-gray-400">
              <span>{pct(domainMin)}</span>
              <span className="w-16 h-2 rounded-sm" style={{ background: `linear-gradient(90deg, ${MARGIN_RED}, ${MARGIN_NEUTRAL}, ${MARGIN_GREEN})` }} />
              <span>{pct(domainMax)}</span>
            </div>
          )}
          <div className="inline-flex rounded-lg border border-gray-200 overflow-hidden text-xs">
            {(['revenue', 'profit', 'bar'] as ChartView[]).map(v => (
              <button key={v} onClick={() => setView(v)}
                className={`px-2 py-1 ${view === v ? 'bg-gray-800 text-white' : 'bg-white text-gray-500 hover:bg-gray-50'}`}>
                {VIEW_LABELS[v]}
              </button>
            ))}
          </div>
        </div>
      </div>
      {view === 'bar' ? (
        <ResponsiveContainer width="100%" height={barHeight}>
          <BarChart data={barData} layout="vertical" margin={{ top: 0, right: 24, bottom: 0, left: 0 }} barGap={2} barCategoryGap="24%">
            <CartesianGrid strokeDasharray="3 3" stroke="#eee" horizontal={false} />
            <XAxis type="number" tickFormatter={rupees} tick={{ fontSize: 10, fill: '#9ca3af' }} tickLine={false} axisLine={{ stroke: '#e5e7eb' }} />
            <YAxis type="category" dataKey="name" width={168} tick={{ fontSize: 10, fill: '#6b7280' }} tickLine={false} axisLine={false}
              tickFormatter={truncateLabel} interval={0} />
            <Tooltip formatter={(v) => rupees(Number(v))} labelStyle={{ fontSize: 11 }} contentStyle={{ fontSize: 11 }} />
            <Legend wrapperStyle={{ fontSize: 11, color: '#6b7280' }} />
            <Bar dataKey="revenue" name="Revenue" fill={REVENUE_COLOR} radius={[0, 4, 4, 0]} barSize={14} />
            <Bar dataKey="profit" name="Profit" fill={PROFIT_COLOR} radius={[0, 4, 4, 0]} barSize={14} />
          </BarChart>
        </ResponsiveContainer>
      ) : (
        <ResponsiveContainer width="100%" height={360}>
          <Treemap data={treemapData} dataKey="size" aspectRatio={4 / 3} isAnimationActive={false}
            content={<TreemapCell colorForMargin={colorForMargin} />}>
            <Tooltip content={<TreemapTooltip />} />
          </Treemap>
        </ResponsiveContainer>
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

  const exportCsv = () => {
    if (!report) return
    const csv = toCsv(sortedSkus, [
      { header: 'SKU', value: r => skuName(r) },
      { header: 'Clients', value: r => r.clients.map(c => c.clientName).join('; ') },
      { header: 'Units', value: r => r.units },
      { header: 'Revenue ₹', value: r => Math.round(r.revenue) },
      { header: 'Raw cost ₹', value: r => Math.round(r.rawCost) },
      { header: 'Packing cost ₹', value: r => Math.round(r.packingCost) },
      { header: 'Margin %', value: r => Math.round(r.marginPct * 1000) / 10 },
      { header: 'Profit ₹', value: r => Math.round(r.profit) },
      { header: 'Contribution %', value: r => Math.round(contribution(r.profit, report.totals.profit) * 1000) / 10 },
    ])
    downloadCsv(`profit-opportunity-${range}-${csvStamp()}.csv`, csv)
  }

  return (
    <div className="p-4 max-w-4xl mx-auto">
      <div className="flex items-center justify-between mb-1">
        <h1 className="text-lg font-semibold">Profit Opportunity</h1>
        <div className="flex items-center gap-2">
          <CsvButton onClick={exportCsv} label="Export CSV" disabled={!report || sortedSkus.length === 0} />
          <button onClick={load} disabled={loading} className="text-xs text-gray-500 hover:text-gray-800 disabled:opacity-50">↻ Refresh</button>
        </div>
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
            {(report?.clients ?? []).map(c => <option key={c.clientGstin} value={c.clientGstin}>{c.clientShortName || c.clientName}</option>)}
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

      {report && <SkuProfitChart skus={report.skus} />}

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
                      <span className="pl-4" title={c.clientShortName ? c.clientName : undefined}>{c.clientShortName || c.clientName}</span>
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
