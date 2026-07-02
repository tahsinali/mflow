// frontend/src/intake/IntermediateIntakePage.tsx
import { useEffect, useState } from 'react'
import { apiGet, apiPost } from '../api/client'
import PoWorkbench, { type PoItem } from '../po/PoWorkbench'

interface Mat { _id: string; name: string; varietyKey: string; category: string }
interface Vendor { _id: string; name: string }

// Intermediate-goods PO line-items = the non-grain bulk materials we buy in and pack in-house
// (grain is milled, not packed as-is). Shared with the direct-receipt form's material picker.
const loadPoItems = async (): Promise<PoItem[]> => {
  const r = await apiGet<{ items: Mat[] }>('/raw-materials')
  return (r.items ?? []).filter(m => m.category !== 'grain').map(m => ({ id: m._id, name: m.name }))
}

export default function IntermediateIntakePage() {
  const [mats, setMats] = useState<Mat[]>([])
  const [vendors, setVendors] = useState<Vendor[]>([])
  // NOTE: backend uses qtyReceived (not receivedKg) — confirmed in routes/rawMaterials.ts:395
  const [form, setForm] = useState({ rawMaterialId: '', qtyReceived: '', vendorId: '', supplierBatchRef: '', unitCost: '' })
  const [msg, setMsg] = useState<string | null>(null); const [err, setErr] = useState<string | null>(null); const [busy, setBusy] = useState(false)

  const load = async () => {
    const [r, v] = await Promise.all([apiGet<{ items: Mat[] }>('/raw-materials'), apiGet<{ vendors: Vendor[] }>('/materials/vendors')])
    setMats(r.items.filter(m => m.category !== 'grain'))   // intermediate-intake = non-grain materials
    setVendors(v.vendors)
  }
  useEffect(() => { load() }, [])

  const submit = async () => {
    setErr(null); setMsg(null)
    if (!form.rawMaterialId || !(Number(form.qtyReceived) > 0)) { setErr('Pick a material and a positive quantity.'); return }
    setBusy(true)
    try {
      await apiPost('/raw-materials/inwarding', {
        rawMaterialId: form.rawMaterialId, qtyReceived: Number(form.qtyReceived),
        vendorId: form.vendorId || undefined, supplierBatchRef: form.supplierBatchRef.trim() || undefined,
        unitCost: form.unitCost === '' ? undefined : Number(form.unitCost),
      })
      setMsg('Stock received into intermediate goods.'); setForm({ rawMaterialId: '', qtyReceived: '', vendorId: '', supplierBatchRef: '', unitCost: '' }); await load()
    } catch (e: any) { setErr(String(e?.message ?? 'Failed.')) } finally { setBusy(false) }
  }

  const inp = 'mt-0.5 w-full border border-gray-200 rounded-lg px-3 py-2 text-sm'
  return (
    <div className="min-h-screen bg-gray-50 p-4 max-w-2xl mx-auto space-y-4">
      <h1 className="font-semibold text-gray-900">Intermediate Goods</h1>
      <p className="text-xs text-gray-400">Receive a bulk pre-ground/loose material we pack in-house (e.g. haldi). Many orders draw from this stock.</p>

      {/* Direct receipt (no PO) */}
      <div className="bg-white rounded-lg p-4 shadow-sm space-y-2 max-w-md">
        <p className="text-sm font-medium text-gray-700">Receive stock directly</p>
        <label className="text-xs text-gray-500">Material
          <select value={form.rawMaterialId} onChange={e => setForm(f => ({ ...f, rawMaterialId: e.target.value }))} className={inp}>
            <option value="">Select material</option>
            {mats.map(m => <option key={m._id} value={m._id}>{m.name} ({m.varietyKey})</option>)}
          </select></label>
        <div className="grid grid-cols-2 gap-2">
          <label className="text-xs text-gray-500">Quantity (kg)
            <input type="number" min={0} value={form.qtyReceived} onChange={e => setForm(f => ({ ...f, qtyReceived: e.target.value }))} className={inp} /></label>
          <label className="text-xs text-gray-500">Unit cost ₹/kg
            <input type="number" min={0} value={form.unitCost} onChange={e => setForm(f => ({ ...f, unitCost: e.target.value }))} className={inp} /></label>
        </div>
        <label className="text-xs text-gray-500">Vendor
          <select value={form.vendorId} onChange={e => setForm(f => ({ ...f, vendorId: e.target.value }))} className={inp}>
            <option value="">None</option>{vendors.map(v => <option key={v._id} value={v._id}>{v.name}</option>)}
          </select></label>
        <label className="text-xs text-gray-500">Supplier lot / batch ref
          <input value={form.supplierBatchRef} onChange={e => setForm(f => ({ ...f, supplierBatchRef: e.target.value }))} className={inp} /></label>
        {err && <p className="text-xs text-red-600">{err}</p>}
        {msg && <p className="text-xs text-green-600">{msg}</p>}
        <button onClick={submit} disabled={busy} className="w-full bg-gray-900 text-white rounded-lg py-2.5 text-sm font-semibold disabled:opacity-40">{busy ? 'Receiving…' : 'Receive into stock'}</button>
      </div>

      {/* Purchase orders (raise → approve → order; receive back here via the form above) */}
      <PoWorkbench embedded config={{
        title: 'Purchase Orders',
        apiBase: '/intermediate-materials/po',
        itemNoun: 'material',
        qtyLabel: 'kg',
        loadItems: loadPoItems,
        receiveMode: 'qty',
        receiveHint: 'Records a receipt against this PO and adds it to intermediate stock.',
      }} />
    </div>
  )
}
