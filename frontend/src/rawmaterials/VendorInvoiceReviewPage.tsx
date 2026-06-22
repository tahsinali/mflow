import { useEffect, useState } from 'react'
import { useNavigate, useParams } from 'react-router-dom'
import {
  getInvoiceDraft,
  patchInvoiceLine,
  confirmInvoice,
  discardInvoice,
  getRawStock,
} from './api'
import type { InvoiceDraft, InvoiceLine, RawMaterialStock } from './api'

const GST_RATES = [0, 5, 12, 18, 28]
const CATEGORIES = ['grain', 'additive', 'other'] as const

export default function VendorInvoiceReviewPage() {
  const { id } = useParams<{ id: string }>()
  const nav = useNavigate()
  const [d, setD] = useState<InvoiceDraft | null>(null)
  const [materials, setMaterials] = useState<RawMaterialStock[]>([])
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const [savingIdx, setSavingIdx] = useState<number | null>(null)
  const [savedIdx, setSavedIdx] = useState<number | null>(null)

  const load = async () => {
    if (!id) return
    setD(await getInvoiceDraft(id))
  }
  useEffect(() => {
    load()
    getRawStock().then(r => setMaterials(r.items))
  }, [id])

  const saveLine = async (idx: number, line: InvoiceLine) => {
    if (!id) return
    setSavingIdx(idx); setSavedIdx(null); setErr(null)
    try {
      await patchInvoiceLine(id, idx, line)
      await load()
      setSavedIdx(idx)
    } catch {
      setErr(`Couldn't save line ${idx + 1} — check the backend connection.`)
    } finally {
      setSavingIdx(null)
    }
  }

  const editLine = (idx: number, patch: Partial<InvoiceLine>) =>
    setD(prev => prev ? { ...prev, lines: prev.lines.map((l, i) => i === idx ? { ...l, ...patch } : l) } : prev)

  const handleMaterialSelect = (idx: number, value: string) => {
    if (value === '__new__') {
      editLine(idx, { rawMaterialId: null, isNewMaterial: true })
    } else {
      const mat = materials.find(m => m._id === value)
      editLine(idx, {
        rawMaterialId: value,
        isNewMaterial: false,
        proposedName: mat?.name ?? '',
        proposedVarietyKey: mat?.varietyKey ?? '',
        proposedCategory: (mat?.category as InvoiceLine['proposedCategory']) ?? 'grain',
      })
    }
  }

  const confirm = async () => {
    if (!id) return
    setBusy(true); setErr(null)
    try {
      const r = await confirmInvoice(id)
      alert(`${r.materials} materials, ${r.lots} lots created → lots are pending QC`)
      nav('/raw-materials')
    } catch {
      setErr("Couldn't confirm invoice — check the backend connection.")
    } finally {
      setBusy(false)
    }
  }

  const discard = async () => {
    if (!id) return
    if (!window.confirm('Discard this invoice draft? This cannot be undone.')) return
    setBusy(true); setErr(null)
    try {
      await discardInvoice(id)
      nav('/raw-materials/invoices')
    } catch {
      setErr("Couldn't discard invoice — check the backend connection.")
    } finally {
      setBusy(false)
    }
  }

  if (!d) return <div className="p-4 text-sm text-gray-500">Loading invoice…</div>
  const inp = 'border border-gray-200 rounded px-2 py-1 text-sm'
  const locked = d.status !== 'review'

  return (
    <div className="min-h-screen bg-gray-50 p-4 max-w-md mx-auto space-y-3">
      <div className="flex justify-between items-baseline">
        <h1 className="font-semibold text-gray-900">Invoice {d.invoiceNumber}</h1>
        <button onClick={() => nav('/raw-materials/invoices')} className="text-sm text-gray-500">← Invoices</button>
      </div>
      <p className="text-xs text-gray-400">
        {d.vendorName}{d.vendorGstin ? ` · ${d.vendorGstin}` : ''}{d.date ? ` · ${d.date}` : ''} · {d.lines.length} line{d.lines.length !== 1 ? 's' : ''}
        {locked && ` · ${d.status}`}
      </p>

      {d.lines.map((l, i) => (
        <div key={i} className={`bg-white rounded-lg p-3 shadow-sm border-l-4 ${l.isNewMaterial ? 'border-l-amber-400' : 'border-l-gray-200'}`}>
          <div className="flex justify-between items-baseline">
            <p className="text-[11px] text-gray-400 font-mono">
              Line {i + 1} · {l.qty} {l.unit}
              {typeof l.unitCost === 'number' ? ` · ₹${l.unitCost}/unit` : ''}
            </p>
            {l.isNewMaterial && <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-amber-100 text-amber-700">NEW</span>}
          </div>
          <p className="text-[10px] text-gray-400 truncate">{l.description}</p>

          {/* Material match control */}
          <div className="mt-1">
            <label className="text-[10px] text-gray-500 block mb-0.5">Match to raw material</label>
            <select
              className={`${inp} w-full`}
              value={l.rawMaterialId ?? (l.isNewMaterial ? '__new__' : '')}
              disabled={locked}
              onChange={e => handleMaterialSelect(i, e.target.value)}
            >
              <option value="">— select material —</option>
              {materials.map(m => (
                <option key={m._id} value={m._id}>{m.name} ({m.varietyKey})</option>
              ))}
              <option value="__new__">+ New material</option>
            </select>
          </div>

          {/* New-material fields */}
          {l.isNewMaterial && (
            <div className="grid grid-cols-1 gap-1 mt-1">
              <label className="text-[10px] text-gray-500">New material name
                <input className={`${inp} w-full mt-0.5`} value={l.proposedName} disabled={locked}
                  onChange={e => editLine(i, { proposedName: e.target.value })} placeholder="e.g. Ragi Fine" /></label>
              <label className="text-[10px] text-gray-500">Variety key
                <input className={`${inp} w-full mt-0.5`} value={l.proposedVarietyKey} disabled={locked}
                  onChange={e => editLine(i, { proposedVarietyKey: e.target.value })} placeholder="e.g. ragi_fine" /></label>
              <label className="text-[10px] text-gray-500">Category
                <select className={`${inp} w-full mt-0.5`} value={l.proposedCategory} disabled={locked}
                  onChange={e => editLine(i, { proposedCategory: e.target.value as InvoiceLine['proposedCategory'] })}>
                  {CATEGORIES.map(c => <option key={c} value={c}>{c}</option>)}
                </select></label>
            </div>
          )}

          {/* Editable line fields */}
          <div className="grid grid-cols-2 gap-2 mt-1">
            <label className="text-[10px] text-gray-500">Qty
              <input className={`${inp} w-full mt-0.5`} type="number" step="0.001" value={l.qty} disabled={locked}
                onChange={e => editLine(i, { qty: Number(e.target.value) })} placeholder="0" /></label>
            <label className="text-[10px] text-gray-500">Unit cost ₹
              <input className={`${inp} w-full mt-0.5`} type="number" step="0.01" value={l.unitCost ?? ''} disabled={locked}
                onChange={e => editLine(i, { unitCost: e.target.value === '' ? null : Number(e.target.value) })} placeholder="0" /></label>
            <label className="text-[10px] text-gray-500">HSN
              <input className={`${inp} w-full mt-0.5`} value={l.hsn ?? ''} disabled={locked}
                onChange={e => editLine(i, { hsn: e.target.value || undefined })} placeholder="HSN code" /></label>
            <label className="text-[10px] text-gray-500">GST %
              <select className={`${inp} w-full mt-0.5`} value={l.gstRate ?? ''} disabled={locked}
                onChange={e => editLine(i, { gstRate: e.target.value === '' ? null : Number(e.target.value) })}>
                <option value="">—</option>
                {GST_RATES.map(r => <option key={r} value={r}>{r}%</option>)}
              </select></label>
            <label className="text-[10px] text-gray-500 col-span-2">Supplier batch ref
              <input className={`${inp} w-full mt-0.5`} value={l.batchRef ?? ''} disabled={locked}
                onChange={e => editLine(i, { batchRef: e.target.value || null })} placeholder="Vendor's batch / lot no. (optional)" /></label>
          </div>

          {!locked && (
            <div className="flex items-center gap-2 mt-1">
              <button onClick={() => saveLine(i, l)} disabled={savingIdx === i}
                className="text-xs text-blue-600 disabled:opacity-50">
                {savingIdx === i ? 'Saving…' : 'Save line'}
              </button>
              {savedIdx === i && savingIdx === null && <span className="text-xs text-green-600">✓ Saved</span>}
            </div>
          )}
        </div>
      ))}

      {err && <p className="text-xs text-red-600">{err}</p>}

      {!locked && (
        <div className="flex gap-2">
          <button onClick={confirm} disabled={busy}
            className="flex-1 bg-gray-900 text-white rounded-lg py-2.5 text-sm font-semibold disabled:opacity-50">
            {busy ? 'Confirming…' : `Confirm ${d.lines.length} line${d.lines.length !== 1 ? 's' : ''}`}
          </button>
          <button onClick={discard} disabled={busy}
            className="px-4 bg-red-50 text-red-700 border border-red-200 rounded-lg py-2.5 text-sm font-semibold disabled:opacity-50">
            Discard
          </button>
        </div>
      )}
    </div>
  )
}
