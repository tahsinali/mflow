import { useEffect, useState } from 'react'
import { apiGet, apiPost, apiPatch, apiDelete } from '../api/client'

interface RawMaterial {
  _id: string; name: string; varietyKey: string; category: string; unit: string
  unitCost?: number; hsn?: string; gstRate?: number; countryOfOrigin?: string
  preferredVendorId?: string; parLevel: number; amberThreshold: number; redThreshold: number; orderMultiple: number; leadTimeDays: number
  active?: boolean
}
interface Vendor { _id: string; name: string }

const CATEGORIES = ['grain', 'additive', 'other'] as const
const THRESHOLD_LABELS: Record<string, string> = {
  parLevel: 'Par level', amberThreshold: 'Amber threshold', redThreshold: 'Red threshold',
  orderMultiple: 'Order multiple', leadTimeDays: 'Lead time (days)',
}
const EMPTY = {
  name: '', varietyKey: '', category: 'grain' as typeof CATEGORIES[number], unit: 'kg',
  unitCost: '', hsn: '', gstRate: '', countryOfOrigin: 'India', preferredVendorId: '',
  parLevel: 0, amberThreshold: 0, redThreshold: 0, orderMultiple: 1, leadTimeDays: 0,
}

export default function RawMaterialsConfigPage() {
  const [items, setItems] = useState<RawMaterial[]>([])
  const [vendors, setVendors] = useState<Vendor[]>([])
  const [productKeys, setProductKeys] = useState<string[]>([])
  const [form, setForm] = useState({ ...EMPTY })
  const [err, setErr] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [editing, setEditing] = useState<string | null>(null)
  const [editForm, setEditForm] = useState<Partial<RawMaterial>>({})
  const [deleteError, setDeleteError] = useState<string | null>(null)
  const [reactivateError, setReactivateError] = useState<string | null>(null)
  const [deactivatedRefs, setDeactivatedRefs] = useState<Record<string, { jobs: number; adjustments: number; blendUses: number }>>({})

  const load = async () => {
    const [r, v, p] = await Promise.all([
      apiGet<{ items: RawMaterial[] }>('/raw-materials?includeInactive=1'),
      apiGet<{ vendors: Vendor[] }>('/materials/vendors'),
      apiGet<{ productKey: string }[]>('/product-config'),
    ])
    setItems(r.items); setVendors(v.vendors)
    const keys = [...new Set(p.map(c => c.productKey))].sort()
    setProductKeys(keys)
  }
  useEffect(() => { load() }, [])

  const add = async () => {
    setErr(null)
    if (!form.name.trim() || !form.varietyKey.trim()) { setErr('Name and variety key are required.'); return }
    setSaving(true)
    try {
      await apiPost('/raw-materials', {
        name: form.name.trim(), varietyKey: form.varietyKey.trim(), category: form.category, unit: form.unit.trim() || 'kg',
        unitCost: form.unitCost === '' ? undefined : Number(form.unitCost),
        hsn: form.hsn.trim() || undefined, gstRate: form.gstRate === '' ? undefined : Number(form.gstRate),
        countryOfOrigin: form.countryOfOrigin.trim() || undefined, preferredVendorId: form.preferredVendorId || undefined,
        parLevel: Number(form.parLevel), amberThreshold: Number(form.amberThreshold),
        redThreshold: Number(form.redThreshold), orderMultiple: Number(form.orderMultiple),
        leadTimeDays: Number(form.leadTimeDays),
      })
      setForm({ ...EMPTY }); await load()
    } catch (e: unknown) { setErr(e instanceof Error ? e.message : 'Failed to save.') } finally { setSaving(false) }
  }

  const saveEdit = async (id: string) => {
    try {
      await apiPatch(`/raw-materials/${id}`, {
        name: editForm.name?.trim(), unitCost: editForm.unitCost, hsn: editForm.hsn, gstRate: editForm.gstRate,
        countryOfOrigin: editForm.countryOfOrigin, preferredVendorId: editForm.preferredVendorId || undefined,
        parLevel: editForm.parLevel, amberThreshold: editForm.amberThreshold,
        redThreshold: editForm.redThreshold, orderMultiple: editForm.orderMultiple,
        leadTimeDays: editForm.leadTimeDays,
      })
      setEditing(null); setEditForm({}); await load()
    } catch (e: unknown) { setErr(e instanceof Error ? e.message : 'Failed to update.') }
  }

  const deleteRawMaterial = async (id: string, name: string) => {
    if (!window.confirm(`Delete "${name}"? If it has any stock or PO history it will be deactivated (hidden but kept for records) instead of removed.`)) return
    setDeleteError(null)
    try {
      const res = await apiDelete<{ deleted?: boolean; deactivated?: boolean; refs?: { jobs: number; adjustments: number; blendUses: number } }>(`/raw-materials/${id}`)
      if (res.deactivated && res.refs) {
        setDeactivatedRefs(prev => ({ ...prev, [id]: res.refs! }))
      }
      setEditing(null); setEditForm({})
      await load()
      if (res.deleted) window.alert(`"${name}" deleted.`)
    } catch {
      setDeleteError(`Failed to delete "${name}". Check your permissions or try again.`)
    }
  }

  const reactivateRawMaterial = async (id: string, name: string) => {
    setReactivateError(null)
    try {
      await apiPost(`/raw-materials/${id}/reactivate`, {})
      await load()
    } catch {
      setReactivateError(`Failed to reactivate "${name}". Check your permissions or try again.`)
    }
  }

  const vendorName = (id?: string) => vendors.find(v => v._id === id)?.name ?? '—'

  return (
    <div className="min-h-screen bg-gray-50 p-4 space-y-4 max-w-2xl mx-auto">
      <h1 className="font-semibold text-gray-900">Raw Materials Config</h1>
      <a href="/admin" className="text-sm text-blue-600">← System Admin</a>

      {deleteError && (
        <div className="bg-red-50 border border-red-200 rounded-lg p-3 text-sm text-red-700">{deleteError}</div>
      )}
      {reactivateError && (
        <div className="bg-red-50 border border-red-200 rounded-lg p-3 text-sm text-red-700">{reactivateError}</div>
      )}

      <div className="bg-white rounded-lg p-4 shadow-sm space-y-2">
        <p className="font-semibold text-sm">Add raw material</p>
        <div className="grid grid-cols-2 gap-2">
          <label className="text-xs text-gray-500">Name
            <input value={form.name} onChange={e => setForm(f => ({ ...f, name: e.target.value }))}
              placeholder="e.g. Wheat Sharbati" className="mt-0.5 w-full border border-gray-200 rounded-lg px-3 py-2 text-sm" /></label>
          <label className="text-xs text-gray-500">Variety key
            <select value={form.varietyKey} onChange={e => setForm(f => ({ ...f, varietyKey: e.target.value }))}
              className="mt-0.5 w-full border border-gray-200 rounded-lg px-3 py-2 text-sm">
              <option value="">Select a product</option>
              {productKeys.map(k => <option key={k} value={k}>{k}</option>)}
            </select></label>
          <label className="text-xs text-gray-500">Category
            <select value={form.category} onChange={e => setForm(f => ({ ...f, category: e.target.value as typeof CATEGORIES[number] }))}
              className="mt-0.5 w-full border border-gray-200 rounded-lg px-3 py-2 text-sm">
              {CATEGORIES.map(c => <option key={c} value={c}>{c}</option>)}
            </select></label>
          <label className="text-xs text-gray-500">Unit
            <input value={form.unit} onChange={e => setForm(f => ({ ...f, unit: e.target.value }))}
              placeholder="kg" className="mt-0.5 w-full border border-gray-200 rounded-lg px-3 py-2 text-sm" /></label>
        </div>
        <p className="text-xs font-medium text-gray-500 pt-1">Price catalogue</p>
        <div className="grid grid-cols-3 gap-2">
          <label className="text-xs text-gray-500">Unit cost ₹
            <input type="number" min={0} value={form.unitCost} onChange={e => setForm(f => ({ ...f, unitCost: e.target.value }))}
              placeholder="0" className="mt-0.5 w-full border border-gray-200 rounded-lg px-3 py-2 text-sm" /></label>
          <label className="text-xs text-gray-500">HSN
            <input value={form.hsn} onChange={e => setForm(f => ({ ...f, hsn: e.target.value }))}
              placeholder="HSN code" className="mt-0.5 w-full border border-gray-200 rounded-lg px-3 py-2 text-sm" /></label>
          <label className="text-xs text-gray-500">GST %
            <input type="number" min={0} value={form.gstRate} onChange={e => setForm(f => ({ ...f, gstRate: e.target.value }))}
              placeholder="0" className="mt-0.5 w-full border border-gray-200 rounded-lg px-3 py-2 text-sm" /></label>
        </div>
        <label className="text-xs text-gray-500">Preferred vendor
          <select value={form.preferredVendorId} onChange={e => setForm(f => ({ ...f, preferredVendorId: e.target.value }))}
            className="mt-0.5 w-full border border-gray-200 rounded-lg px-3 py-2 text-sm">
            <option value="">None</option>
            {vendors.map(v => <option key={v._id} value={v._id}>{v.name}</option>)}
          </select></label>
        <p className="text-xs font-medium text-gray-500 pt-1">Thresholds &amp; reorder</p>
        <div className="grid grid-cols-4 gap-2">
          {(['parLevel', 'amberThreshold', 'redThreshold', 'orderMultiple', 'leadTimeDays'] as const).map(k => (
            <label key={k} className="text-xs text-gray-500">{THRESHOLD_LABELS[k]}
              <input type="number" min={0} value={form[k]} onChange={e => setForm(f => ({ ...f, [k]: Number(e.target.value) }))}
                className="mt-0.5 w-full border border-gray-200 rounded-lg px-2 py-2 text-sm" /></label>
          ))}
        </div>
        {err && <p className="text-xs text-red-600">{err}</p>}
        <button onClick={add} disabled={saving}
          className="w-full bg-gray-900 text-white rounded-lg py-2.5 text-sm font-semibold disabled:opacity-40">
          {saving ? 'Saving…' : 'Add raw material'}</button>
      </div>

      {items.length > 0 && (
        <div className="bg-white rounded-lg p-4 shadow-sm space-y-2">
          <p className="text-xs font-medium text-gray-500">Configured raw materials</p>
          {items.map(m => {
            const isInactive = m.active === false
            return (
              <div key={m._id} className={`py-2 border-t first:border-t-0 ${isInactive ? 'opacity-60' : ''}`}>
                {/* Inactive: show deactivated banner + reactivate only */}
                {isInactive ? (
                  <div className="flex justify-between items-start">
                    <div>
                      <p className="text-sm font-medium text-gray-400">{m.name} <span className="text-xs text-gray-400">{m.varietyKey}</span></p>
                      <div className="mt-1 flex items-center gap-2 flex-wrap">
                        {deactivatedRefs[m._id] ? (
                          <span className="inline-block rounded bg-gray-100 text-gray-600 text-[10px] font-medium px-1.5 py-0.5">
                            Deactivated — {deactivatedRefs[m._id].jobs} jobs / {deactivatedRefs[m._id].adjustments} adjustments / {deactivatedRefs[m._id].blendUses} blend uses reference it
                          </span>
                        ) : (
                          <span className="inline-block rounded bg-gray-100 text-gray-600 text-[10px] font-medium px-1.5 py-0.5">
                            Deactivated — referenced by existing data
                          </span>
                        )}
                        <button
                          onClick={() => reactivateRawMaterial(m._id, m.name)}
                          className="text-xs text-blue-600 font-medium"
                        >Reactivate</button>
                      </div>
                    </div>
                  </div>
                ) : editing === m._id ? (
                  <div className="space-y-2">
                    <div className="grid grid-cols-3 gap-2">
                      <label className="text-xs text-gray-500 col-span-3">Name
                        <input value={editForm.name ?? ''} onChange={e => setEditForm(f => ({ ...f, name: e.target.value }))}
                          className="mt-0.5 w-full border border-gray-200 rounded-lg px-2 py-2 text-sm" /></label>
                      <label className="text-xs text-gray-500">Unit cost ₹
                        <input type="number" value={editForm.unitCost ?? 0} onChange={e => setEditForm(f => ({ ...f, unitCost: Number(e.target.value) }))}
                          className="mt-0.5 w-full border border-gray-200 rounded-lg px-2 py-2 text-sm" /></label>
                      <label className="text-xs text-gray-500">HSN
                        <input value={editForm.hsn ?? ''} onChange={e => setEditForm(f => ({ ...f, hsn: e.target.value }))}
                          className="mt-0.5 w-full border border-gray-200 rounded-lg px-2 py-2 text-sm" /></label>
                      <label className="text-xs text-gray-500">GST %
                        <input type="number" value={editForm.gstRate ?? 0} onChange={e => setEditForm(f => ({ ...f, gstRate: Number(e.target.value) }))}
                          className="mt-0.5 w-full border border-gray-200 rounded-lg px-2 py-2 text-sm" /></label>
                    </div>
                    <div className="grid grid-cols-3 gap-2">
                      {(['parLevel', 'amberThreshold', 'redThreshold', 'orderMultiple', 'leadTimeDays'] as const).map(k => (
                        <label key={k} className="text-xs text-gray-500">{THRESHOLD_LABELS[k]}
                          <input type="number" min={0} value={editForm[k] ?? 0} onChange={e => setEditForm(f => ({ ...f, [k]: Number(e.target.value) }))}
                            className="mt-0.5 w-full border border-gray-200 rounded-lg px-2 py-2 text-sm" /></label>
                      ))}
                    </div>
                    <div className="grid grid-cols-2 gap-2">
                      <button onClick={() => saveEdit(m._id)} className="bg-blue-600 text-white rounded-lg py-2 text-sm">Save</button>
                      <button onClick={() => { setEditing(null); setEditForm({}) }} className="border rounded-lg py-2 text-sm">Cancel</button>
                    </div>
                    <button
                      onClick={() => deleteRawMaterial(m._id, m.name)}
                      className="w-full border border-red-300 text-red-600 rounded-lg py-2 text-sm"
                    >
                      Delete raw material
                    </button>
                  </div>
                ) : (
                  <div className="flex justify-between items-start">
                    <div>
                      <p className="text-sm font-medium text-gray-900">{m.name} <span className="text-xs text-gray-400">{m.varietyKey}</span></p>
                      <p className="text-xs text-gray-500">{m.category} · {m.unit}{m.unitCost != null && ` · ₹${m.unitCost}`}{m.gstRate != null && ` · ${m.gstRate}% GST`}{m.hsn && ` · HSN ${m.hsn}`}</p>
                      <p className="text-xs text-gray-400">par {m.parLevel} · amber {m.amberThreshold} · red {m.redThreshold} · ×{m.orderMultiple} · lead {m.leadTimeDays}d{m.preferredVendorId && ` · ${vendorName(m.preferredVendorId)}`}</p>
                    </div>
                    <button onClick={() => { setEditing(m._id); setEditForm({ name: m.name, unitCost: m.unitCost, hsn: m.hsn, gstRate: m.gstRate, countryOfOrigin: m.countryOfOrigin, preferredVendorId: m.preferredVendorId, parLevel: m.parLevel, amberThreshold: m.amberThreshold, redThreshold: m.redThreshold, orderMultiple: m.orderMultiple, leadTimeDays: m.leadTimeDays }) }}
                      className="text-xs text-blue-600 shrink-0 ml-2">Edit</button>
                  </div>
                )}
              </div>
            )
          })}
        </div>
      )}
      {items.length === 0 && <p className="text-sm text-gray-400">No raw materials yet.</p>}
    </div>
  )
}
