import { useEffect, useMemo, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { apiGet, apiPost } from '../api/client'

interface ProductConfig { productKey: string; shortName?: string }
type Category = 'flour' | 'spice' | 'mix'

export default function CreateJobPage() {
  const nav = useNavigate()
  const [configs, setConfigs] = useState<ProductConfig[]>([])

  const [product, setProduct] = useState('')
  const [grainVariety, setGrainVariety] = useState('')
  const [productCategory, setCategory] = useState<Category>('flour')
  const [clientName, setClient] = useState('')
  const [poNumber, setPo] = useState('')
  const [deliveryDeadline, setDispatch] = useState('')
  const [priority, setPriority] = useState('normal')
  const [packForm, setPackForm] = useState<'pouch' | 'jar'>('pouch')
  const [packSizeGrams, setPackSize] = useState('')
  const [targetUnits, setUnits] = useState('')
  const [outsourced, setOutsourced] = useState(false)
  const [outsourcedTouched, setTouched] = useState(false)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)

  useEffect(() => { apiGet<ProductConfig[]>('/product-config').then(setConfigs).catch(() => {}) }, [])

  // Outsourced follows the category default (spice → on) until the user toggles it.
  useEffect(() => { if (!outsourcedTouched) setOutsourced(productCategory === 'spice') }, [productCategory, outsourcedTouched])

  const qty = useMemo(() => {
    const u = Number(targetUnits), g = Number(packSizeGrams)
    return Number.isFinite(u) && Number.isFinite(g) && u > 0 && g > 0 ? (u * g) / 1000 : 0
  }, [targetUnits, packSizeGrams])

  const valid = product.trim() && grainVariety && deliveryDeadline && qty > 0

  const submit = async () => {
    setErr(null)
    if (!valid) { setErr('Fill product, variety, dispatch date, and packing (units × size).'); return }
    setBusy(true)
    try {
      await apiPost('/jobs', {
        product: product.trim(), grainVariety, productCategory,
        clientName: clientName.trim(), poNumber: poNumber.trim(),
        deliveryDeadline, priority,
        packForm, packSizeGrams: Number(packSizeGrams), targetUnits: Number(targetUnits),
        qty, unit: 'kg', outsourced,
      })
      nav('/admin')
    } catch { setErr("Couldn't create the job — check your permissions and inputs.") }
    finally { setBusy(false) }
  }

  const field = 'w-full border border-gray-200 rounded-lg px-3 py-2 text-sm'
  const label = 'block text-xs font-medium text-gray-500 mb-1'

  return (
    <div className="min-h-screen bg-gray-50 p-4 max-w-md mx-auto space-y-3">
      <div className="flex items-center justify-between">
        <h1 className="font-semibold text-gray-900">Create Job</h1>
        <button onClick={() => nav('/admin')} className="text-sm text-gray-500">Cancel</button>
      </div>

      <div className="bg-white rounded-lg p-4 shadow-sm space-y-3">
        <div><label className={label}>Product name</label>
          <input className={field} value={product} onChange={e => setProduct(e.target.value)} placeholder="e.g. Sharbati Atta 1kg" /></div>

        <div className="grid grid-cols-2 gap-3">
          <div><label className={label}>Grain variety</label>
            <select className={field} value={grainVariety} onChange={e => setGrainVariety(e.target.value)}>
              <option value="">Select…</option>
              {configs.map(c => <option key={c.productKey} value={c.productKey}>{c.shortName || c.productKey}</option>)}
            </select></div>
          <div><label className={label}>Category</label>
            <select className={field} value={productCategory} onChange={e => setCategory(e.target.value as Category)}>
              <option value="flour">flour</option><option value="spice">spice</option><option value="mix">mix</option>
            </select></div>
        </div>

        <div className="grid grid-cols-2 gap-3">
          <div><label className={label}>Client</label>
            <input className={field} value={clientName} onChange={e => setClient(e.target.value)} placeholder="e.g. FirstClub" /></div>
          <div><label className={label}>PO # (optional)</label>
            <input className={field} value={poNumber} onChange={e => setPo(e.target.value)} /></div>
        </div>

        <div className="grid grid-cols-2 gap-3">
          <div><label className={label}>Dispatch date</label>
            <input type="date" className={field} value={deliveryDeadline} onChange={e => setDispatch(e.target.value)} /></div>
          <div><label className={label}>Priority</label>
            <select className={field} value={priority} onChange={e => setPriority(e.target.value)}>
              <option value="urgent">urgent</option><option value="normal">normal</option><option value="low">low</option>
            </select></div>
        </div>
      </div>

      <div className="bg-white rounded-lg p-4 shadow-sm space-y-3">
        <p className="text-xs font-medium text-gray-500 uppercase tracking-wide">Packing (SKU)</p>
        <div className="grid grid-cols-3 gap-3">
          <div><label className={label}>Form</label>
            <select className={field} value={packForm} onChange={e => setPackForm(e.target.value as 'pouch' | 'jar')}>
              <option value="pouch">pouch</option><option value="jar">jar</option>
            </select></div>
          <div><label className={label}>Pack size (g)</label>
            <input type="number" className={field} value={packSizeGrams} onChange={e => setPackSize(e.target.value)} placeholder="1000" /></div>
          <div><label className={label}>Units</label>
            <input type="number" className={field} value={targetUnits} onChange={e => setUnits(e.target.value)} placeholder="100" /></div>
        </div>
        <p className="text-xs text-gray-400">Flour needed: <span className="font-semibold text-gray-700">{qty || '—'} kg</span> (units × size)</p>
      </div>

      <div className={`rounded-lg p-4 shadow-sm border ${outsourced ? 'bg-purple-50 border-purple-200' : 'bg-white border-transparent'}`}>
        <label className="flex items-center gap-3 cursor-pointer">
          <input type="checkbox" checked={outsourced} onChange={e => { setTouched(true); setOutsourced(e.target.checked) }} className="h-4 w-4" />
          <span className="text-sm font-medium text-gray-900">Outsourced</span>
        </label>
        <p className="text-xs text-gray-500 mt-1">
          {outsourced
            ? 'Vendor delivers ready-to-pack flour — milling & sieving are skipped; floor starts at receive → incoming check.'
            : 'In-house: full milling → sieving → packing flow.'}
          {productCategory === 'spice' && !outsourcedTouched && ' (default for spice)'}
        </p>
      </div>

      {err && <p className="text-xs text-red-600">{err}</p>}
      <button onClick={submit} disabled={busy || !valid}
        className="w-full bg-gray-900 text-white rounded-lg py-2.5 text-sm font-semibold disabled:opacity-50">
        {busy ? 'Creating…' : 'Create job'}</button>
    </div>
  )
}
