import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { apiGet } from '../api/client'

interface Recon { totalValueVariance?: number }
interface GrnReceiptRow {
  _id: string; poNumber: string; clientName?: string | null; clientShortName?: string | null; clientGstin: string
  reconciliation?: Recon; updatedAt?: string
}

export default function DiscrepanciesPage() {
  const nav = useNavigate()
  const [items, setItems] = useState<GrnReceiptRow[]>([])
  const [err, setErr] = useState('')

  useEffect(() => { apiGet<GrnReceiptRow[]>('/challans/discrepancies').then(setItems).catch(e => setErr(String(e.message ?? e))) }, [])

  return (
    <div className="min-h-screen bg-gray-50 p-4 max-w-md mx-auto space-y-3">
      <h1 className="font-semibold text-gray-900">Discrepancies</h1>
      <p className="text-xs text-gray-400">POs where the client's GRN didn't match what was dispatched.</p>
      {err && <p className="text-xs text-red-600 break-words">{err}</p>}
      <div className="space-y-2">
        {items.map(r => (
          <button key={r._id} onClick={() => nav('/dispatch-history')}
            className="w-full text-left bg-white rounded border p-2">
            <div className="flex justify-between">
              <span className="text-sm text-gray-900">{r.poNumber}</span>
              <span className="text-xs text-red-600">₹{r.reconciliation?.totalValueVariance ?? 0}</span>
            </div>
            <p className="text-[11px] text-gray-400" title={r.clientShortName ? (r.clientName ?? undefined) : undefined}>{r.clientShortName ?? r.clientName ?? r.clientGstin}</p>
          </button>
        ))}
        {items.length === 0 && !err && <p className="text-xs text-gray-400">No discrepancies. 🎉</p>}
      </div>
    </div>
  )
}
