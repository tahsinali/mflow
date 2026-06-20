import { useEffect, useState } from 'react'
import { useNavigate, useParams } from 'react-router-dom'
import { apiGet, apiPatch, apiPost, apiDownload } from '../api/client'

interface Line {
  jobId: string; clientSku?: string; productLabel?: string; batchCode?: string; packSizeGrams?: number
  dispatchedUnits?: number; dispatchedCartons?: number; dispatchedWeightKg?: number
  unitSellPrice?: number | null; hsn?: string | null; gstRate?: number | null; coo?: string
}
interface Challan {
  _id: string; clientName?: string; clientGstin?: string; challanNo?: string; invoiceNo?: string
  driverName?: string; driverPhone?: string; truckPlate?: string; insuranceNo?: string; receiverPhone?: string
  status: 'draft' | 'dispatched' | 'reconciled' | 'discrepancy'; gstMode?: 'intra' | 'inter'; lines: Line[]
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
        insuranceNo: c.insuranceNo, receiverPhone: c.receiverPhone,
        lines: c.lines.map((l, index) => ({ index, dispatchedUnits: l.dispatchedUnits, unitSellPrice: l.unitSellPrice, hsn: l.hsn, gstRate: l.gstRate })),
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

  return (
    <div className="min-h-screen bg-gray-50 p-4 max-w-md mx-auto space-y-3">
      <div className="flex justify-between items-baseline">
        <h1 className="font-semibold text-gray-900">{c.challanNo ?? 'Draft challan'}</h1>
        <button onClick={() => nav('/challans/new')} className="text-sm text-gray-500">← New challan</button>
      </div>
      <p className="text-xs text-gray-400">{c.clientName} · {c.clientGstin} · {c.status}{c.invoiceNo ? ` · ${c.invoiceNo}` : ''}</p>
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
        </div>
      )}

      <div className="space-y-2">
        {c.lines.map((l, i) => {
          const needsPrice = missing.includes(l.clientSku ?? '')
          return (
            <div key={i} className={`bg-white rounded border p-2 ${needsPrice ? 'border-red-400' : ''}`}>
              <p className="text-sm text-gray-900">{l.productLabel}</p>
              <p className="text-[11px] text-gray-400 font-mono">{l.clientSku}{l.batchCode ? ` · ${l.batchCode}` : ''}</p>
              <div className="grid grid-cols-2 gap-2 mt-1">
                <input className={inp} type="number" value={l.dispatchedUnits ?? ''} disabled={!draft}
                  onChange={e => setLine(i, { dispatchedUnits: Number(e.target.value) })} placeholder="units" />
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
    </div>
  )
}
