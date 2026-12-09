import { useEffect, useMemo, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import { Treemap, Tooltip, ResponsiveContainer, BarChart, Bar, XAxis, YAxis, CartesianGrid, Legend } from 'recharts'
import { fetchSkuProfit, type SkuProfitBasis, type SkuProfitCategory, type SkuProfitReport, type SkuProfitRow } from './api'
import { useStickyState } from '../hooks/useStickyState'
import { skuName, skuWithCode } from '../lib/skuName'
import CopyList from '../lib/CopyList'
import { toCsv, downloadCsv, csvStamp, CsvButton } from '../lib/csv'

type RangeKey = 'today' | 'last7' | 'last30' | 'mtd' | 'last90' | 'custom'
const RANGE_LABELS: Record<RangeKey, string> = { today: 'Today', last7: 'Last 7 days', last30: 'Last 30 days', mtd: 'Month to date', last90: 'Last 90 days', custom: 'Custom' }
type SortKey = 'units' | 'revenue' | 'marginPct' | 'profit'
const SORT_LABELS: Record<SortKey, string> = { units: 'Units', revenue: 'Revenue', marginPct: 'Margin', profit: 'Profit' }

const BASIS_LABELS: Record<SkuProfitBasis, string> = { dispatched: 'Dispatched', ordered: 'Ordered' }
// Full class strings, so Tailwind's scanner can see them. Dispatched has the extra Shipped % column.
const GRID: Record<SkuProfitBasis, string> = {
  ordered: 'grid-cols-[1fr_5rem_6rem_5rem_6rem_5rem]',
  dispatched: 'grid-cols-[1fr_5rem_6rem_5rem_6rem_5rem_4.5rem]',
}
const SHIPPED_APPROX = 'Approximate: shipped is dated by dispatch date, ordered by the PO\'s dispatch target date, so a shipment can belong to an order outside this window.'
// The ~ is deliberate: the figure compares two differently dated sets, so it must not read as exact.
const shippedLabel = (v: number | null | undefined) => (v == null ? '—' : `~${Math.round(v * 100)}%`)

// Warnings name the product; the SKU code shows only when nothing names it.
const flagName = (f: { sku: string; productLabel?: string; packSizeGrams?: number }) => skuWithCode({ productLabel: f.productLabel, clientSku: f.sku, packSizeGrams: f.packSizeGrams })
// What the excluded lines are missing, in words, for the reasons present (unconfirmed SKUs get their own message).
const gapReasonText = (flags: { reason: string }[]) => {
  const has = (r: string) => flags.some(f => f.reason === r)
  const parts = [has('unpriced') && 'no selling price', has('uncosted') && 'no raw-material cost', has('zero_raw_cost') && 'raw material priced at ₹0'].filter(Boolean)
  return parts.length ? parts.join(' or ') : 'missing price or cost'
}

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
  const { x, y, width, height, name, marginPct, contributionPct, colorForMargin } = props
  if (width == null || height == null) return null   // recharts renders a rootless probe pass first
  const fill = colorForMargin(marginPct)
  const showLabel = width > 54 && height > 26
  const showContribution = showLabel && height > 40
  const ink = textOn(fill)
  return (
    <g>
      <rect x={x} y={y} width={width} height={height} fill={fill} stroke="#fff" strokeWidth={2} />
      {showLabel && <text x={x + 6} y={y + 14} fontSize={10} fill={ink}>{truncateLabel(name)}</text>}
      {showContribution && <text x={x + 6} y={y + 28} fontSize={10} fontWeight={600} fill={ink}>{pct(contributionPct)}</text>}
    </g>
  )
}

function TreemapTooltip({ active, payload }: any) {
  if (!active || !payload?.length) return null
  const d = payload[0].payload
  return (
    <div className="bg-surface-solid border border-line rounded-lg shadow-sm px-2.5 py-1.5 text-xs max-w-xs">
      <p className="font-medium text-ink truncate">{d.name}</p>
      <p className="text-ink-soft">{rupees(d.revenue)} revenue · {rupees(d.profit)} profit · {pct(d.marginPct)} margin · {pct(d.contributionPct)} of profit</p>
      <p className="text-ink-faint">{d.units.toLocaleString('en-IN')} units — {d.clients ? namesOf(d.clients) : `${d.skuCount} SKU${d.skuCount === 1 ? '' : 's'}`}</p>
    </div>
  )
}

type ChartView = 'revenue' | 'profit' | 'category' | 'bar'
const VIEW_LABELS: Record<ChartView, string> = { revenue: 'Revenue', profit: 'Profit', category: 'Category', bar: 'Bar' }
const VIEW_CAPTIONS: Record<ChartView, string> = {
  revenue: 'Revenue by SKU — box size = revenue, color = margin, label = share of total profit',
  profit: 'Profit contribution by SKU — box size = |profit|, color = margin, label = share of total profit (small box ≠ safe: it can mean either tiny revenue or thin margin)',
  category: 'Profit contribution by category — box size = |profit|, color = margin, label = share of total profit',
  bar: 'Revenue & profit by SKU (₹) — every SKU in this window',
}

// Chart block above the table — reads the SAME filtered report the table does (range + client), so
// it never needs its own fetch. Three views, all showing EVERY SKU (no top-N cap):
//   Revenue treemap — box area = revenue, so it answers "who's biggest in this window".
//   Profit treemap  — box area = |profit|, so a high-revenue/thin-margin SKU shrinks down and a
//                      smaller-revenue/fat-margin one grows — answers "who's actually driving profit".
//   Bar chart       — precise per-SKU ₹ readout, horizontal so it scales by height, not width.
// Both treemaps share the same margin-based diverging color scale, so switching views re-sizes the
// same boxes rather than restyling them.
//   Category treemap — the profit treemap rolled up to Task Planner families.
function SkuProfitChart({ skus, categories, totalProfit }: { skus: SkuProfitRow[]; categories: SkuProfitCategory[]; totalProfit: number }) {
  const [view, setView] = useStickyState('sku-profit.chartView', 'revenue')

  // The color scale spans whatever is on screen, so a category's margin is read against other categories.
  const [domainMin, domainMax] = useMemo(() => {
    const margins = (view === 'category' ? categories : skus).map(r => r.marginPct)
    return [Math.min(0, ...margins), Math.max(0, ...margins)]
  }, [skus, categories, view])
  const colorForMargin = (v: number) => (v >= 0
    ? lerpColor(MARGIN_NEUTRAL, MARGIN_GREEN, domainMax > 0 ? Math.min(1, v / domainMax) : 0)
    : lerpColor(MARGIN_NEUTRAL, MARGIN_RED, domainMin < 0 ? Math.min(1, v / domainMin) : 0))

  const treemapData = useMemo(() => view === 'category' ? categories.map(c => ({
    name: c.category, size: Math.max(Math.abs(c.profit), 0.01),
    revenue: c.revenue, profit: c.profit, marginPct: c.marginPct, contributionPct: contribution(c.profit, totalProfit), units: c.units, skuCount: c.skuCount,
  })) : skus.map(r => ({
    name: skuName(r), size: view === 'profit' ? Math.max(Math.abs(r.profit), 0.01) : r.revenue,
    revenue: r.revenue, profit: r.profit, marginPct: r.marginPct, contributionPct: contribution(r.profit, totalProfit), units: r.units, clients: r.clients,
  })), [skus, categories, view, totalProfit])

  const barData = useMemo(() => [...skus].sort((a, b) => b.profit - a.profit)
    .map(r => ({ name: skuName(r), revenue: r.revenue, profit: r.profit })), [skus])
  const barHeight = Math.max(200, barData.length * 30 + 40)

  if (skus.length === 0) return null

  return (
    <div className="border border-line rounded-lg p-3 mb-3 bg-surface">
      <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
        <p className="text-xs font-medium text-ink-soft min-w-[12rem] flex-1">{VIEW_CAPTIONS[view as ChartView]}</p>
        <div className="flex flex-wrap items-center gap-2">
          {view !== 'bar' && (
            <div className="flex items-center gap-1.5 text-[10px] text-ink-faint">
              <span>{pct(domainMin)}</span>
              <span className="w-16 h-2 rounded-sm" style={{ background: `linear-gradient(90deg, ${MARGIN_RED}, ${MARGIN_NEUTRAL}, ${MARGIN_GREEN})` }} />
              <span>{pct(domainMax)}</span>
            </div>
          )}
          <div className="inline-flex rounded-lg border border-line overflow-hidden text-xs">
            {(['revenue', 'profit', 'category', 'bar'] as ChartView[]).map(v => (
              <button key={v} onClick={() => setView(v)}
                className={`px-2 py-1 ${view === v ? 'bg-ink text-canvas' : 'bg-surface text-ink-soft hover:bg-surface-alt'}`}>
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

// Client filter: a dropdown of checkboxes so several clients can be combined. Nothing ticked = all clients.
function ClientPicker({ clients, selected, onChange }: {
  clients: { clientGstin: string; clientName: string; clientShortName: string | null }[]
  selected: string[]; onChange: (next: string[]) => void
}) {
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!open) return
    const close = (e: MouseEvent) => { if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false) }
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false) }
    document.addEventListener('mousedown', close); document.addEventListener('keydown', esc)
    return () => { document.removeEventListener('mousedown', close); document.removeEventListener('keydown', esc) }
  }, [open])
  const nameOf = (c: { clientName: string; clientShortName: string | null }) => c.clientShortName || c.clientName
  const pickable = clients.filter(c => c.clientGstin)
  const label = selected.length === 0 ? 'All clients'
    : selected.length === 1 ? (() => { const c = pickable.find(x => x.clientGstin === selected[0]); return c ? nameOf(c) : '1 client' })()
    : `${selected.length} clients`
  const toggle = (g: string) => onChange(selected.includes(g) ? selected.filter(x => x !== g) : [...selected, g])
  return (
    <div ref={ref} className="relative">
      <button type="button" onClick={() => setOpen(o => !o)} aria-expanded={open}
        className="text-xs border border-line rounded-lg px-2 py-1 bg-surface max-w-[12rem] truncate text-left text-ink">
        {label} <span className="text-ink-faint">▾</span>
      </button>
      {open && (
        <div className="absolute z-20 mt-1 left-0 min-w-[14rem] max-h-72 overflow-y-auto border border-line rounded-lg bg-surface-solid shadow-lg py-1">
          <label className="flex items-center gap-2 px-3 py-1.5 text-xs text-ink hover:bg-line-soft cursor-pointer border-b border-line-soft">
            <input type="checkbox" checked={selected.length === 0} onChange={() => onChange([])} />
            All clients
          </label>
          {pickable.map(c => (
            <label key={c.clientGstin} title={c.clientShortName ? c.clientName : undefined}
              className="flex items-center gap-2 px-3 py-1.5 text-xs text-ink hover:bg-line-soft cursor-pointer">
              <input type="checkbox" checked={selected.includes(c.clientGstin)} onChange={() => toggle(c.clientGstin)} />
              {nameOf(c)}
            </label>
          ))}
          {pickable.length === 0 && <p className="px-3 py-1.5 text-xs text-ink-faint">No clients in this window.</p>}
        </div>
      )}
    </div>
  )
}

export default function SkuProfitPage() {
  const [range, setRange] = useStickyState('sku-profit.range', 'last7')
  const [customFrom, setCustomFrom] = useStickyState('sku-profit.from', '')
  const [customTo, setCustomTo] = useStickyState('sku-profit.to', '')
  // Comma-separated GSTINs; empty = all clients.
  const [clientGstin, setClientGstin] = useStickyState('sku-profit.client', '')
  const selectedClients = useMemo(() => clientGstin.split(',').filter(Boolean), [clientGstin])
  const [basisRaw, setBasis] = useStickyState('sku-profit.basis', 'dispatched')
  const basis: SkuProfitBasis = basisRaw === 'ordered' ? 'ordered' : 'dispatched'
  const [report, setReport] = useState<SkuProfitReport | null>(null)
  const unconfirmedFlags = useMemo(() => (report?.costGapFlags ?? []).filter(f => f.reason === 'unconfirmed_mapping'), [report])
  const otherFlags = useMemo(() => (report?.costGapFlags ?? []).filter(f => f.reason !== 'unconfirmed_mapping'), [report])
  const [err, setErr] = useState('')
  const [loading, setLoading] = useState(true)
  const [sortKey, setSortKey] = useState<SortKey>('profit')
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('desc')
  const [expanded, setExpanded] = useState<Record<string, boolean>>({})
  const customReady = range !== 'custom' || (!!customFrom && !!customTo)
  // Layout and notes follow the report on screen, not the toggle, so a table is never labelled with the
  // basis still loading. The latest request wins, so a slow response can't overwrite a newer toggle.
  const view: SkuProfitBasis = report?.basis ?? basis
  const showShipped = view === 'dispatched'
  const latestLoad = useRef(0)

  const load = async () => {
    const thisLoad = ++latestLoad.current
    setLoading(true); setErr('')
    try {
      const r = await fetchSkuProfit(range, range === 'custom' ? customFrom : undefined, range === 'custom' ? customTo : undefined, clientGstin || undefined, basis)
      if (thisLoad === latestLoad.current) setReport(r)
    } catch (e: any) {
      if (thisLoad === latestLoad.current) setErr(/403|forbidden/i.test(e.message) ? 'Visible to the plant manager / accountant only.' : 'Failed to load.')
    } finally { if (thisLoad === latestLoad.current) setLoading(false) }
  }
  useEffect(() => { if (customReady) load() }, [range, customFrom, customTo, clientGstin, basis])   // eslint-disable-line react-hooks/exhaustive-deps
  // Drop restored picks that no longer exist in this window (never prune against an empty list — a failed fetch looks the same).
  useEffect(() => {
    const valid = (report?.clients ?? []).map(c => c.clientGstin)
    if (loading || valid.length === 0 || selectedClients.length === 0) return
    const kept = selectedClients.filter(g => valid.includes(g))
    if (kept.length !== selectedClients.length) setClientGstin(kept.join(','))
  }, [loading, report, clientGstin])   // eslint-disable-line react-hooks/exhaustive-deps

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
      { header: 'SKU codes', value: r => (r.clientSkus ?? [r.clientSku]).join('; ') },
      { header: 'Clients', value: r => r.clients.map(c => c.clientName).join('; ') },
      { header: 'Units', value: r => r.units },
      { header: 'Revenue ₹', value: r => Math.round(r.revenue) },
      { header: 'Raw cost ₹', value: r => Math.round(r.rawCost) },
      { header: 'Packing cost ₹', value: r => Math.round(r.packingCost) },
      { header: 'Margin %', value: r => Math.round(r.marginPct * 1000) / 10 },
      { header: 'Profit ₹', value: r => Math.round(r.profit) },
      { header: 'Contribution %', value: r => Math.round(contribution(r.profit, report.totals.profit) * 1000) / 10 },
      ...(showShipped ? [
        { header: 'Ordered units', value: (r: SkuProfitRow) => r.orderedUnits ?? 0 },
        { header: 'Shipped units', value: (r: SkuProfitRow) => r.shippedUnits ?? 0 },
        { header: 'Shipped % (approx)', value: (r: SkuProfitRow) => (r.shippedPct == null ? '' : Math.round(r.shippedPct * 100)) },
      ] : []),
    ])
    downloadCsv(`profit-opportunity-${view}-${range}-${csvStamp()}.csv`, csv)
  }

  return (
    <div className="p-4 max-w-5xl mx-auto">
      <div className="flex items-center justify-between mb-1">
        <h1 className="text-lg font-semibold">Profit Contribution</h1>
        <div className="flex items-center gap-2">
          <CsvButton onClick={exportCsv} label="Export CSV" disabled={!report || sortedSkus.length === 0} />
          <button onClick={load} disabled={loading} className="text-xs text-ink-soft hover:text-ink disabled:opacity-50">↻ Refresh</button>
        </div>
      </div>
      <p className="text-xs text-ink-faint mb-3">
        {view === 'dispatched'
          ? 'Profit ₹ each SKU made on what shipped in this window, by dispatch date (units shipped × invoiced price − raw material − packing). Use this to decide what to drop or promote.'
          : 'Profit ₹ each SKU represents from client orders with a dispatch target in this window (revenue − raw material − packing) — order-book demand, not yet-dispatched actuals. Use this to decide what to drop or promote.'}
      </p>

      <div className="flex items-center gap-2 flex-wrap mb-3">
        <div role="group" aria-label="Report basis" className="inline-flex rounded-lg border border-line overflow-hidden text-xs">
          {(['dispatched', 'ordered'] as SkuProfitBasis[]).map(b => (
            <button key={b} onClick={() => setBasis(b)} aria-pressed={basis === b}
              className={`px-2 py-1 ${basis === b ? 'bg-ink text-canvas' : 'bg-surface text-ink-soft hover:bg-surface-alt'}`}>
              {BASIS_LABELS[b]}
            </button>
          ))}
        </div>
        <span className="text-ink-faint">·</span>
        <label className="flex items-center gap-1 text-xs text-ink-soft">
          Range
          <select value={range} onChange={e => setRange(e.target.value)} className="text-xs border border-line rounded-lg px-2 py-1 bg-surface">
            {(Object.keys(RANGE_LABELS) as RangeKey[]).map(k => <option key={k} value={k}>{RANGE_LABELS[k]}</option>)}
          </select>
        </label>
        {range === 'custom' && (
          <label className="flex items-center gap-1 text-xs text-ink-soft">
            <input type="date" value={customFrom} max={customTo || undefined} onChange={e => setCustomFrom(e.target.value)} className="text-xs border border-line rounded-lg px-2 py-1 bg-surface" />
            <span className="text-ink-faint">→</span>
            <input type="date" value={customTo} min={customFrom || undefined} onChange={e => setCustomTo(e.target.value)} className="text-xs border border-line rounded-lg px-2 py-1 bg-surface" />
          </label>
        )}
        {range === 'custom' && !customReady && <span className="text-xs text-warn">Pick both dates.</span>}
        <span className="text-ink-faint">·</span>
        <div className="flex items-center gap-1 text-xs text-ink-soft">
          Client
          <ClientPicker clients={report?.clients ?? []} selected={selectedClients} onChange={next => setClientGstin(next.join(','))} />
        </div>
        {report && <span className="text-xs text-ink-faint">{fmtDate(report.from)} – {fmtDate(report.to)}</span>}
      </div>

      {err && <p className="text-sm text-bad mb-2">{err}</p>}
      {loading && !report && <p className="text-sm text-ink-soft">Loading…</p>}

      {/* While a new range/client/basis loads, the previous figures stay on screen; fade them and say so, so
          nobody reads the old numbers as the new ones. */}
      <div className="relative" aria-busy={loading}>
      {loading && report && (
        <div className="sticky top-2 z-10 flex justify-center h-0 overflow-visible pointer-events-none">
          <span role="status" className="inline-flex items-center gap-2 h-fit rounded-full border border-line bg-surface px-3 py-1 text-xs font-medium text-ink shadow-sm">
            <span className="w-3 h-3 rounded-full border-2 border-ink-faint border-t-ink animate-spin" aria-hidden />
            Updating… figures below are the previous ones
          </span>
        </div>
      )}
      <div className={loading && report ? 'opacity-40 pointer-events-none transition-opacity' : 'transition-opacity'}>

      {report && showShipped && (
        <p className="text-xs text-ink-soft bg-surface-alt border border-line rounded-lg px-3 py-2 mb-3">
          Won't tie to the MIS, which is GRN-basis: the MIS books accepted units once a GRN arrives, while this counts everything dispatched in the window. Shipped % is approximate: shipped is dated by dispatch date and ordered by the PO's dispatch target date, so it can pass 100%. It counts all shipped units, including lines excluded from profit below.
        </p>
      )}

      {report && unconfirmedFlags.length > 0 && (
        <p className="text-xs text-warn bg-warn-soft border border-warn rounded-lg px-3 py-2 mb-3">
          ⚠ {unconfirmedFlags.length} line{unconfirmedFlags.length === 1 ? '' : 's'} excluded — the SKU isn't confirmed yet, so its recipe can't be costed ({[...new Set(unconfirmedFlags.map(flagName))].join(', ')}).
          Confirm {unconfirmedFlags.length === 1 ? 'it' : 'them'} in <Link to="/finished-goods/config" className="underline font-semibold">Finished Goods → Config</Link>.
          <CopyList items={[...new Set(unconfirmedFlags.map(flagName))]} label="Copy products" what="products" />
        </p>
      )}

      {report && otherFlags.length > 0 && (
        <p className="text-xs text-warn bg-warn-soft border border-warn rounded-lg px-3 py-2 mb-3">
          ⚠ {otherFlags.length} line{otherFlags.length === 1 ? '' : 's'} excluded — {gapReasonText(otherFlags)} ({[...new Set(otherFlags.map(flagName))].join(', ')}).
          <CopyList items={[...new Set(otherFlags.map(flagName))]} label="Copy products" what="products" />
        </p>
      )}

      {report && report.costWarnings.length > 0 && (
        <p className="text-xs text-accent bg-accent-soft border border-accent rounded-lg px-3 py-2 mb-3">
          ⓘ {report.costWarnings.length} SKU{report.costWarnings.length === 1 ? '' : 's'} show ₹0 packing cost — no packing-material BOM mapped ({[...new Set(report.costWarnings.map(flagName))].join(', ')}).
          <CopyList items={[...new Set(report.costWarnings.map(flagName))]} label="Copy products" what="products" />
        </p>
      )}

      {report && !!report.orderedNotShipped?.length && (
        <p className="text-xs text-ink-soft bg-surface-alt border border-line rounded-lg px-3 py-2 mb-3">
          {report.orderedNotShipped.length} SKU{report.orderedNotShipped.length === 1 ? ' was' : 's were'} ordered in this window with nothing shipped, so {report.orderedNotShipped.length === 1 ? 'it has' : 'they have'} no row below but count in the total Shipped %: {report.orderedNotShipped.map(s => `${skuWithCode(s)}: ${s.orderedUnits.toLocaleString('en-IN')} units`).join(', ')}.
          <CopyList items={report.orderedNotShipped.map(s => skuWithCode(s))} label="Copy products" what="products" />
        </p>
      )}

      {report && <SkuProfitChart skus={report.skus} categories={report.categories ?? []} totalProfit={report.totals.profit} />}

      {report && (
        <div className="border border-line rounded-lg overflow-hidden">
          <div className={`grid ${GRID[view]} gap-2 px-3 py-2 bg-surface-alt text-[11px] font-medium text-ink-soft uppercase`}>
            <span>SKU</span>
            {(['units', 'revenue', 'marginPct', 'profit'] as SortKey[]).map(k => (
              <button key={k} onClick={() => sortBy(k)} className="text-right hover:text-ink">
                {SORT_LABELS[k]}{sortKey === k ? (sortDir === 'asc' ? ' ▲' : ' ▼') : ''}
              </button>
            ))}
            <span className="text-right">Contribution %</span>
            {showShipped && <span className="text-right" title={SHIPPED_APPROX}>Shipped %</span>}
          </div>
          {sortedSkus.map(row => (
            <div key={row.clientSku} className="border-t border-line-soft">
              <button onClick={() => toggle(row.clientSku)}
                className={`w-full grid ${GRID[view]} gap-2 px-3 py-2 text-sm text-left hover:bg-surface-alt`}>
                <span className="truncate">
                  {skuName(row)}
                  {row.clientSkus?.length > 1 && <span className="text-ink-faint" title={`Combined SKU codes: ${row.clientSkus.join(', ')}`}> ({row.clientSkus.length} SKU codes)</span>}
                  <span className="text-ink-faint"> — {namesOf(row.clients)}</span>
                </span>
                <span className="text-right">{row.units.toLocaleString('en-IN')}</span>
                <span className="text-right">{rupees(row.revenue)}</span>
                <span className={`text-right ${row.marginPct < 0 ? 'text-bad' : 'text-ink-soft'}`}>{pct(row.marginPct)}</span>
                <span className={`text-right font-medium ${row.profit < 0 ? 'text-bad' : 'text-good'}`}>{rupees(row.profit)}</span>
                <span className={`text-right ${row.profit < 0 ? 'text-bad' : 'text-ink-soft'}`}>{pct(contribution(row.profit, report.totals.profit))}</span>
                {showShipped && <span className="text-right text-ink-soft" title={SHIPPED_APPROX}>{shippedLabel(row.shippedPct)}</span>}
              </button>
              {expanded[row.clientSku] && (
                <div className="bg-surface-alt px-3 pb-2">
                  {[...row.clients].sort((a, b) => b.profit - a.profit).map(c => (
                    <div key={c.clientGstin} className={`grid ${GRID[view]} gap-2 py-1 text-xs text-ink-soft`}>
                      <span className="pl-4" title={c.clientShortName ? c.clientName : undefined}>{c.clientShortName || c.clientName}</span>
                      <span className="text-right">{c.units.toLocaleString('en-IN')}</span>
                      <span className="text-right">{rupees(c.revenue)}</span>
                      <span className={`text-right ${c.marginPct < 0 ? 'text-bad' : ''}`}>{pct(c.marginPct)}</span>
                      <span className={`text-right ${c.profit < 0 ? 'text-bad' : ''}`}>{rupees(c.profit)}</span>
                      <span className={`text-right ${c.profit < 0 ? 'text-bad' : ''}`}>{pct(contribution(c.profit, report.totals.profit))}</span>
                      {showShipped && <span className="text-right" title={SHIPPED_APPROX}>{shippedLabel(c.shippedPct)}</span>}
                    </div>
                  ))}
                </div>
              )}
            </div>
          ))}
          {sortedSkus.length === 0 && <p className="px-3 py-4 text-sm text-ink-faint">{view === 'dispatched' ? 'No priced, costed dispatches in this range.' : 'No priced, costed demand in this range.'}</p>}
          <div className={`grid ${GRID[view]} gap-2 px-3 py-2 border-t border-line bg-surface-alt text-sm font-medium`}>
            <span>Total</span>
            <span className="text-right">{report.totals.units.toLocaleString('en-IN')}</span>
            <span className="text-right">{rupees(report.totals.revenue)}</span>
            <span className="text-right">{pct(report.totals.marginPct)}</span>
            <span className="text-right">{rupees(report.totals.profit)}</span>
            <span className="text-right">{pct(contribution(report.totals.profit, report.totals.profit))}</span>
            {showShipped && <span className="text-right" title={SHIPPED_APPROX}>{shippedLabel(report.totals.shippedPct)}</span>}
          </div>
        </div>
      )}
      </div>
      </div>
    </div>
  )
}
