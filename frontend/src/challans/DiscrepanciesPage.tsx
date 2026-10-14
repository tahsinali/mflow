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
    <div className="min-h-screen bg-surface-alt p-4 max-w-md mx-auto space-y-3">
      <h1 className="font-semibold text-ink">Discrepancies</h1>
      <p className="text-xs text-ink-faint">POs where the client's GRN didn't match what was dispatched.</p>
      {err && <p className="text-xs text-bad break-words">{err}</p>}
      <div className="space-y-2">
        {items.map(r => (
          <button key={r._id} onClick={() => nav('/sales-order-dispatcher')}
            className="w-full text-left bg-surface rounded border p-2">
            <div className="flex justify-between">
              <span className="text-sm text-ink">{r.poNumber}</span>
              <span className="text-xs text-bad">₹{r.reconciliation?.totalValueVariance ?? 0}</span>
            </div>
            <p className="text-[11px] text-ink-faint" title={r.clientShortName ? (r.clientName ?? undefined) : undefined}>{r.clientShortName ?? r.clientName ?? r.clientGstin}</p>
          </button>
        ))}
        {items.length === 0 && !err && <p className="text-xs text-ink-faint">No discrepancies. 🎉</p>}
      </div>
    </div>
  )
}
