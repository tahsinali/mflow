import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { apiGet } from '../api/client'

interface Challan {
  _id: string; challanNo?: string; clientName?: string; dispatchedAt?: string
  grn?: { reconciliation?: { totalValueVariance: number } }
}

export default function DiscrepanciesPage() {
  const nav = useNavigate()
  const [items, setItems] = useState<Challan[]>([])
  const [err, setErr] = useState('')

  useEffect(() => { apiGet<Challan[]>('/challans/discrepancies').then(setItems).catch(e => setErr(String(e.message ?? e))) }, [])

  return (
    <div className="min-h-screen bg-gray-50 p-4 max-w-md mx-auto space-y-3">
      <h1 className="font-semibold text-gray-900">Discrepancies</h1>
      <p className="text-xs text-gray-400">Dispatches where the client's GRN didn't match what was dispatched.</p>
      {err && <p className="text-xs text-red-600 break-words">{err}</p>}
      <div className="space-y-2">
        {items.map(c => (
          <button key={c._id} onClick={() => nav(`/dispatch/${c._id}`)}
            className="w-full text-left bg-white rounded border p-2">
            <div className="flex justify-between">
              <span className="text-sm text-gray-900">{c.challanNo ?? '(draft)'}</span>
              <span className="text-xs text-red-600">₹{c.grn?.reconciliation?.totalValueVariance ?? 0}</span>
            </div>
            <p className="text-[11px] text-gray-400">{c.clientName}{c.dispatchedAt ? ` · ${new Date(c.dispatchedAt).toLocaleDateString('en-IN')}` : ''}</p>
          </button>
        ))}
        {items.length === 0 && !err && <p className="text-xs text-gray-400">No discrepancies. 🎉</p>}
      </div>
    </div>
  )
}
