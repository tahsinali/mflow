import { useEffect, useMemo, useState } from 'react'
import { apiGet, apiPost, apiPatch, apiDelete } from '../api/client'
import RecordGrid, { type GridCol } from '../inventory/RecordGrid'
import { countCol, withCount, thresholdCols, vendorCol, thresholdProblem, restatus } from '../inventory/columns'
import PackingStockAlerts from './PackingStockAlerts'

interface Material {
  _id: string
  category: string
  name: string
  size?: string
  productSku?: string
  tracking: 'derived' | 'manual'
  unit: string
  onHand: number
  status: string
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

export default function MaterialsConfigPage() {
  const [materials, setMaterials] = useState<Material[]>([])
  const [vendors, setVendors] = useState<Vendor[]>([])

  // Add material form
  const [matForm, setMatForm] = useState({ ...EMPTY_MATERIAL })
  const [matErr, setMatErr] = useState<string | null>(null)
  const [matSaving, setMatSaving] = useState(false)

  const [adding, setAdding] = useState(false)
  const [listErr, setListErr] = useState<string | null>(null)

  const load = async () => {
    const [matRes, venRes] = await Promise.all([
      apiGet<{ items: Material[] }>('/materials'),
      apiGet<{ vendors: Vendor[] }>('/materials/vendors'),
    ])
    setMaterials(matRes.items)
    setVendors(venRes.vendors)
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

  // Delete a material: the backend hard-deletes it only if unused, else deactivates it (keeps history).
  const deleteMaterial = async (id: string, name: string) => {
    if (!window.confirm(`Delete "${name}"? If it has any stock, BOM, or PO history it will be deactivated (hidden but kept for records) instead of removed.`)) return
    setListErr(null)
    try {
      const res = await apiDelete<{ deleted: boolean; deactivated?: boolean }>(`/materials/${id}`)
      await load()
      window.alert(res.deleted ? `"${name}" deleted.` : `"${name}" had history, so it was deactivated (removed from active lists, records preserved).`)
    } catch (e: unknown) {
      setListErr(e instanceof Error ? e.message : 'Failed to delete material.')
    }
  }
  const cols = useMemo<GridCol<Material>[]>(() => [
    { key: 'name', label: 'Name', kind: 'text', required: true, width: 'min-w-[14rem]' },
    { key: 'category', label: 'Category', kind: 'readonly', width: 'min-w-[7rem]', get: m => CATEGORY_LABELS[m.category as typeof CATEGORIES[number]] ?? m.category },
    { key: 'size', label: 'Size', kind: 'readonly', width: 'min-w-[4.5rem]' },
    { key: 'productSku', label: 'Product SKU', kind: 'readonly', width: 'min-w-[8rem]', title: 'Links labels / printed pouches to a product' },
    { key: 'tracking', label: 'Tracking', kind: 'readonly', width: 'min-w-[5rem]', title: 'derived = drawn down by packing; manual = staff-flagged' },
    { key: 'unit', label: 'Unit', kind: 'text', required: true, width: 'min-w-[4.5rem]' },
    countCol<Material>(),
    ...thresholdCols<Material>(),
    { key: 'unitCost', label: '₹ / unit', kind: 'num', width: 'min-w-[6rem]', title: 'For valuation — 0 means no price set' },
    vendorCol<Material>(vendors),
  ], [vendors])
  const unpricedCount = materials.filter(m => !m.unitCost).length

  return (
    <div className="min-h-screen bg-surface-alt p-4 space-y-4 max-w-[1600px] mx-auto">
      <h1 className="font-semibold text-ink">Packing Materials — Stock Levels &amp; Config</h1>
      <a href="/admin" className="text-sm text-accent">← System Admin</a>

      {/* ── Add material ── */}
      {!adding && (
        <div><button type="button" onClick={() => setAdding(true)} className="rounded-lg bg-ink px-3 py-1.5 text-sm font-semibold text-canvas">+ Add packing material</button></div>
      )}
      {adding && <div className="bg-surface rounded-lg p-4 shadow-sm space-y-2 max-w-2xl">
        <div className="flex items-center justify-between"><p className="font-semibold text-sm">Add packing material</p>
          <button type="button" onClick={() => setAdding(false)} className="text-xs text-ink-soft underline">Close</button></div>

        <div className="grid grid-cols-2 gap-2">
          <label className="text-xs text-ink-soft">
            Category
            <select
              value={matForm.category}
              onChange={e => setMatForm(f => ({ ...f, category: e.target.value as typeof CATEGORIES[number] }))}
              className="mt-0.5 w-full border border-line rounded-lg px-3 py-2 text-sm"
            >
              {CATEGORIES.map(c => <option key={c} value={c}>{CATEGORY_LABELS[c]}</option>)}
            </select>
          </label>
          <label className="text-xs text-ink-soft">
            Tracking
            <select
              value={matForm.tracking}
              onChange={e => setMatForm(f => ({ ...f, tracking: e.target.value as typeof TRACKING_OPTS[number] }))}
              className="mt-0.5 w-full border border-line rounded-lg px-3 py-2 text-sm"
            >
              {TRACKING_OPTS.map(t => <option key={t} value={t}>{TRACKING_LABELS[t]}</option>)}
            </select>
          </label>
        </div>

        <label className="text-xs text-ink-soft block">Name
          <input
            value={matForm.name}
            onChange={e => setMatForm(f => ({ ...f, name: e.target.value }))}
            placeholder="e.g. 500g Pouch"
            className="mt-0.5 w-full border border-line rounded-lg px-3 py-2 text-sm"
          />
        </label>

        <div className="grid grid-cols-2 gap-2">
          <label className="text-xs text-ink-soft">Size <span className="text-ink-faint">(optional)</span>
            <input
              value={matForm.size}
              onChange={e => setMatForm(f => ({ ...f, size: e.target.value }))}
              placeholder="e.g. 500g"
              className="mt-0.5 w-full border border-line rounded-lg px-3 py-2 text-sm"
            />
          </label>
          <label className="text-xs text-ink-soft">Unit
            <input
              value={matForm.unit}
              onChange={e => setMatForm(f => ({ ...f, unit: e.target.value }))}
              placeholder="e.g. pcs, rolls"
              className="mt-0.5 w-full border border-line rounded-lg px-3 py-2 text-sm"
            />
          </label>
        </div>

        <label className="text-xs text-ink-soft block">Product SKU <span className="text-ink-faint">(optional)</span>
          <input
            value={matForm.productSku}
            onChange={e => setMatForm(f => ({ ...f, productSku: e.target.value }))}
            placeholder="links labels / printed pouch to a product"
            className="mt-0.5 w-full border border-line rounded-lg px-3 py-2 text-sm"
          />
        </label>

        <label className="text-xs text-ink-soft">
          Preferred vendor
          <select
            value={matForm.preferredVendorId}
            onChange={e => setMatForm(f => ({ ...f, preferredVendorId: e.target.value }))}
            className="mt-0.5 w-full border border-line rounded-lg px-3 py-2 text-sm"
          >
            <option value="">None</option>
            {vendors.map(v => <option key={v._id} value={v._id}>{v.name}</option>)}
          </select>
        </label>

        <p className="text-xs font-medium text-ink-soft pt-1">Thresholds &amp; reorder</p>
        <div className="grid grid-cols-2 gap-2">
          <label className="text-xs text-ink-soft">
            Par level
            <input
              type="number" min={0}
              value={matForm.parLevel}
              onChange={e => setMatForm(f => ({ ...f, parLevel: Number(e.target.value) }))}
              className="mt-0.5 w-full border border-line rounded-lg px-3 py-2 text-sm"
            />
          </label>
          <label className="text-xs text-ink-soft">
            Amber threshold
            <input
              type="number" min={0}
              value={matForm.amberThreshold}
              onChange={e => setMatForm(f => ({ ...f, amberThreshold: Number(e.target.value) }))}
              className="mt-0.5 w-full border border-line rounded-lg px-3 py-2 text-sm"
            />
          </label>
          <label className="text-xs text-ink-soft">
            Red threshold
            <input
              type="number" min={0}
              value={matForm.redThreshold}
              onChange={e => setMatForm(f => ({ ...f, redThreshold: Number(e.target.value) }))}
              className="mt-0.5 w-full border border-line rounded-lg px-3 py-2 text-sm"
            />
          </label>
          <label className="text-xs text-ink-soft">
            Order multiple
            <input
              type="number" min={1}
              value={matForm.orderMultiple}
              onChange={e => setMatForm(f => ({ ...f, orderMultiple: Number(e.target.value) }))}
              className="mt-0.5 w-full border border-line rounded-lg px-3 py-2 text-sm"
            />
          </label>
          <label className="text-xs text-ink-soft">
            Lead time (days)
            <input
              type="number" min={0}
              value={matForm.leadTimeDays}
              onChange={e => setMatForm(f => ({ ...f, leadTimeDays: Number(e.target.value) }))}
              className="mt-0.5 w-full border border-line rounded-lg px-3 py-2 text-sm"
            />
          </label>
          <label className="text-xs text-ink-soft">
            Unit cost (₹) <span className="text-ink-faint">— for valuation</span>
            <input
              type="number" min={0} step="0.01"
              value={matForm.unitCost}
              onChange={e => setMatForm(f => ({ ...f, unitCost: Number(e.target.value) }))}
              className="mt-0.5 w-full border border-line rounded-lg px-3 py-2 text-sm"
            />
          </label>
        </div>

        {matErr && <p className="text-xs text-bad">{matErr}</p>}
        <button
          onClick={addMaterial}
          disabled={matSaving}
          className="w-full bg-ink text-canvas rounded-lg py-2.5 text-sm font-semibold disabled:opacity-40"
        >
          {matSaving ? 'Saving…' : 'Add material'}
        </button>
      </div>}

      <PackingStockAlerts materials={materials} onChanged={() => void load()} />

      {/* ── Existing materials ── */}
      {unpricedCount > 0 && <p className="text-xs text-warn">{unpricedCount} of {materials.length} materials have no price — sort by ₹ / unit to find them.</p>}
      {listErr && <p className="text-xs text-bad">{listErr}</p>}
      <RecordGrid<Material> rows={materials} cols={cols} nameOf={m => m.name} noun="packing material" csvName="packing-materials"
        patch={withCount('packing', (id, body) => apiPatch(`/materials/${id}`, body))}
        onSaved={(id, ch) => setMaterials(xs => xs.map(x => (x._id === id ? restatus({ ...x, ...ch } as Material) : x)))}
        problem={thresholdProblem}
        actions={m => <button type="button" onClick={() => void deleteMaterial(m._id, m.name)} className="text-xs text-bad opacity-60 hover:opacity-100">Delete</button>} />
    </div>
  )
}
