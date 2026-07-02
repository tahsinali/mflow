import { useCallback, useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { apiGet } from '../api/client'
import { DATE_PRESETS, rangeFor, type Preset } from '../lib/dateRange'

// Read-only history of all past challans, mirroring the PO viewer: date-range presets over a list,
// each row links to the challan detail. Uses createdAt for the window.
interface ChallanRow {
  _id: string
  challanNo: string | null
  poNumbers: string[]
  clientName: string | null
  status: 'draft' | 'dispatched' | 'reconciled' | 'discrepancy'
  invoiceNo: string | null
  createdAt: string
  dispatchedAt: string | null
  units: number
}

const STATUS_PILL: Record<ChallanRow['status'], string> = {
  draft: 'bg-amber-100 text-amber-700',
  dispatched: 'bg-green-100 text-green-700',
  reconciled: 'bg-teal-100 text-teal-700',
  discrepancy: 'bg-red-100 text-red-700',
}

const fmtDate = (s?: string | null) =>
  s ? new Date(s).toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', year: 'numeric' }) : '—'

export default function ChallanViewerPage() {
  const [rows, setRows] = useState<ChallanRow[]>([])
  const [loading, setLoading] = useState(true)
  const [err, setErr] = useState<string | null>(null)
  const [preset, setPreset] = useState<Preset>('7d')
  const [customFrom, setCustomFrom] = useState('')
  const [customTo, setCustomTo] = useState('')

  const load = useCallback(async () => {
    setErr(null)
    try {
      const { from, to } = rangeFor(preset, customFrom, customTo)
      const qs = new URLSearchParams()
      if (from) qs.set('from', from)
      if (to) qs.set('to', to)
      const q = qs.toString() ? `?${qs.toString()}` : ''
      const r = await apiGet<{ rows: ChallanRow[] }>(`/challans/list${q}`)
      setRows(r.rows ?? [])
    } catch (e: unknown) {
      setErr(e instanceof Error ? e.message : 'Failed to load challans.')
    } finally { setLoading(false) }
  }, [preset, customFrom, customTo])

  useEffect(() => { load() }, [load])

  return (
    <div className="min-h-screen bg-gray-50 p-4 space-y-4 max-w-3xl mx-auto">
      <h1 className="font-semibold text-gray-900">Challan History</h1>
      <div className="flex flex-wrap gap-3">
        <Link to="/challans/new" className="text-sm font-medium text-blue-600">+ New Challan</Link>
        <Link to="/grn" className="text-sm text-blue-600">→ GRN Reconciliation</Link>
      </div>
      {err && <p className="text-sm text-red-600">{err}</p>}

      <div className="bg-white rounded-lg p-3 shadow-sm space-y-2">
        <div className="flex flex-wrap gap-1.5">
          {DATE_PRESETS.map(p => (
            <button key={p.key} onClick={() => setPreset(p.key)}
              className={`text-xs px-2.5 py-1 rounded-full border ${preset === p.key
                ? 'bg-gray-900 text-white border-gray-900' : 'bg-white text-gray-600 border-gray-200'}`}>
              {p.label}</button>
          ))}
        </div>
        {preset === 'custom' && (
          <div className="flex items-center gap-2 text-xs text-gray-500">
            <input type="date" value={customFrom} onChange={e => setCustomFrom(e.target.value)}
              className="border border-gray-200 rounded-lg px-2 py-1 text-sm" />
            <span>to</span>
            <input type="date" value={customTo} onChange={e => setCustomTo(e.target.value)}
              className="border border-gray-200 rounded-lg px-2 py-1 text-sm" />
          </div>
        )}
      </div>

      {loading ? <p className="text-sm text-gray-500">Loading…</p>
        : rows.length === 0 ? <p className="text-sm text-gray-400">No challans in this range.</p>
        : (
          <div className="space-y-2">
            {rows.map(r => (
              <Link key={r._id} to={`/challans/${r._id}`}
                className="block bg-white rounded-lg p-3 shadow-sm hover:bg-gray-50">
                <div className="flex justify-between items-start">
                  <div className="min-w-0">
                    <p className="text-sm font-semibold text-gray-900">{r.challanNo ?? 'Draft challan'}</p>
                    <p className="text-xs text-gray-500 truncate">
                      {r.clientName ?? '—'}{r.poNumbers.length ? ` · PO ${r.poNumbers.join(', ')}` : ''}
                      {r.invoiceNo ? ` · ${r.invoiceNo}` : ''}
                    </p>
                    <p className="text-[11px] text-gray-400">{fmtDate(r.dispatchedAt ?? r.createdAt)} · {r.units} units</p>
                  </div>
                  <span className={`text-xs font-medium px-2 py-0.5 rounded-full ${STATUS_PILL[r.status]}`}>{r.status}</span>
                </div>
              </Link>
            ))}
          </div>
        )}
    </div>
  )
}
