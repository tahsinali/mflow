import { useEffect, useState } from 'react'
import { apiGet, apiPost, apiPatch, apiPut, apiDelete } from '../api/client'

interface Material {
  _id: string
  category: string
  name: string
  size?: string
  productSku?: string
  tracking: 'derived' | 'manual'
  unit: string
  onHand: number
  status: 'ok' | 'amber' | 'red' | 'out'
  parLevel: number
  amberThreshold: number
  redThreshold: number
  orderMultiple: number
  leadTimeDays: number
  unitCost?: number
  preferredVendorId?: string
}

interface Vendor {
  _id: string
  name: string
}

interface NeedsBomItem {
  clientSku: string
  message: string
}

interface BomLine {
  materialId: string
  qty: number
  isDefault: boolean
}

const CATEGORIES = ['printed_pouch', 'blank_pouch', 'jar', 'front_label', 'back_label', 'jar_label', 'consumable'] as const
const TRACKING_OPTS = ['derived', 'manual'] as const

const CATEGORY_LABELS: Record<typeof CATEGORIES[number], string> = {
  printed_pouch: 'Printed pouch', blank_pouch: 'Blank pouch', jar: 'Jar',
  front_label: 'Front label', back_label: 'Back label', jar_label: 'Jar label', consumable: 'Consumable',
}
const TRACKING_LABELS: Record<typeof TRACKING_OPTS[number], string> = {
  derived: 'Derived (from packing)', manual: 'Manual (staff-flagged)',
}

const EMPTY_MATERIAL = {
  category: 'printed_pouch' as typeof CATEGORIES[number],
  name: '',
  size: '',
  productSku: '',
  tracking: 'derived' as typeof TRACKING_OPTS[number],
  unit: 'pcs',
  preferredVendorId: '',
  parLevel: 0,
  amberThreshold: 0,
  redThreshold: 0,
  orderMultiple: 1,
  leadTimeDays: 0,
  unitCost: 0,
}

const EMPTY_VENDOR = {
  name: '',
  address: '',
  gstin: '',
  contact: '',
}

export default function MaterialsConfigPage() {
  const [materials, setMaterials] = useState<Material[]>([])
  const [vendors, setVendors] = useState<Vendor[]>([])

  // Add material form
  const [matForm, setMatForm] = useState({ ...EMPTY_MATERIAL })
  const [matErr, setMatErr] = useState<string | null>(null)
  const [matSaving, setMatSaving] = useState(false)

  // Edit material
  const [editing, setEditing] = useState<string | null>(null)
  const [editForm, setEditForm] = useState<Partial<Material>>({})
  const [editErr, setEditErr] = useState<string | null>(null)
  const [editSaving, setEditSaving] = useState(false)

  // Add vendor form
  const [vendorForm, setVendorForm] = useState({ ...EMPTY_VENDOR })
  const [vendorErr, setVendorErr] = useState<string | null>(null)
  const [vendorSaving, setVendorSaving] = useState(false)

  // BOM editor
  const [needsBom, setNeedsBom] = useState<NeedsBomItem[]>([])
  const [openBomSku, setOpenBomSku] = useState<string | null>(null)
  const [bomLines, setBomLines] = useState<BomLine[]>([])
  const [bomErr, setBomErr] = useState<string | null>(null)
  const [bomSaving, setBomSaving] = useState(false)

  const load = async () => {
    const [matRes, venRes, bomRes] = await Promise.all([
      apiGet<{ items: Material[] }>('/materials'),
      apiGet<{ vendors: Vendor[] }>('/materials/vendors'),
      apiGet<{ items: NeedsBomItem[] }>('/materials/needs-bom'),
    ])
    setMaterials(matRes.items)
    setVendors(venRes.vendors)
    setNeedsBom(bomRes.items)
  }

  const openBomEditor = async (sku: string) => {
    setOpenBomSku(sku)
    setBomErr(null)
    try {
      const res = await apiGet<{ lines: BomLine[] }>(`/materials/bom/${encodeURIComponent(sku)}`)
      setBomLines(res.lines.map(l => ({ materialId: String(l.materialId), qty: l.qty, isDefault: l.isDefault })))
    } catch {
      setBomLines([])
    }
  }

  const addBomLine = () => setBomLines(ls => [...ls, { materialId: '', qty: 1, isDefault: true }])

  const removeBomLine = (i: number) => setBomLines(ls => ls.filter((_, idx) => idx !== i))

  const saveBom = async (sku: string) => {
    setBomErr(null)
    setBomSaving(true)
    try {
      await apiPut(`/materials/bom/${encodeURIComponent(sku)}`, { lines: bomLines })
      setOpenBomSku(null)
      setBomLines([])
      await load()
    } catch (e: unknown) {
      setBomErr(e instanceof Error ? e.message : 'Failed to save BOM.')
    } finally {
      setBomSaving(false)
    }
  }

  useEffect(() => { load() }, [])

  const addMaterial = async () => {
    setMatErr(null)
    if (!matForm.name.trim()) { setMatErr('Name is required.'); return }
    setMatSaving(true)
    try {
      await apiPost('/materials', {
        category: matForm.category,
        name: matForm.name.trim(),
        size: matForm.size.trim() || undefined,
        productSku: matForm.productSku.trim() || undefined,
        tracking: matForm.tracking,
        unit: matForm.unit.trim() || 'pcs',
        preferredVendorId: matForm.preferredVendorId || undefined,
        parLevel: Number(matForm.parLevel),
        amberThreshold: Number(matForm.amberThreshold),
        redThreshold: Number(matForm.redThreshold),
        orderMultiple: Number(matForm.orderMultiple),
        leadTimeDays: Number(matForm.leadTimeDays),
        unitCost: Number(matForm.unitCost),
      })
      setMatForm({ ...EMPTY_MATERIAL })
      await load()
    } catch (e: unknown) {
      setMatErr(e instanceof Error ? e.message : 'Failed to save material.')
    } finally {
      setMatSaving(false)
    }
  }

  const startEdit = (m: Material) => {
    setEditing(m._id)
    setEditForm({
      name: m.name,
      unit: m.unit,
      preferredVendorId: m.preferredVendorId ?? '',
      parLevel: m.parLevel,
      amberThreshold: m.amberThreshold,
      redThreshold: m.redThreshold,
      orderMultiple: m.orderMultiple,
      leadTimeDays: m.leadTimeDays,
      unitCost: m.unitCost ?? 0,
    })
    setEditErr(null)
  }

  const saveEdit = async (id: string) => {
    setEditErr(null)
    if (!editForm.name?.trim()) { setEditErr('Name is required.'); return }
    setEditSaving(true)
    try {
      await apiPatch(`/materials/${id}`, {
        name: editForm.name?.trim(),
        unit: editForm.unit,
        preferredVendorId: editForm.preferredVendorId || undefined,
        parLevel: Number(editForm.parLevel),
        amberThreshold: Number(editForm.amberThreshold),
        redThreshold: Number(editForm.redThreshold),
        orderMultiple: Number(editForm.orderMultiple),
        leadTimeDays: Number(editForm.leadTimeDays),
        unitCost: Number(editForm.unitCost),
      })
      setEditing(null)
      setEditForm({})
      await load()
    } catch (e: unknown) {
      setEditErr(e instanceof Error ? e.message : 'Failed to update material.')
    } finally {
      setEditSaving(false)
    }
  }

  // Delete a material: the backend hard-deletes it only if unused, else deactivates it (keeps history).
  const deleteMaterial = async (id: string, name: string) => {
    if (!window.confirm(`Delete "${name}"? If it has any stock, BOM, or PO history it will be deactivated (hidden but kept for records) instead of removed.`)) return
    setEditErr(null)
    setEditSaving(true)
    try {
      const res = await apiDelete<{ deleted: boolean; deactivated?: boolean }>(`/materials/${id}`)
      setEditing(null)
      setEditForm({})
      await load()
      window.alert(res.deleted ? `"${name}" deleted.` : `"${name}" had history, so it was deactivated (removed from active lists, records preserved).`)
    } catch (e: unknown) {
      setEditErr(e instanceof Error ? e.message : 'Failed to delete material.')
    } finally {
      setEditSaving(false)
    }
  }

  const addVendor = async () => {
    setVendorErr(null)
    if (!vendorForm.name.trim()) { setVendorErr('Vendor name is required.'); return }
    setVendorSaving(true)
    try {
      await apiPost('/materials/vendors', {
        name: vendorForm.name.trim(),
        address: vendorForm.address.trim() || undefined,
        gstin: vendorForm.gstin.trim() || undefined,
        contact: vendorForm.contact.trim() || undefined,
      })
      setVendorForm({ ...EMPTY_VENDOR })
      await load()
    } catch (e: unknown) {
      setVendorErr(e instanceof Error ? e.message : 'Failed to save vendor.')
    } finally {
      setVendorSaving(false)
    }
  }

  const vendorName = (id?: string) => vendors.find(v => v._id === id)?.name ?? '—'

  return (
    <div className="min-h-screen bg-gray-50 p-4 space-y-4 max-w-2xl mx-auto">
      <h1 className="font-semibold text-gray-900">Material Config</h1>
      <a href="/admin" className="text-sm text-blue-600">← System Admin</a>
      <a href="/materials" className="text-sm text-blue-600 ml-3">→ Materials catalog</a>

      {/* ── Add material ── */}
      <div className="bg-white rounded-lg p-4 shadow-sm space-y-2">
        <p className="font-semibold text-sm">Add packing material</p>

        <div className="grid grid-cols-2 gap-2">
          <label className="text-xs text-gray-500">
            Category
            <select
              value={matForm.category}
              onChange={e => setMatForm(f => ({ ...f, category: e.target.value as typeof CATEGORIES[number] }))}
              className="mt-0.5 w-full border border-gray-200 rounded-lg px-3 py-2 text-sm"
            >
              {CATEGORIES.map(c => <option key={c} value={c}>{CATEGORY_LABELS[c]}</option>)}
            </select>
          </label>
          <label className="text-xs text-gray-500">
            Tracking
            <select
              value={matForm.tracking}
              onChange={e => setMatForm(f => ({ ...f, tracking: e.target.value as typeof TRACKING_OPTS[number] }))}
              className="mt-0.5 w-full border border-gray-200 rounded-lg px-3 py-2 text-sm"
            >
              {TRACKING_OPTS.map(t => <option key={t} value={t}>{TRACKING_LABELS[t]}</option>)}
            </select>
          </label>
        </div>

        <label className="text-xs text-gray-500 block">Name
          <input
            value={matForm.name}
            onChange={e => setMatForm(f => ({ ...f, name: e.target.value }))}
            placeholder="e.g. 500g Pouch"
            className="mt-0.5 w-full border border-gray-200 rounded-lg px-3 py-2 text-sm"
          />
        </label>

        <div className="grid grid-cols-2 gap-2">
          <label className="text-xs text-gray-500">Size <span className="text-gray-400">(optional)</span>
            <input
              value={matForm.size}
              onChange={e => setMatForm(f => ({ ...f, size: e.target.value }))}
              placeholder="e.g. 500g"
              className="mt-0.5 w-full border border-gray-200 rounded-lg px-3 py-2 text-sm"
            />
          </label>
          <label className="text-xs text-gray-500">Unit
            <input
              value={matForm.unit}
              onChange={e => setMatForm(f => ({ ...f, unit: e.target.value }))}
              placeholder="e.g. pcs, rolls"
              className="mt-0.5 w-full border border-gray-200 rounded-lg px-3 py-2 text-sm"
            />
          </label>
        </div>

        <label className="text-xs text-gray-500 block">Product SKU <span className="text-gray-400">(optional)</span>
          <input
            value={matForm.productSku}
            onChange={e => setMatForm(f => ({ ...f, productSku: e.target.value }))}
            placeholder="links labels / printed pouch to a product"
            className="mt-0.5 w-full border border-gray-200 rounded-lg px-3 py-2 text-sm"
          />
        </label>

        <label className="text-xs text-gray-500">
          Preferred vendor
          <select
            value={matForm.preferredVendorId}
            onChange={e => setMatForm(f => ({ ...f, preferredVendorId: e.target.value }))}
            className="mt-0.5 w-full border border-gray-200 rounded-lg px-3 py-2 text-sm"
          >
            <option value="">None</option>
            {vendors.map(v => <option key={v._id} value={v._id}>{v.name}</option>)}
          </select>
        </label>

        <p className="text-xs font-medium text-gray-500 pt-1">Thresholds &amp; reorder</p>
        <div className="grid grid-cols-2 gap-2">
          <label className="text-xs text-gray-500">
            Par level
            <input
              type="number" min={0}
              value={matForm.parLevel}
              onChange={e => setMatForm(f => ({ ...f, parLevel: Number(e.target.value) }))}
              className="mt-0.5 w-full border border-gray-200 rounded-lg px-3 py-2 text-sm"
            />
          </label>
          <label className="text-xs text-gray-500">
            Amber threshold
            <input
              type="number" min={0}
              value={matForm.amberThreshold}
              onChange={e => setMatForm(f => ({ ...f, amberThreshold: Number(e.target.value) }))}
              className="mt-0.5 w-full border border-gray-200 rounded-lg px-3 py-2 text-sm"
            />
          </label>
          <label className="text-xs text-gray-500">
            Red threshold
            <input
              type="number" min={0}
              value={matForm.redThreshold}
              onChange={e => setMatForm(f => ({ ...f, redThreshold: Number(e.target.value) }))}
              className="mt-0.5 w-full border border-gray-200 rounded-lg px-3 py-2 text-sm"
            />
          </label>
          <label className="text-xs text-gray-500">
            Order multiple
            <input
              type="number" min={1}
              value={matForm.orderMultiple}
              onChange={e => setMatForm(f => ({ ...f, orderMultiple: Number(e.target.value) }))}
              className="mt-0.5 w-full border border-gray-200 rounded-lg px-3 py-2 text-sm"
            />
          </label>
          <label className="text-xs text-gray-500">
            Lead time (days)
            <input
              type="number" min={0}
              value={matForm.leadTimeDays}
              onChange={e => setMatForm(f => ({ ...f, leadTimeDays: Number(e.target.value) }))}
              className="mt-0.5 w-full border border-gray-200 rounded-lg px-3 py-2 text-sm"
            />
          </label>
          <label className="text-xs text-gray-500">
            Unit cost (₹) <span className="text-gray-400">— for valuation</span>
            <input
              type="number" min={0} step="0.01"
              value={matForm.unitCost}
              onChange={e => setMatForm(f => ({ ...f, unitCost: Number(e.target.value) }))}
              className="mt-0.5 w-full border border-gray-200 rounded-lg px-3 py-2 text-sm"
            />
          </label>
        </div>

        {matErr && <p className="text-xs text-red-600">{matErr}</p>}
        <button
          onClick={addMaterial}
          disabled={matSaving}
          className="w-full bg-gray-900 text-white rounded-lg py-2.5 text-sm font-semibold disabled:opacity-40"
        >
          {matSaving ? 'Saving…' : 'Add material'}
        </button>
      </div>

      {/* ── Existing materials ── */}
      {materials.length > 0 && (
        <div className="bg-white rounded-lg p-4 shadow-sm space-y-2">
          <p className="text-xs font-medium text-gray-500">Configured materials</p>
          {materials.map(m => (
            <div key={m._id} className="py-2 border-t first:border-t-0">
              {editing === m._id ? (
                <div className="space-y-2">
                  <div className="grid grid-cols-2 gap-2">
                    <label className="text-xs text-gray-500">Name
                      <input
                        value={editForm.name ?? ''}
                        onChange={e => setEditForm(f => ({ ...f, name: e.target.value }))}
                        className="mt-0.5 w-full border border-gray-200 rounded-lg px-3 py-2 text-sm"
                      />
                    </label>
                    <label className="text-xs text-gray-500">Unit
                      <input
                        value={editForm.unit ?? ''}
                        onChange={e => setEditForm(f => ({ ...f, unit: e.target.value }))}
                        className="mt-0.5 w-full border border-gray-200 rounded-lg px-3 py-2 text-sm"
                      />
                    </label>
                  </div>
                  <label className="text-xs text-gray-500 block">Preferred vendor
                    <select
                      value={editForm.preferredVendorId ?? ''}
                      onChange={e => setEditForm(f => ({ ...f, preferredVendorId: e.target.value }))}
                      className="mt-0.5 w-full border border-gray-200 rounded-lg px-3 py-2 text-sm"
                    >
                      <option value="">No preferred vendor</option>
                      {vendors.map(v => <option key={v._id} value={v._id}>{v.name}</option>)}
                    </select>
                  </label>
                  <div className="grid grid-cols-2 gap-2">
                    <label className="text-xs text-gray-500">
                      Par level
                      <input type="number" min={0} value={editForm.parLevel ?? 0}
                        onChange={e => setEditForm(f => ({ ...f, parLevel: Number(e.target.value) }))}
                        className="mt-0.5 w-full border border-gray-200 rounded-lg px-3 py-2 text-sm" />
                    </label>
                    <label className="text-xs text-gray-500">
                      Amber threshold
                      <input type="number" min={0} value={editForm.amberThreshold ?? 0}
                        onChange={e => setEditForm(f => ({ ...f, amberThreshold: Number(e.target.value) }))}
                        className="mt-0.5 w-full border border-gray-200 rounded-lg px-3 py-2 text-sm" />
                    </label>
                    <label className="text-xs text-gray-500">
                      Red threshold
                      <input type="number" min={0} value={editForm.redThreshold ?? 0}
                        onChange={e => setEditForm(f => ({ ...f, redThreshold: Number(e.target.value) }))}
                        className="mt-0.5 w-full border border-gray-200 rounded-lg px-3 py-2 text-sm" />
                    </label>
                    <label className="text-xs text-gray-500">
                      Order multiple
                      <input type="number" min={1} value={editForm.orderMultiple ?? 1}
                        onChange={e => setEditForm(f => ({ ...f, orderMultiple: Number(e.target.value) }))}
                        className="mt-0.5 w-full border border-gray-200 rounded-lg px-3 py-2 text-sm" />
                    </label>
                    <label className="text-xs text-gray-500">
                      Lead time (days)
                      <input type="number" min={0} value={editForm.leadTimeDays ?? 0}
                        onChange={e => setEditForm(f => ({ ...f, leadTimeDays: Number(e.target.value) }))}
                        className="mt-0.5 w-full border border-gray-200 rounded-lg px-3 py-2 text-sm" />
                    </label>
                    <label className="text-xs text-gray-500">
                      Unit cost (₹)
                      <input type="number" min={0} step="0.01" value={editForm.unitCost ?? 0}
                        onChange={e => setEditForm(f => ({ ...f, unitCost: Number(e.target.value) }))}
                        className="mt-0.5 w-full border border-gray-200 rounded-lg px-3 py-2 text-sm" />
                    </label>
                  </div>
                  {editErr && <p className="text-xs text-red-600">{editErr}</p>}
                  <div className="grid grid-cols-2 gap-2">
                    <button
                      onClick={() => saveEdit(m._id)}
                      disabled={editSaving}
                      className="bg-blue-600 text-white rounded-lg py-2 text-sm disabled:opacity-40"
                    >
                      {editSaving ? 'Saving…' : 'Save'}
                    </button>
                    <button onClick={() => { setEditing(null); setEditForm({}) }} className="border rounded-lg py-2 text-sm">Cancel</button>
                  </div>
                  <button
                    onClick={() => deleteMaterial(m._id, m.name)}
                    disabled={editSaving}
                    className="w-full border border-red-300 text-red-600 rounded-lg py-2 text-sm disabled:opacity-40"
                  >
                    Delete material
                  </button>
                </div>
              ) : (
                <div className="flex justify-between items-start">
                  <div>
                    <p className="text-sm font-medium text-gray-900">
                      {m.name}
                      {m.size && <span className="ml-1 text-xs text-gray-400">{m.size}</span>}
                    </p>
                    <p className="text-xs text-gray-500">{CATEGORY_LABELS[m.category as typeof CATEGORIES[number]] ?? m.category} · {m.tracking} · {m.unit}</p>
                    <p className="text-xs text-gray-400">
                      par {m.parLevel} · amber {m.amberThreshold} · red {m.redThreshold} · ×{m.orderMultiple} · lead {m.leadTimeDays}d
                      {m.preferredVendorId && ` · ${vendorName(m.preferredVendorId)}`}
                    </p>
                  </div>
                  <button onClick={() => startEdit(m)} className="text-xs text-blue-600 shrink-0 ml-2">Edit</button>
                </div>
              )}
            </div>
          ))}
        </div>
      )}
      {materials.length === 0 && (
        <p className="text-sm text-gray-400">No materials yet.</p>
      )}

      {/* ── Add vendor ── */}
      <div className="bg-white rounded-lg p-4 shadow-sm space-y-2">
        <p className="font-semibold text-sm">Add vendor</p>
        <label className="text-xs text-gray-500 block">Vendor name
          <input
            value={vendorForm.name}
            onChange={e => setVendorForm(f => ({ ...f, name: e.target.value }))}
            placeholder="e.g. Rainier Foods"
            className="mt-0.5 w-full border border-gray-200 rounded-lg px-3 py-2 text-sm"
          />
        </label>
        <label className="text-xs text-gray-500 block">Address <span className="text-gray-400">(optional)</span>
          <input
            value={vendorForm.address}
            onChange={e => setVendorForm(f => ({ ...f, address: e.target.value }))}
            className="mt-0.5 w-full border border-gray-200 rounded-lg px-3 py-2 text-sm"
          />
        </label>
        <div className="grid grid-cols-2 gap-2">
          <label className="text-xs text-gray-500">GSTIN <span className="text-gray-400">(optional)</span>
            <input
              value={vendorForm.gstin}
              onChange={e => setVendorForm(f => ({ ...f, gstin: e.target.value }))}
              className="mt-0.5 w-full border border-gray-200 rounded-lg px-3 py-2 text-sm"
            />
          </label>
          <label className="text-xs text-gray-500">Contact <span className="text-gray-400">(optional)</span>
            <input
              value={vendorForm.contact}
              onChange={e => setVendorForm(f => ({ ...f, contact: e.target.value }))}
              className="mt-0.5 w-full border border-gray-200 rounded-lg px-3 py-2 text-sm"
            />
          </label>
        </div>
        {vendorErr && <p className="text-xs text-red-600">{vendorErr}</p>}
        <button
          onClick={addVendor}
          disabled={vendorSaving}
          className="w-full bg-gray-900 text-white rounded-lg py-2.5 text-sm font-semibold disabled:opacity-40"
        >
          {vendorSaving ? 'Saving…' : 'Add vendor'}
        </button>
      </div>

      {/* ── Vendor list ── */}
      {vendors.length > 0 && (
        <div className="bg-white rounded-lg p-4 shadow-sm">
          <p className="text-xs font-medium text-gray-500 mb-2">Vendors ({vendors.length})</p>
          {vendors.map(v => (
            <div key={v._id} className="py-1.5 border-t first:border-t-0 text-sm text-gray-700">{v.name}</div>
          ))}
        </div>
      )}

      {/* ── SKUs needing a BOM ── */}
      {needsBom.length > 0 && (
        <div className="bg-white rounded-lg p-4 shadow-sm space-y-2">
          <p className="font-semibold text-sm text-amber-700">SKUs needing a BOM ({needsBom.length})</p>
          {needsBom.map(item => (
            <div key={item.clientSku} className="py-2 border-t first:border-t-0">
              {openBomSku === item.clientSku ? (
                <div className="space-y-2">
                  <p className="text-sm font-medium text-gray-800">{item.clientSku}</p>
                  <p className="text-xs text-gray-500">{item.message}</p>
                  {bomLines.map((line, i) => (
                    <div key={i} className="grid grid-cols-[1fr_80px_80px_32px] gap-2 items-center">
                      <select
                        value={line.materialId}
                        onChange={e => setBomLines(ls => ls.map((l, idx) => idx === i ? { ...l, materialId: e.target.value } : l))}
                        className="border border-gray-200 rounded-lg px-2 py-1.5 text-sm"
                      >
                        <option value="">Select material</option>
                        {materials.map(m => (
                          <option key={m._id} value={m._id}>{m.name}{m.size ? ` (${m.size})` : ''}</option>
                        ))}
                      </select>
                      <input
                        type="number" min={0} step={1}
                        value={line.qty}
                        onChange={e => setBomLines(ls => ls.map((l, idx) => idx === i ? { ...l, qty: Number(e.target.value) } : l))}
                        className="border border-gray-200 rounded-lg px-2 py-1.5 text-sm"
                        placeholder="Qty"
                      />
                      <label className="flex items-center gap-1 text-xs text-gray-500 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={line.isDefault}
                          onChange={e => setBomLines(ls => ls.map((l, idx) => idx === i ? { ...l, isDefault: e.target.checked } : l))}
                        />
                        Default
                      </label>
                      <button
                        onClick={() => removeBomLine(i)}
                        className="text-red-500 text-xs font-bold"
                        aria-label="Remove line"
                      >
                        ✕
                      </button>
                    </div>
                  ))}
                  <button
                    onClick={addBomLine}
                    className="text-sm text-blue-600"
                  >
                    + Add line
                  </button>
                  {bomErr && <p className="text-xs text-red-600">{bomErr}</p>}
                  <div className="grid grid-cols-2 gap-2">
                    <button
                      onClick={() => saveBom(item.clientSku)}
                      disabled={bomSaving}
                      className="bg-blue-600 text-white rounded-lg py-2 text-sm disabled:opacity-40"
                    >
                      {bomSaving ? 'Saving…' : 'Save BOM'}
                    </button>
                    <button
                      onClick={() => { setOpenBomSku(null); setBomLines([]); setBomErr(null) }}
                      className="border rounded-lg py-2 text-sm"
                    >
                      Cancel
                    </button>
                  </div>
                </div>
              ) : (
                <div className="flex justify-between items-start">
                  <div>
                    <p className="text-sm font-medium text-gray-900">{item.clientSku}</p>
                    <p className="text-xs text-gray-500">{item.message}</p>
                  </div>
                  <button
                    onClick={() => openBomEditor(item.clientSku)}
                    className="text-xs text-amber-700 font-medium shrink-0 ml-2"
                  >
                    Enter BOM
                  </button>
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
