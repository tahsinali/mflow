import { useCallback, useEffect, useMemo, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { apiGet } from '../api/client'
import { useAuth } from '../auth/AuthContext'
import { ChartCard } from './poCharts'

interface ListLine { clientSku: string; productLabel?: string; shortLabel?: string | null; grainVariety?: string | null; qty: number; unitPrice?: number | null; packSizeGrams?: number | null }
interface ListPo {
  _id: string; poNumber?: string; clientName?: string; status: string
  poFiles?: { poNumber: string | null; fileUrl: string | null; removed: boolean }[]   // each member PO's PDF, kept 30 days
  dispatchTargetDate?: string | null; poExpiryDate?: string | null; createdAt?: string
  lineCount: number; totalUnits: number; totalRevenue: number | null; lines: ListLine[]
}

type StatusGroup = 'active' | 'expired' | 'completed' | 'all'
const STATUS_OPTS: { v: StatusGroup; label: string }[] = [
  { v: 'active', label: 'Active' }, { v: 'expired', label: 'Expired' },
  { v: 'completed', label: 'Completed' }, { v: 'all', label: 'All' },
]
const STATUS_CLS: Record<string, string> = {
  buffering: 'bg-accent-soft text-accent',
  review: 'bg-accent-soft text-accent', created: 'bg-good-soft text-good',
  expired: 'bg-bad-soft text-bad', completed: 'bg-line text-ink-soft',
}
const dateVal = (d?: string | null) => (d ? d.slice(0, 10) : '—')
// IST calendar date (YYYY-MM-DD), `days` from today — the mill's day, not UTC's.
const istISO = (days = 0) => new Date(Date.now() + days * 86_400_000).toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' })
const todayISO = () => istISO()
// Default view: everything due out the door from today onward (no end date), across every client.
const DEFAULT_STATUS: StatusGroup = 'active'
const defaultFrom = () => istISO()
const defaultTo = () => ''
// Expired = still open (review/created) but past its expiry date. Derived from the date, not a status:
// expiry doesn't close a PO, so it stays fully workable — extend the date or close it by hand.
const isExpired = (po: { status: string; poExpiryDate?: string | null }) =>
  (po.status === 'created' || po.status === 'review') && !!po.poExpiryDate && po.poExpiryDate.slice(0, 10) < todayISO()
// Created stamp in IST, e.g. "26 Jun 2026, 1:20 pm" — when the PO entered the system.
const createdVal = (d?: string | null) => {
  if (!d) return null
  const t = new Date(d)
  if (isNaN(t.getTime())) return null
  return t.toLocaleString('en-IN', {
    timeZone: 'Asia/Kolkata', day: '2-digit', month: '2-digit', year: 'numeric', hour: 'numeric', minute: '2-digit', hour12: true,
  })
}
const inr = (n: number) => '₹' + Math.round(n).toLocaleString('en-IN')

export default function PoListPage() {
  const nav = useNavigate()
  const { user } = useAuth()
  // ₹ is plant_manager-only; the backend already sends prices as null for everyone else, this just
  // drops the ₹ tile/chart/row text instead of showing ₹0.
  const showMoney = !!user?.roles.includes('plant_manager')
  // The drill-down (GET /po/:id) is manager-only, so a supervisor's rows are not links.
  const canOpen = !!user && (['plant_manager', 'ops_manager', 'quality_manager'] as const).some(r => user.roles.includes(r))
  const [clients, setClients] = useState<string[]>([])
  const [client, setClient] = useState('')
  const [from, setFrom] = useState(defaultFrom)
  const [to, setTo] = useState(defaultTo)
  const [status, setStatus] = useState<StatusGroup>(DEFAULT_STATUS)
  const [pos, setPos] = useState<ListPo[]>([])
  const [err, setErr] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)

  useEffect(() => { apiGet<string[]>('/po/clients').then(setClients).catch(() => {}) }, [])

  const load = useCallback(() => {
    const qs = new URLSearchParams({ status })
    if (client) qs.set('client', client)
    if (from) qs.set('from', from)
    if (to) qs.set('to', to)
    setLoading(true); setErr(null)
    return apiGet<ListPo[]>(`/po/list?${qs.toString()}`)
      .then(setPos)
      .catch(() => setErr("Couldn't load Sales Orders — check the backend connection."))
      .finally(() => setLoading(false))
  }, [client, from, to, status])
  useEffect(() => { load() }, [load])

  // Consolidate every line across the filtered POs by raw client SKU.
  const { unitsData, revenueData, weightData, totalUnits, totalRevenue, totalWeightKg, unpricedUnits, unweighedUnits } = useMemo(() => {
    const agg = new Map<string, { name: string; units: number; revenue: number; priced: number; weightKg: number; weighed: number }>()
    for (const po of pos) for (const l of po.lines) {
      const e = agg.get(l.clientSku) ?? { name: l.shortLabel?.trim() || l.productLabel?.trim() || l.clientSku, units: 0, revenue: 0, priced: 0, weightKg: 0, weighed: 0 }
      e.units += l.qty || 0
      if (typeof l.unitPrice === 'number') { e.revenue += (l.qty || 0) * l.unitPrice; e.priced += l.qty || 0 }
      // packSizeGrams is grams per unit (chilli 100 g, atta 5000 g) → ÷1000 for kg. Always.
      if (typeof l.packSizeGrams === 'number' && l.packSizeGrams > 0) { e.weightKg += ((l.qty || 0) * l.packSizeGrams) / 1000; e.weighed += l.qty || 0 }
      agg.set(l.clientSku, e)
    }
    const rows = [...agg.values()]
    return {
      unitsData: rows.filter(r => r.units > 0).map(r => ({ name: r.name, value: r.units })).sort((a, b) => b.value - a.value),
      revenueData: rows.filter(r => r.revenue > 0).map(r => ({ name: r.name, value: Math.round(r.revenue) })).sort((a, b) => b.value - a.value),
      weightData: rows.filter(r => r.weightKg > 0).map(r => ({ name: r.name, value: Math.round(r.weightKg * 10) / 10 })).sort((a, b) => b.value - a.value),
      totalUnits: rows.reduce((s, r) => s + r.units, 0),
      totalRevenue: rows.reduce((s, r) => s + r.revenue, 0),
      totalWeightKg: rows.reduce((s, r) => s + r.weightKg, 0),
      unpricedUnits: rows.reduce((s, r) => s + (r.units - r.priced), 0),
      unweighedUnits: rows.reduce((s, r) => s + (r.units - r.weighed), 0),
    }
  }, [pos])

  const sel = 'border border-line rounded px-2 py-1.5 text-sm bg-surface'

  return (
    <div className="min-h-screen bg-surface-alt p-4 max-w-3xl mx-auto space-y-3">
      <div className="flex justify-between items-baseline">
        <h1 className="font-semibold text-ink">Sales Orders</h1>
      </div>

      {/* Filters */}
      <div className="bg-surface rounded-lg p-3 shadow-sm grid grid-cols-2 sm:grid-cols-4 gap-2">
        <label className="text-xs font-medium text-ink-soft">Client
          <select className={`${sel} w-full mt-0.5`} value={client} onChange={e => setClient(e.target.value)}>
            <option value="">All clients</option>
            {clients.map(c => <option key={c} value={c}>{c}</option>)}
          </select></label>
        <label className="text-xs font-medium text-ink-soft">Status
          <select className={`${sel} w-full mt-0.5`} value={status} onChange={e => setStatus(e.target.value as StatusGroup)}>
            {STATUS_OPTS.map(o => <option key={o.v} value={o.v}>{o.label}</option>)}
          </select></label>
        <label className="text-xs font-medium text-ink-soft">Dispatch from
          <input type="date" className={`${sel} w-full mt-0.5`} value={from} onChange={e => setFrom(e.target.value)} /></label>
        <label className="text-xs font-medium text-ink-soft">Dispatch to
          <input type="date" className={`${sel} w-full mt-0.5`} value={to} onChange={e => setTo(e.target.value)} /></label>
        {(client || from !== defaultFrom() || to !== defaultTo() || status !== DEFAULT_STATUS) && (
          <button onClick={() => { setClient(''); setFrom(defaultFrom()); setTo(defaultTo()); setStatus(DEFAULT_STATUS) }}
            className="col-span-2 sm:col-span-4 text-xs text-ink-soft text-left">Reset filters</button>
        )}
      </div>

      {err && <p className="text-xs text-bad">{err}</p>}

      {/* Summary */}
      <div className="bg-surface rounded-lg p-3 shadow-sm flex justify-around text-center">
        <div><p className="text-lg font-semibold text-ink">{pos.length}</p><p className="text-[11px] text-ink-faint">Sales Orders</p></div>
        <div><p className="text-lg font-semibold text-ink">{totalUnits.toLocaleString('en-IN')}</p><p className="text-[11px] text-ink-faint">units</p></div>
        <div><p className="text-lg font-semibold text-ink">{Math.round(totalWeightKg).toLocaleString('en-IN')}</p><p className="text-[11px] text-ink-faint">kg</p></div>
        {showMoney && <div><p className="text-lg font-semibold text-ink">{inr(totalRevenue)}</p><p className="text-[11px] text-ink-faint">value</p></div>}
      </div>

      {/* Charts */}
      {pos.length > 0 && (
        <div className="grid grid-cols-1 gap-3 [&>*]:min-w-0">
          <ChartCard title="By units (SKU mix)" data={unitsData} fmt={v => `${v.toLocaleString('en-IN')} units`} />
          {showMoney && <ChartCard title="By selling value" data={revenueData} fmt={v => inr(v)}
            footer={unpricedUnits > 0 ? `${unpricedUnits.toLocaleString('en-IN')} units have no price — excluded` : undefined} />}
          <ChartCard title="By weight (kg)" data={weightData} fmt={v => `${v.toLocaleString('en-IN')} kg`}
            footer={unweighedUnits > 0 ? `${unweighedUnits.toLocaleString('en-IN')} units have no pack size — excluded` : undefined} />
        </div>
      )}

      {/* PO list */}
      {loading && pos.length === 0 && <p className="text-sm text-ink-faint">Loading Sales Orders…</p>}
      {!loading && pos.length === 0 && <p className="text-sm text-ink-faint">No Sales Orders match these filters.</p>}
      <div className="space-y-2">
        {pos.map(po => (
          <div key={po._id} className="bg-surface rounded-lg shadow-sm overflow-hidden">
          <button onClick={canOpen ? () => nav(`/po/review/${po._id}?from=analyzer`) : undefined}
            disabled={!canOpen}
            className={`w-full p-3 text-left ${canOpen ? 'hover:bg-surface-alt' : 'cursor-default'}`}>
            <div className="flex justify-between items-baseline gap-2">
              <span className="text-sm font-medium text-ink truncate">{po.poNumber || '(no PO#)'}</span>
              <span className="shrink-0 flex items-center gap-1">
                {isExpired(po) && <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-warn-soft text-warn">EXPIRED</span>}
                <span className={`text-[10px] font-bold px-2 py-0.5 rounded-full ${STATUS_CLS[po.status] ?? 'bg-surface-alt text-ink-soft'}`}>{po.status.toUpperCase()}</span>
              </span>
            </div>
            <p className="text-xs text-ink-faint">{po.clientName} · dispatch {dateVal(po.dispatchTargetDate)}</p>
            <p className="text-[11px] text-ink-faint mt-0.5">{po.lineCount} SKUs · {po.totalUnits.toLocaleString('en-IN')} units{showMoney && po.totalRevenue != null ? ` · ${inr(po.totalRevenue)}` : ''}</p>
            {createdVal(po.createdAt) && <p className="text-[11px] text-ink-faint mt-0.5">created {createdVal(po.createdAt)}</p>}
          </button>
          {(() => {
            // The PO PDF(s) as the client sent them, to cross-check against. Outside the row button (a link can't sit in one).
            const multi = (po.poFiles ?? []).length > 1
            const shown = (po.poFiles ?? []).filter(f => f.fileUrl || f.removed)
            if (!shown.length) return null
            return (
              <div className="flex flex-wrap gap-x-3 gap-y-0.5 px-3 pb-2 -mt-1 text-[11px]">
                {shown.map((f, i) => f.fileUrl
                  ? <a key={i} href={f.fileUrl} target="_blank" rel="noreferrer" className="font-semibold text-accent hover:underline" title="The PO as the client sent it">View PO PDF{multi && f.poNumber ? ` · ${f.poNumber}` : ''} ↗</a>
                  : <span key={i} className="text-ink-faint" title="PO files are kept 30 days. The order's lines are kept for good.">PO file{multi && f.poNumber ? ` ${f.poNumber}` : ''} removed after 30 days</span>)}
              </div>
            )
          })()}
          </div>
        ))}
      </div>
    </div>
  )
}

