import { useEffect, useState } from 'react'
import { useNavigate, useParams } from 'react-router-dom'
import { apiGet, apiPatch, apiPost, apiDownload } from '../api/client'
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
  driverName?: string; driverPhone?: string; truckPlate?: string; insuranceNo?: string; receiverPhone?: string; attn?: string
  vehicleStorageCondition?: 'ok' | 'not_ok'; vehicleStorageNote?: string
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

  const load = () => apiGet<Challan>(`/challans/${id}`).then(setC).catch(e => setErr(String(e.message ?? e)))
  useEffect(() => { load() }, [id])

  if (!c) return <div className="p-4 text-sm text-gray-500">{err || 'Loading…'}</div>
  const draft = c.status === 'draft'
  const inp = 'border border-gray-200 rounded px-2 py-1 text-sm'

  const setField = (f: keyof Challan, v: string) => setC({ ...c, [f]: v })
  const setLine = (i: number, patch: Partial<Line>) =>
    setC({ ...c, lines: c.lines.map((l, j) => j === i ? { ...l, ...patch } : l) })

  const save = async () => {
    setBusy(true); setErr('')
    try {
      const body = {
        driverName: c.driverName, driverPhone: c.driverPhone, truckPlate: c.truckPlate,
        insuranceNo: c.insuranceNo, receiverPhone: c.receiverPhone, attn: c.attn,
        vehicleStorageCondition: c.vehicleStorageCondition, vehicleStorageNote: c.vehicleStorageNote,
        lines: c.lines.map((l, index) => ({ index, dispatchedUnits: l.dispatchedUnits, dispatchedCartons: l.dispatchedCartons, unitSellPrice: l.unitSellPrice, hsn: l.hsn, gstRate: l.gstRate })),
      }
      const updated = await apiPatch<Challan>(`/challans/${id}`, body); setC(updated)
    } catch (e: any) { setErr(String(e.message ?? e)) } finally { setBusy(false) }
  }

  const dispatch = async () => {
    setBusy(true); setErr(''); setMissing([])
    try {
      await save()
      const updated = await apiPost<Challan>(`/challans/${id}/dispatch`)
      setC(updated)
    } catch (e: any) {
      const msg = String(e.message ?? e)
      try { const j = JSON.parse(msg); if (j.error === 'pricing_missing') { setMissing(j.skus ?? []); setErr('Enter price/HSN/GST for the highlighted lines.'); return } } catch { /* not json */ }
      setErr(msg)
    } finally { setBusy(false) }
  }

  const uploadGrn = async (file: File) => {
    setBusy(true); setErr('')
    try {
      const dataBase64 = await new Promise<string>((resolve, reject) => {
        const r = new FileReader()
        r.onload = () => resolve(String(r.result).split(',')[1] ?? '')
        r.onerror = () => reject(new Error('file_read_failed'))
        r.readAsDataURL(file)
      })
      const updated = await apiPost<Challan>(`/challans/${id}/grn`, { dataBase64 }); setC(updated)
    } catch (e: any) {
      let msg = String(e.message ?? e)
      try {
        const j = JSON.parse(msg)
        if (j.error === 'po_mismatch') msg = `PO mismatch — GRN names ${j.grnPo}, challan is for ${(j.challanPos ?? []).join(', ') || '—'}`
        else if (j.error === 'duplicate_grn') msg = 'That GRN file is already on this challan.'
      } catch { /* non-JSON */ }
      setErr(msg)
    } finally { setBusy(false) }
  }

  const badge = (s: ReconLine['qtyStatus']) =>
    s === 'match' ? 'text-green-600' : s === 'excess' ? 'text-amber-600' : 'text-red-600'
  const recon = c.grnReconciliation ?? c.grn?.reconciliation
  const grnCount = c.grns?.length ?? (c.grn?.uploadedAt ? 1 : 0)

  return (
    <div className="min-h-screen bg-gray-50 p-4 max-w-md mx-auto space-y-3">
      <div className="flex justify-between items-baseline">
        <h1 className="font-semibold text-gray-900">{c.challanNo ?? 'Draft challan'}</h1>
        <button onClick={() => nav('/challans/new')} className="text-sm text-gray-500">← New challan</button>
      </div>
      <p className="text-xs text-gray-400">{c.clientName} · {c.clientGstin} · {c.status}{c.invoiceNo ? ` · ${c.invoiceNo}` : ''}</p>
      {(c.poNumbers ?? []).length > 0 && <p className="text-xs text-gray-600 font-medium">PO: {(c.poNumbers ?? []).join(', ')}</p>}
      <p className="text-[11px] text-gray-400">{new Date(c.dispatchedAt ?? c.createdAt ?? Date.now()).toLocaleDateString('en-IN')}</p>
      {err && <p className="text-xs text-red-600 break-words">{err}</p>}

      <div className="flex gap-2">
        <button onClick={() => apiDownload(`/challans/${id}/challan.pdf`).catch(e => setErr(String(e.message ?? e)))}
          className={`${inp} flex-1 bg-gray-100`}>Download Challan</button>
        {!draft && (
          <button onClick={() => apiDownload(`/challans/${id}/invoice.pdf`).catch(e => setErr(String(e.message ?? e)))}
            className={`${inp} flex-1 bg-gray-100`}>Download Tax Invoice</button>
        )}
      </div>

      {draft && (
        <div className="bg-white rounded border p-2 grid grid-cols-2 gap-2">
          <input className={inp} value={c.driverName ?? ''} onChange={e => setField('driverName', e.target.value)} placeholder="Driver name" />
          <input className={inp} value={c.driverPhone ?? ''} onChange={e => setField('driverPhone', e.target.value)} placeholder="Driver phone" />
          <input className={inp} value={c.truckPlate ?? ''} onChange={e => setField('truckPlate', e.target.value)} placeholder="Truck plate" />
          <input className={inp} value={c.insuranceNo ?? ''} onChange={e => setField('insuranceNo', e.target.value)} placeholder="Insurance no" />
          <input className={inp} value={c.receiverPhone ?? ''} onChange={e => setField('receiverPhone', e.target.value)} placeholder="Receiver phone" />
          <input className={`${inp} col-span-2`} value={c.attn ?? ''} onChange={e => setField('attn', e.target.value)} placeholder="ATTN (consignee contact)" />
          {/* #6: vehicle storage condition at loading (HACCP) */}
          <div className="col-span-2 border-t border-gray-100 pt-2">
            <p className="text-xs font-medium text-gray-600 mb-1">Vehicle storage condition</p>
            <div className="flex gap-2">
              <button type="button" onClick={() => setC({ ...c, vehicleStorageCondition: 'ok' })}
                className={`flex-1 rounded-lg py-1.5 text-sm border ${c.vehicleStorageCondition === 'ok' ? 'bg-green-600 text-white border-green-600' : 'border-gray-200'}`}>OK</button>
              <button type="button" onClick={() => setC({ ...c, vehicleStorageCondition: 'not_ok' })}
                className={`flex-1 rounded-lg py-1.5 text-sm border ${c.vehicleStorageCondition === 'not_ok' ? 'bg-red-600 text-white border-red-600' : 'border-gray-200'}`}>Not OK</button>
            </div>
            <input className={`${inp} w-full mt-2`} value={c.vehicleStorageNote ?? ''}
              onChange={e => setField('vehicleStorageNote', e.target.value)}
              placeholder={c.vehicleStorageCondition === 'not_ok' ? 'Note (what was wrong?)' : 'Notes (optional)'} />
          </div>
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
                <input className={inp} type="number" value={l.dispatchedUnits ?? ''} disabled={!draft}
                  onChange={e => setLine(i, { dispatchedUnits: Number(e.target.value) })} placeholder="units" />
                <input className={inp} type="number" value={l.dispatchedCartons ?? ''} disabled={!draft}
                  onChange={e => setLine(i, { dispatchedCartons: Number(e.target.value) })} placeholder="cartons" />
                <input className={inp} type="number" step="0.01" value={l.unitSellPrice ?? ''} disabled={!draft}
                  onChange={e => setLine(i, { unitSellPrice: e.target.value === '' ? null : Number(e.target.value) })} placeholder="₹ unit price" />
                <input className={inp} value={l.hsn ?? ''} disabled={!draft}
                  onChange={e => setLine(i, { hsn: e.target.value || null })} placeholder="HSN" />
                <input className={inp} type="number" step="0.01" value={l.gstRate ?? ''} disabled={!draft}
                  onChange={e => setLine(i, { gstRate: e.target.value === '' ? null : Number(e.target.value) })} placeholder="GST %" />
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
        <div className="bg-white rounded border p-2 space-y-2">
          <div className="flex items-center justify-between">
            <p className="text-sm font-semibold text-gray-900">GRN Reconciliation{grnCount > 0 ? ` · ${grnCount} GRN${grnCount > 1 ? 's' : ''}` : ''}</p>
            <label className="text-xs text-blue-600 cursor-pointer">
              {grnCount > 0 ? 'Add another' : 'Upload GRN'}
              <input type="file" accept="application/pdf" className="hidden" disabled={busy}
                onChange={e => { const f = e.target.files?.[0]; if (f) uploadGrn(f) }} />
            </label>
          </div>
          {!recon && <p className="text-xs text-gray-400">Upload the client's GRN to reconcile received vs dispatched.</p>}
          {recon && (
            <>
              <table className="w-full text-[11px]">
                <thead><tr className="text-gray-400 text-left"><th>SKU</th><th className="text-right">Disp</th><th className="text-right">Recv</th><th className="text-right">Status</th><th className="text-right">Δ Value</th></tr></thead>
                <tbody>
                  {recon.lines.map(l => (
                    <tr key={l.challanLineIndex} className="border-t">
                      <td className="font-mono">{c.lines[l.challanLineIndex]?.clientSku}</td>
                      <td className="text-right">{l.dispatchedUnits}</td>
                      <td className="text-right">{l.receivedUnits}</td>
                      <td className={`text-right ${badge(l.qtyStatus)}`}>{l.qtyStatus}</td>
                      <td className="text-right">{l.valueVariance ? `₹${l.valueVariance}` : '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <p className={`text-xs font-semibold ${recon.totalValueVariance ? 'text-red-600' : 'text-green-600'}`}>
                Short-payment exposure: ₹{recon.totalValueVariance}
              </p>
            </>
          )}
        </div>
      )}
    </div>
  )
}
