import { useEffect, useState } from 'react'
import { apiGet, apiPost } from '../api/client'

interface Vendor { _id: string; name: string }
const EMPTY = { name: '', address: '', gstin: '', contact: '' }

// Vendors are shared across every material type (raw grains, additives, packing, intermediate), so they
// live in their own admin page rather than under packing-materials config. Set a material's preferred
// vendor from its own config page; this is where vendors are created + listed.
export default function VendorsPage() {
  const [vendors, setVendors] = useState<Vendor[]>([])
  const [form, setForm] = useState({ ...EMPTY })
  const [err, setErr] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)

  const load = async () => {
    const r = await apiGet<{ vendors: Vendor[] }>('/materials/vendors')
    setVendors(r.vendors)
  }
  useEffect(() => { load() }, [])

  const add = async () => {
    setErr(null)
    if (!form.name.trim()) { setErr('Vendor name is required.'); return }
    setSaving(true)
    try {
      await apiPost('/materials/vendors', {
        name: form.name.trim(),
        address: form.address.trim() || undefined,
        gstin: form.gstin.trim() || undefined,
        contact: form.contact.trim() || undefined,
      })
      setForm({ ...EMPTY }); await load()
    } catch (e: unknown) {
      setErr(e instanceof Error ? e.message : 'Failed to save vendor.')
    } finally { setSaving(false) }
  }

  const inp = 'mt-0.5 w-full border border-gray-200 rounded-lg px-3 py-2 text-sm'
  return (
    <div className="min-h-screen bg-gray-50 p-4 max-w-2xl mx-auto space-y-4">
      <h1 className="font-semibold text-gray-900">Vendors</h1>
      <a href="/admin" className="text-sm text-blue-600">← System Admin</a>
      <p className="text-xs text-gray-400">Suppliers for all material types — raw grains, additives, packing, intermediate. Set a material's preferred vendor from its own config page.</p>

      {/* Add vendor */}
      <div className="bg-white rounded-lg p-4 shadow-sm space-y-2">
        <p className="font-semibold text-sm">Add vendor</p>
        <label className="text-xs text-gray-500 block">Vendor name
          <input value={form.name} onChange={e => setForm(f => ({ ...f, name: e.target.value }))} placeholder="e.g. Rainier Foods" className={inp} />
        </label>
        <label className="text-xs text-gray-500 block">Address <span className="text-gray-400">(optional)</span>
          <input value={form.address} onChange={e => setForm(f => ({ ...f, address: e.target.value }))} className={inp} />
        </label>
        <div className="grid grid-cols-2 gap-2">
          <label className="text-xs text-gray-500">GSTIN <span className="text-gray-400">(optional)</span>
            <input value={form.gstin} onChange={e => setForm(f => ({ ...f, gstin: e.target.value }))} className={inp} />
          </label>
          <label className="text-xs text-gray-500">Contact <span className="text-gray-400">(optional)</span>
            <input value={form.contact} onChange={e => setForm(f => ({ ...f, contact: e.target.value }))} className={inp} />
          </label>
        </div>
        {err && <p className="text-xs text-red-600">{err}</p>}
        <button onClick={add} disabled={saving} className="w-full bg-gray-900 text-white rounded-lg py-2.5 text-sm font-semibold disabled:opacity-40">{saving ? 'Saving…' : 'Add vendor'}</button>
      </div>

      {/* Vendor list */}
      {vendors.length > 0 && (
        <div className="bg-white rounded-lg p-4 shadow-sm">
          <p className="text-xs font-medium text-gray-500 mb-2">Vendors ({vendors.length})</p>
          {vendors.map(v => (
            <div key={v._id} className="py-1.5 border-t first:border-t-0 text-sm text-gray-700">{v.name}</div>
          ))}
        </div>
      )}
    </div>
  )
}
