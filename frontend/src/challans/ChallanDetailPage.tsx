import { useEffect, useState } from 'react'
import { useNavigate, useParams } from 'react-router-dom'
import { apiGet } from '../api/client'
import { skuName } from '../lib/skuName'

interface Line {
  jobId: string; clientSku?: string; productLabel?: string; batchCode?: string; packSizeGrams?: number
  dispatchedUnits?: number; dispatchedCartons?: number; dispatchedWeightKg?: number
  unitSellPrice?: number | null; hsn?: string | null; gstRate?: number | null; coo?: string
}
interface ReconLine {
  challanLineIndex: number; dispatchedUnits: number; receivedUnits: number
  qtyStatus: 'match' | 'short' | 'excess' | 'not_received'; invoicedValue: number; receivedValue: number; valueVariance: number
}
interface Recon { lines: ReconLine[]; totalInvoiced: number; totalReceivedValue: number; totalValueVariance: number; hasDiscrepancy: boolean }
interface Grn { uploadedAt?: string; reconciliation?: Recon }   // legacy single-GRN slot
interface Challan {
  _id: string; clientName?: string; clientGstin?: string; challanNo?: string; invoiceNo?: string; poNumbers?: string[]
  ewayBillNo?: string; externalInvoiceNo?: string
  status: 'draft' | 'dispatched' | 'reconciled' | 'discrepancy'; gstMode?: 'intra' | 'inter'; lines: Line[]
  grn?: Grn; grns?: { uploadedAt?: string }[]; grnReconciliation?: Recon
  createdAt?: string; dispatchedAt?: string
}

export default function ChallanDetailPage() {
  const { id } = useParams()
  const nav = useNavigate()
  const [c, setC] = useState<Challan | null>(null)
  const [err, setErr] = useState('')

  const load = () => apiGet<Challan>(`/challans/${id}`).then(setC).catch(e => setErr(String(e.message ?? e)))
  useEffect(() => { load() }, [id])

  useEffect(() => {
    if (c && c.status === 'draft') nav('/dispatch/review?ids=' + id, { replace: true })
  }, [c, id, nav])

  if (!c) return <div className="p-4 text-sm text-gray-500">{err || 'Loading…'}</div>
  if (c.status === 'draft') return <div className="p-4 text-sm text-gray-500">Redirecting to Review…</div>
  const inp = 'border border-gray-200 rounded px-2 py-1 text-sm'

  return (
    <div className="min-h-screen bg-gray-50 p-4 max-w-md mx-auto space-y-3">
      <div className="flex justify-between items-baseline">
        <h1 className="font-semibold text-gray-900">Dispatch</h1>
        <button onClick={() => nav('/dispatch-history')} className="text-sm text-gray-500">← Dispatch History</button>
      </div>
      <p className="text-xs text-gray-400">{c.clientName} · {c.clientGstin} · {c.status}{c.ewayBillNo && <span className="text-xs text-gray-500"> · E-way {c.ewayBillNo}</span>}</p>
      {(c.poNumbers ?? []).length > 0 && <p className="text-xs text-gray-600 font-medium">PO: {(c.poNumbers ?? []).join(', ')}</p>}
      <p className="text-[11px] text-gray-400">{new Date(c.dispatchedAt ?? c.createdAt ?? Date.now()).toLocaleDateString('en-IN')}</p>
      {err && <p className="text-xs text-red-600 break-words">{err}</p>}

      <div className="space-y-2">
        {c.lines.map((l, i) => (
          <div key={i} className="bg-white rounded border p-2">
            <p className="text-sm text-gray-900">{skuName(l)}</p>
            <p className="text-[11px] text-gray-400 font-mono">{l.clientSku}{l.batchCode ? ` · ${l.batchCode}` : ''}</p>
            <div className="grid grid-cols-2 gap-2 mt-1">
              <label className="text-[10px] text-gray-400">
                Units
                <input className={`${inp} w-full`} type="number" value={l.dispatchedUnits ?? ''} disabled placeholder="units" readOnly />
              </label>
              <label className="text-[10px] text-gray-400">
                Cartons
                <input className={`${inp} w-full`} type="number" value={l.dispatchedCartons ?? ''} disabled placeholder="cartons" readOnly />
              </label>
              <label className="text-[10px] text-gray-400">
                Unit price (₹)
                <input className={`${inp} w-full`} type="number" step="0.01" value={l.unitSellPrice ?? ''} disabled placeholder="₹ unit price" readOnly />
              </label>
              <label className="text-[10px] text-gray-400">
                HSN
                <input className={`${inp} w-full`} value={l.hsn ?? ''} disabled placeholder="HSN" readOnly />
              </label>
              <label className="text-[10px] text-gray-400">
                GST %
                <input className={`${inp} w-full`} type="number" step="0.01" value={l.gstRate ?? ''} disabled placeholder="GST %" readOnly />
              </label>
            </div>
          </div>
        ))}
      </div>

      <p className="text-xs text-gray-400">GRN for this dispatch is uploaded from the Dispatch History page.</p>
    </div>
  )
}
