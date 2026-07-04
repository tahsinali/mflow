import { useEffect, useState } from 'react'
import { useNavigate, useParams } from 'react-router-dom'
import { apiGet, apiPatch, apiPost } from '../api/client'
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
  const [missing, setMissing] = useState<string[]>([])
  const [busy, setBusy] = useState(false)
  const [eway, setEway] = useState('')
  const [extInv, setExtInv] = useState('')

  const load = () => apiGet<Challan>(`/challans/${id}`).then(setC).catch(e => setErr(String(e.message ?? e)))
  useEffect(() => { load() }, [id])

  if (!c) return <div className="p-4 text-sm text-gray-500">{err || 'Loading…'}</div>
  const draft = c.status === 'draft'
  const inp = 'border border-gray-200 rounded px-2 py-1 text-sm'

  const setLine = (i: number, patch: Partial<Line>) =>
    setC({ ...c, lines: c.lines.map((l, j) => j === i ? { ...l, ...patch } : l) })

  const save = async () => {
    setBusy(true); setErr('')
    try {
      const body = {
        lines: c.lines.map((l, index) => ({ index, dispatchedUnits: l.dispatchedUnits, dispatchedCartons: l.dispatchedCartons, unitSellPrice: l.unitSellPrice, hsn: l.hsn, gstRate: l.gstRate })),
      }
      const updated = await apiPatch<Challan>(`/challans/${id}`, body); setC(updated)
    } catch (e: any) { setErr(String(e.message ?? e)) } finally { setBusy(false) }
  }

  const dispatch = async () => {
    setBusy(true); setErr(''); setMissing([])
    try {
      await save()
      const updated = await apiPost<Challan>(`/challans/${id}/dispatch`, { ewayBillNo: eway.trim() || undefined, externalInvoiceNo: extInv.trim() || undefined })
      setC(updated)
    } catch (e: any) {
      const msg = String(e.message ?? e)
      try { const j = JSON.parse(msg); if (j.error === 'pricing_missing') { setMissing(j.skus ?? []); setErr('Enter price/HSN/GST for the highlighted lines.'); return } } catch { /* not json */ }
      setErr(msg)
    } finally { setBusy(false) }
  }

  return (
    <div className="min-h-screen bg-gray-50 p-4 max-w-md mx-auto space-y-3">
      <div className="flex justify-between items-baseline">
        <h1 className="font-semibold text-gray-900">{draft ? 'Draft dispatch' : 'Dispatch'}</h1>
        <button onClick={() => nav('/dispatch-history')} className="text-sm text-gray-500">← Dispatch History</button>
      </div>
      <p className="text-xs text-gray-400">{c.clientName} · {c.clientGstin} · {c.status}{c.ewayBillNo && <span className="text-xs text-gray-500"> · E-way {c.ewayBillNo}</span>}</p>
      {(c.poNumbers ?? []).length > 0 && <p className="text-xs text-gray-600 font-medium">PO: {(c.poNumbers ?? []).join(', ')}</p>}
      <p className="text-[11px] text-gray-400">{new Date(c.dispatchedAt ?? c.createdAt ?? Date.now()).toLocaleDateString('en-IN')}</p>
      {err && <p className="text-xs text-red-600 break-words">{err}</p>}

      {draft && (
        <div className="grid grid-cols-2 gap-2 mb-3">
          <input className={inp} placeholder="E-way bill no. (optional)" value={eway} onChange={e => setEway(e.target.value)} />
          <input className={inp} placeholder="External invoice no. (optional)" value={extInv} onChange={e => setExtInv(e.target.value)} />
        </div>
      )}

      <div className="space-y-2">
        {c.lines.map((l, i) => {
          const needsPrice = missing.includes(l.clientSku ?? '')
          return (
            <div key={i} className={`bg-white rounded border p-2 ${needsPrice ? 'border-red-400' : ''}`}>
              <p className="text-sm text-gray-900">{skuName(l)}</p>
              <p className="text-[11px] text-gray-400 font-mono">{l.clientSku}{l.batchCode ? ` · ${l.batchCode}` : ''}</p>
              <div className="grid grid-cols-2 gap-2 mt-1">
                <label className="text-[10px] text-gray-400">
                  Units
                  <input className={`${inp} w-full`} type="number" value={l.dispatchedUnits ?? ''} disabled={!draft}
                    onChange={e => setLine(i, { dispatchedUnits: Number(e.target.value) })} placeholder="units" />
                </label>
                <label className="text-[10px] text-gray-400">
                  Cartons
                  <input className={`${inp} w-full`} type="number" value={l.dispatchedCartons ?? ''} disabled={!draft}
                    onChange={e => setLine(i, { dispatchedCartons: Number(e.target.value) })} placeholder="cartons" />
                </label>
                <label className="text-[10px] text-gray-400">
                  Unit price (₹)
                  <input className={`${inp} w-full`} type="number" step="0.01" value={l.unitSellPrice ?? ''} disabled={!draft}
                    onChange={e => setLine(i, { unitSellPrice: e.target.value === '' ? null : Number(e.target.value) })} placeholder="₹ unit price" />
                </label>
                <label className="text-[10px] text-gray-400">
                  HSN
                  <input className={`${inp} w-full`} value={l.hsn ?? ''} disabled={!draft}
                    onChange={e => setLine(i, { hsn: e.target.value || null })} placeholder="HSN" />
                </label>
                <label className="text-[10px] text-gray-400">
                  GST %
                  <input className={`${inp} w-full`} type="number" step="0.01" value={l.gstRate ?? ''} disabled={!draft}
                    onChange={e => setLine(i, { gstRate: e.target.value === '' ? null : Number(e.target.value) })} placeholder="GST %" />
                </label>
              </div>
            </div>
          )
        })}
      </div>

      {draft && (
        <div className="flex gap-2">
          <button onClick={save} disabled={busy} className={`${inp} flex-1 bg-gray-100 disabled:opacity-50`}>{busy ? '…' : 'Save'}</button>
          <button onClick={dispatch} disabled={busy} className={`${inp} flex-1 bg-blue-600 text-white disabled:opacity-50`}>{busy ? '…' : 'Dispatch'}</button>
        </div>
      )}

      {!draft && (
        <p className="text-xs text-gray-400">GRN for this dispatch is uploaded from the Dispatch History page.</p>
      )}
    </div>
  )
}
