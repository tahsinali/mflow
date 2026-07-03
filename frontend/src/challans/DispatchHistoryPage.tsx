import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { apiGet } from '../api/client'
import { DATE_PRESETS, rangeFor, type Preset } from '../lib/dateRange'

interface Row {
  poNumber: string; clientName: string | null; status: 'open' | 'closed'
  closeReason: 'all_dispatched' | 'expired' | null
  orderedValue: number; dispatchedValue: number; receivedValue: number | null
  mlotTotal: number | null; grnUploaded: boolean; activityAt: string; challanIds: string[]
}
const inr = (n: number | null) => n == null ? '—' : `₹${Math.round(n).toLocaleString('en-IN')}`
const fmtDate = (s: string) => new Date(s).toLocaleDateString('en-IN', { day: '2-digit', month: 'short' })
const th = 'text-left text-xs font-medium text-gray-500 px-3 py-2'
const td = 'px-3 py-2 text-sm'

export default function DispatchHistoryPage() {
  const [rows, setRows] = useState<Row[]>([])
  const [loading, setLoading] = useState(true)
  const [err, setErr] = useState<string | null>(null)
  const [preset, setPreset] = useState<Preset>('today')
  const [customFrom, setCustomFrom] = useState('')
  const [customTo, setCustomTo] = useState('')

  const load = async () => {
    setLoading(true); setErr(null)
    try {
      const { from, to } = rangeFor(preset, customFrom, customTo)
      const q = new URLSearchParams()
      if (from) q.set('from', from); if (to) q.set('to', to)
      const r = await apiGet<{ rows: Row[] }>(`/po/dispatch-history${q.toString() ? `?${q}` : ''}`)
      setRows(r.rows)
    } catch (e) { setErr((e as Error).message) } finally { setLoading(false) }
  }
  useEffect(() => { load() }, [preset, customFrom, customTo])   // eslint-disable-line

  return (
    <div className="p-4 max-w-5xl mx-auto">
      <h1 className="text-lg font-semibold mb-3">Dispatch History</h1>
      <div className="flex gap-2 flex-wrap mb-3">
        {DATE_PRESETS.map(p => (
          <button key={p.key} onClick={() => setPreset(p.key)}
            className={`px-2 py-1 rounded text-sm ${preset === p.key ? 'bg-gray-800 text-white' : 'bg-gray-100 text-gray-700'}`}>{p.label}</button>
        ))}
      </div>
      {preset === 'custom' && (
        <div className="flex gap-2 mb-3">
          <input type="date" className="border border-gray-200 rounded px-2 py-1 text-sm" value={customFrom} onChange={e => setCustomFrom(e.target.value)} />
          <input type="date" className="border border-gray-200 rounded px-2 py-1 text-sm" value={customTo} onChange={e => setCustomTo(e.target.value)} />
        </div>
      )}
      {err && <p className="text-sm text-red-600 mb-2">{err}</p>}
      <div className="overflow-x-auto border border-gray-100 rounded">
        <table className="w-full">
          <thead className="bg-gray-50"><tr>
            <th className={th}>PO</th><th className={th}>Client</th><th className={th}>Status</th>
            <th className={`${th} text-right`}>Ordered</th><th className={`${th} text-right`}>Dispatched</th>
            <th className={`${th} text-right`}>Received</th><th className={`${th} text-right`}>MLOT</th>
            <th className={th}>Date</th>
          </tr></thead>
          <tbody>
            {rows.map(r => (
              <tr key={`${r.poNumber}|${r.clientName}`} className="border-t border-gray-100">
                <td className={td}>{r.challanIds[0] ? <Link className="text-blue-600" to={`/challans/${r.challanIds[0]}`}>{r.poNumber}</Link> : r.poNumber}</td>
                <td className={td}>{r.clientName ?? '—'}</td>
                <td className={td}><span className={`px-2 py-0.5 rounded text-xs ${r.status === 'closed' ? 'bg-gray-200 text-gray-700' : 'bg-green-100 text-green-700'}`}>{r.status}{r.closeReason === 'expired' ? ' · expired' : ''}</span></td>
                <td className={`${td} text-right`}>{inr(r.orderedValue)}</td>
                <td className={`${td} text-right`}>{inr(r.dispatchedValue)}</td>
                <td className={`${td} text-right`}>{r.grnUploaded ? inr(r.receivedValue) : <span className="text-gray-400">no GRN</span>}</td>
                <td className={`${td} text-right ${r.mlotTotal ? 'text-red-600' : ''}`}>{inr(r.mlotTotal)}</td>
                <td className={td}>{fmtDate(r.activityAt)}</td>
              </tr>
            ))}
            {!loading && rows.length === 0 && <tr><td className={td} colSpan={8}>No POs in this range.</td></tr>}
          </tbody>
        </table>
      </div>
    </div>
  )
}
