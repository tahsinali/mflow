// frontend/src/intake/WhiteLabelIntakePage.tsx
import { useEffect, useState } from 'react'
import { apiGet, apiPost } from '../api/client'
import PoWorkbench, { type PoItem } from '../po/PoWorkbench'

interface SkuEntry { _id: string; clientSku: string; productLabel: string }
interface Vendor { _id: string; name: string }

const EMPTY_FORM = { clientSku: '', productLabel: '', qty: '', batchCode: '', vendorId: '', supplierBatchRef: '', unitCost: '' }

// White-label PO line-items = outsourced SKUs (ClientSkuMapping id). Same catalog the receipt uses.
const loadPoItems = async (): Promise<PoItem[]> => {
  const skus = await apiGet<SkuEntry[]>('/sku-catalog/outsourced')
  return (skus ?? []).map(s => ({ id: s._id, name: `${s.productLabel} (${s.clientSku})` }))
}

export default function WhiteLabelIntakePage() {
  const [skus, setSkus] = useState<SkuEntry[]>([])
  const [vendors, setVendors] = useState<Vendor[]>([])
  const [form, setForm] = useState(EMPTY_FORM)
  const [msg, setMsg] = useState<string | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const load = async () => {
    const [catalog, v] = await Promise.all([
      apiGet<SkuEntry[]>('/sku-catalog/outsourced'),
      apiGet<{ vendors: Vendor[] }>('/materials/vendors'),
    ])
    setSkus(catalog)
    setVendors(v.vendors)
  }
  useEffect(() => { load() }, [])

  const handleSkuChange = (clientSku: string) => {
    const match = skus.find(s => s.clientSku === clientSku)
    setForm(f => ({ ...f, clientSku, productLabel: match?.productLabel ?? '' }))
  }

  const submit = async () => {
    setErr(null); setMsg(null)
    if (!form.clientSku) { setErr('Select a SKU.'); return }
    if (!(Number(form.qty) > 0)) { setErr('Enter a positive quantity.'); return }
    if (!form.batchCode.trim()) { setErr('Batch code is required.'); return }
    setBusy(true)
    try {
      await apiPost('/finished-goods/white-label-receipt', {
        clientSku: form.clientSku,
        productLabel: form.productLabel || form.clientSku,
        qty: Number(form.qty),
        batchCode: form.batchCode.trim(),
        vendorId: form.vendorId || undefined,
        supplierBatchRef: form.supplierBatchRef.trim() || undefined,
        unitCost: form.unitCost === '' ? undefined : Number(form.unitCost),
      })
      setMsg('White-label goods received into finished goods stock.')
      setForm(EMPTY_FORM)
      await load()
    } catch (e: any) { setErr(String(e?.message ?? 'Failed.')) } finally { setBusy(false) }
  }

  const inp = 'mt-0.5 w-full border border-gray-200 rounded-lg px-3 py-2 text-sm'
  return (
    <div className="min-h-screen bg-gray-50 p-4 max-w-2xl mx-auto space-y-4">
      <h1 className="font-semibold text-gray-900">White-Labeled Goods</h1>
      <p className="text-xs text-gray-400">Outsourced finished goods bought in from a supplier and received directly into FG stock.</p>

      {/* Direct receipt (no PO) */}
      <div className="bg-white rounded-lg p-4 shadow-sm space-y-2 max-w-md">
        <p className="text-sm font-medium text-gray-700">Receive stock directly</p>
        <label className="text-xs text-gray-500">SKU
          <select value={form.clientSku} onChange={e => handleSkuChange(e.target.value)} className={inp}>
            <option value="">Select outsourced SKU</option>
            {skus.map(s => <option key={s._id} value={s.clientSku}>{s.productLabel} ({s.clientSku})</option>)}
          </select>
        </label>
        <div className="grid grid-cols-2 gap-2">
          <label className="text-xs text-gray-500">Quantity (units)
            <input type="number" min={0} value={form.qty} onChange={e => setForm(f => ({ ...f, qty: e.target.value }))} className={inp} /></label>
          <label className="text-xs text-gray-500">Unit cost ₹/unit
            <input type="number" min={0} value={form.unitCost} onChange={e => setForm(f => ({ ...f, unitCost: e.target.value }))} className={inp} /></label>
        </div>
        <label className="text-xs text-gray-500">Batch code <span className="text-red-500">*</span>
          <input value={form.batchCode} onChange={e => setForm(f => ({ ...f, batchCode: e.target.value }))} placeholder="Code on the incoming goods" className={inp} /></label>
        <label className="text-xs text-gray-500">Vendor
          <select value={form.vendorId} onChange={e => setForm(f => ({ ...f, vendorId: e.target.value }))} className={inp}>
            <option value="">None</option>
            {vendors.map(v => <option key={v._id} value={v._id}>{v.name}</option>)}
          </select>
        </label>
        <label className="text-xs text-gray-500">Supplier lot / batch ref
          <input value={form.supplierBatchRef} onChange={e => setForm(f => ({ ...f, supplierBatchRef: e.target.value }))} className={inp} /></label>
        {err && <p className="text-xs text-red-600">{err}</p>}
        {msg && <p className="text-xs text-green-600">{msg}</p>}
        <button onClick={submit} disabled={busy} className="w-full bg-gray-900 text-white rounded-lg py-2.5 text-sm font-semibold disabled:opacity-40">
          {busy ? 'Receiving…' : 'Receive into stock'}
        </button>
      </div>

      {/* Purchase orders (raise → approve → order; receive back here via the form above) */}
      <PoWorkbench embedded config={{
        title: 'Purchase Orders',
        apiBase: '/white-label/po',
        itemNoun: 'SKU',
        qtyLabel: 'Units',
        loadItems: loadPoItems,
        receiveMode: 'whitelabel',
        receiveHint: 'Books the goods into finished-goods stock against this PO.',
      }} />
    </div>
  )
}
