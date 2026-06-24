import { useCallback, useEffect, useMemo, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { PieChart, Pie, Cell, Tooltip, ResponsiveContainer } from 'recharts'
import { apiGet, apiDelete } from '../api/client'

interface ListLine { clientSku: string; productLabel?: string; shortLabel?: string | null; grainVariety?: string | null; qty: number; unitPrice?: number | null }
interface ListPo {
  _id: string; poNumber?: string; clientName?: string; status: string
  dispatchTargetDate?: string | null; poExpiryDate?: string | null; createdAt?: string
  lineCount: number; totalUnits: number; totalRevenue: number; lines: ListLine[]
}

type StatusGroup = 'active' | 'expired' | 'completed' | 'all'
const STATUS_OPTS: { v: StatusGroup; label: string }[] = [
  { v: 'active', label: 'Active' }, { v: 'expired', label: 'Expired' },
  { v: 'completed', label: 'Completed' }, { v: 'all', label: 'All' },
]
const STATUS_CLS: Record<string, string> = {
  review: 'bg-blue-100 text-blue-700', created: 'bg-green-100 text-green-700',
  expired: 'bg-red-100 text-red-700', completed: 'bg-gray-200 text-gray-600',
}
// Distinct, readable palette cycled across SKU slices.
const COLORS = ['#2563eb', '#16a34a', '#f59e0b', '#dc2626', '#7c3aed', '#0891b2', '#db2777', '#65a30d', '#ea580c', '#0d9488', '#9333ea', '#ca8a04']
const dateVal = (d?: string | null) => (d ? d.slice(0, 10) : '—')
const inr = (n: number) => '₹' + Math.round(n).toLocaleString('en-IN')

export default function PoListPage() {
  const nav = useNavigate()
  const [clients, setClients] = useState<string[]>([])
  const [client, setClient] = useState('')
  const [from, setFrom] = useState('')
  const [to, setTo] = useState('')
  const [status, setStatus] = useState<StatusGroup>('active')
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
      .catch(() => setErr("Couldn't load POs — check the backend connection."))
      .finally(() => setLoading(false))
  }, [client, from, to, status])
  useEffect(() => { load() }, [load])

  // Delete a PO + all jobs it created. Backend returns 409 if any task is already done; we warn and
  // let the manager force through. Stops row navigation since the trash control is its own button.
  const del = async (po: ListPo) => {
    if (!confirm(`Delete PO ${po.poNumber || ''}? Any jobs it created and their progress will be permanently removed.`)) return
    try {
      await apiDelete(`/po/${po._id}`); await load()
    } catch (e) {
      let parsed: { error?: string; completedCount?: number } = {}
      try { parsed = JSON.parse((e as Error).message) } catch { /* non-JSON */ }
      if (parsed.error === 'tasks_completed') {
        if (confirm(`⚠ ${parsed.completedCount} task(s) on this PO are already completed. Delete anyway and erase that progress?`)) {
          try { await apiDelete(`/po/${po._id}?force=true`); await load() }
          catch { setErr("Couldn't delete PO — check the backend connection.") }
        }
      } else { setErr("Couldn't delete PO — check the backend connection.") }
    }
  }

  // Consolidate every line across the filtered POs by raw client SKU.
  const { unitsData, revenueData, totalUnits, totalRevenue, unpricedUnits } = useMemo(() => {
    const agg = new Map<string, { name: string; units: number; revenue: number; priced: number }>()
    for (const po of pos) for (const l of po.lines) {
      const e = agg.get(l.clientSku) ?? { name: l.shortLabel?.trim() || l.productLabel?.trim() || l.clientSku, units: 0, revenue: 0, priced: 0 }
      e.units += l.qty || 0
      if (typeof l.unitPrice === 'number') { e.revenue += (l.qty || 0) * l.unitPrice; e.priced += l.qty || 0 }
      agg.set(l.clientSku, e)
    }
    const rows = [...agg.values()]
    return {
      unitsData: rows.filter(r => r.units > 0).map(r => ({ name: r.name, value: r.units })).sort((a, b) => b.value - a.value),
      revenueData: rows.filter(r => r.revenue > 0).map(r => ({ name: r.name, value: Math.round(r.revenue) })).sort((a, b) => b.value - a.value),
      totalUnits: rows.reduce((s, r) => s + r.units, 0),
      totalRevenue: rows.reduce((s, r) => s + r.revenue, 0),
      unpricedUnits: rows.reduce((s, r) => s + (r.units - r.priced), 0),
    }
  }, [pos])

  const sel = 'border border-gray-200 rounded px-2 py-1.5 text-sm bg-white'

  return (
    <div className="min-h-screen bg-gray-50 p-4 max-w-3xl mx-auto space-y-3">
      <div className="flex justify-between items-baseline">
        <h1 className="font-semibold text-gray-900">Purchase Orders</h1>
        <button onClick={() => nav('/po')} className="text-sm text-blue-600">+ Add PO</button>
      </div>

      {/* Filters */}
      <div className="bg-white rounded-lg p-3 shadow-sm grid grid-cols-2 sm:grid-cols-4 gap-2">
        <label className="text-xs font-medium text-gray-600">Client
          <select className={`${sel} w-full mt-0.5`} value={client} onChange={e => setClient(e.target.value)}>
            <option value="">All clients</option>
            {clients.map(c => <option key={c} value={c}>{c}</option>)}
          </select></label>
        <label className="text-xs font-medium text-gray-600">Status
          <select className={`${sel} w-full mt-0.5`} value={status} onChange={e => setStatus(e.target.value as StatusGroup)}>
            {STATUS_OPTS.map(o => <option key={o.v} value={o.v}>{o.label}</option>)}
          </select></label>
        <label className="text-xs font-medium text-gray-600">Dispatch from
          <input type="date" className={`${sel} w-full mt-0.5`} value={from} onChange={e => setFrom(e.target.value)} /></label>
        <label className="text-xs font-medium text-gray-600">Dispatch to
          <input type="date" className={`${sel} w-full mt-0.5`} value={to} onChange={e => setTo(e.target.value)} /></label>
        {(client || from || to || status !== 'active') && (
          <button onClick={() => { setClient(''); setFrom(''); setTo(''); setStatus('active') }}
            className="col-span-2 sm:col-span-4 text-xs text-gray-500 text-left">Clear filters</button>
        )}
      </div>

      {err && <p className="text-xs text-red-600">{err}</p>}

      {/* Summary */}
      <div className="bg-white rounded-lg p-3 shadow-sm flex justify-around text-center">
        <div><p className="text-lg font-semibold text-gray-900">{pos.length}</p><p className="text-[11px] text-gray-400">POs</p></div>
        <div><p className="text-lg font-semibold text-gray-900">{totalUnits.toLocaleString('en-IN')}</p><p className="text-[11px] text-gray-400">units</p></div>
        <div><p className="text-lg font-semibold text-gray-900">{inr(totalRevenue)}</p><p className="text-[11px] text-gray-400">value</p></div>
      </div>

      {/* Charts */}
      {pos.length > 0 && (
        <div className="grid grid-cols-1 gap-3 [&>*]:min-w-0">
          <ChartCard title="By units (SKU mix)" data={unitsData} fmt={v => `${v.toLocaleString('en-IN')} units`} />
          <ChartCard title="By selling value" data={revenueData} fmt={v => inr(v)}
            footer={unpricedUnits > 0 ? `${unpricedUnits.toLocaleString('en-IN')} units have no price — excluded` : undefined} />
        </div>
      )}

      {/* PO list */}
      {loading && pos.length === 0 && <p className="text-sm text-gray-400">Loading POs…</p>}
      {!loading && pos.length === 0 && <p className="text-sm text-gray-400">No POs match these filters.</p>}
      <div className="space-y-2">
        {pos.map(po => (
          <div key={po._id} className="bg-white rounded-lg shadow-sm flex items-stretch overflow-hidden">
            <button onClick={() => nav(`/po/review/${po._id}`)}
              className="flex-1 min-w-0 p-3 text-left hover:bg-gray-50">
              <div className="flex justify-between items-baseline gap-2">
                <span className="text-sm font-medium text-gray-900 truncate">{po.poNumber || '(no PO#)'}</span>
                <span className={`shrink-0 text-[10px] font-bold px-2 py-0.5 rounded-full ${STATUS_CLS[po.status] ?? 'bg-gray-100 text-gray-500'}`}>{po.status.toUpperCase()}</span>
              </div>
              <p className="text-xs text-gray-400">{po.clientName} · dispatch {dateVal(po.dispatchTargetDate)}</p>
              <p className="text-[11px] text-gray-400 mt-0.5">{po.lineCount} SKUs · {po.totalUnits.toLocaleString('en-IN')} units · {inr(po.totalRevenue)}</p>
            </button>
            <button onClick={() => del(po)} title="Delete PO"
              className="shrink-0 px-3 border-l border-gray-100 text-gray-300 hover:text-red-600 hover:bg-red-50">🗑</button>
          </div>
        ))}
      </div>
    </div>
  )
}

// Slice labels (product name + share) on the pie itself — replaces the cluttered legend.
// Tiny slices are skipped so labels don't collide.
const RAD = Math.PI / 180
function sliceLabel({ cx, cy, midAngle, outerRadius, name, percent }: any) {
  if (percent < 0.04) return null
  const r = outerRadius + 12
  const x = cx + r * Math.cos(-midAngle * RAD)
  const y = cy + r * Math.sin(-midAngle * RAD)
  return (
    <text x={x} y={y} fill="#374151" fontSize={10} textAnchor={x > cx ? 'start' : 'end'} dominantBaseline="central">
      {name} {(percent * 100).toFixed(0)}%
    </text>
  )
}

function ChartCard({ title, data, fmt, footer }: {
  title: string; data: { name: string; value: number }[]; fmt: (v: number) => string; footer?: string
}) {
  return (
    <div className="bg-white rounded-lg p-3 shadow-sm">
      <p className="text-xs font-medium text-gray-500 mb-1">{title}</p>
      {data.length === 0 ? (
        <p className="text-xs text-gray-400 py-8 text-center">No data.</p>
      ) : (
        <div>
          <ResponsiveContainer width="100%" height={300} minHeight={300}>
            <PieChart>
              <Pie data={data} dataKey="value" nameKey="name" innerRadius={55} outerRadius={90}
                paddingAngle={1} label={sliceLabel} labelLine={{ stroke: '#d1d5db' }} isAnimationActive={false}>
                {data.map((_, i) => <Cell key={i} fill={COLORS[i % COLORS.length]} />)}
              </Pie>
              <Tooltip formatter={(v) => fmt(Number(v))} />
            </PieChart>
          </ResponsiveContainer>
        </div>
      )}
      {footer && <p className="text-[10px] text-amber-600 mt-1">{footer}</p>}
    </div>
  )
}
