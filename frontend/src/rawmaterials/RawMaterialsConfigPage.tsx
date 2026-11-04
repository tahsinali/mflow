import { useEffect, useState } from 'react'
import { apiGet, apiPost, apiPatch, apiDelete } from '../api/client'

interface RawMaterial {
  _id: string; name: string; varietyKey: string; category: string; unit: string
  unitCost?: number; hsn?: string; gstRate?: number; countryOfOrigin?: string
  preferredVendorId?: string; parLevel: number; amberThreshold: number; redThreshold: number; orderMultiple: number; leadTimeDays: number
  shelfLifeDays?: number
}
interface Vendor { _id: string; name: string }

const CATEGORIES = ['grain', 'additive', 'other'] as const
// Stock, recipes and costing all run per kg (a litre counts as a kg), so the unit is a pick, never free
// text — an item priced per gram is read as per kg and costs 1000× too low. Server enforces the same.
const UNITS = [{ v: 'kg', label: 'kg' }, { v: 'L', label: 'litre (L)' }]
// A legacy unit (g, ml…) stays visible on edit so it can't be silently re-saved — the server refuses it.
// 'Kg' / 'litre' typed under the old free-text box are the same units — show them as such.
const canonUnit = (u?: string) => /^kg$/i.test(u ?? '') ? 'kg' : /^(l|ltr|litre|liter)$/i.test(u ?? '') ? 'L' : u
const unitOptions = (current?: string) =>
  current && !UNITS.some(u => u.v === current) ? [{ v: current, label: `${current} — not allowed, pick kg or L and re-enter ₹ per kg/L` }, ...UNITS] : UNITS
const THRESHOLD_LABELS: Record<string, string> = {
  parLevel: 'Par level', amberThreshold: 'Amber threshold', redThreshold: 'Red threshold',
  orderMultiple: 'Order multiple', leadTimeDays: 'Lead time (days)',
}
const EMPTY = {
  name: '', varietyKey: '', category: 'grain' as typeof CATEGORIES[number], unit: 'kg',
  unitCost: '', hsn: '', gstRate: '', countryOfOrigin: 'India', preferredVendorId: '',
  parLevel: 0, amberThreshold: 0, redThreshold: 0, orderMultiple: 1, leadTimeDays: 0,
  shelfLifeDays: '',
}

// The stable variety key is always lowercase + hyphenated (e.g. "soy", "roasted-soy"); enforce it so
// we never create casing/space dupes like "Soy" vs "soy" that silently break the grainVariety match.
const normalizeKey = (s: string) => s.trim().toLowerCase().replace(/\s+/g, '-')

// Variety-key combobox: a dropdown of ALL existing keys to pick from + a free-text box to enter a new
// one. (A plain <datalist> filters to the current value when pre-filled, hiding the rest — no good for
// the edit form.) Both halves write the same value, so picking fills the box and typing overrides it.
function VarietyKeyPicker({ value, onChange, keys }: { value: string; onChange: (v: string) => void; keys: string[] }) {
  return (
    <div className="mt-0.5 flex gap-1">
      <select value={keys.includes(value) ? value : ''} onChange={e => onChange(e.target.value)}
        className="w-1/2 border border-line rounded-lg px-2 py-2 text-sm">
        <option value="">— pick existing —</option>
        {keys.map(k => <option key={k} value={k}>{k}</option>)}
      </select>
      <input value={value} onChange={e => onChange(e.target.value)} placeholder="or type a new key"
        className="w-1/2 border border-line rounded-lg px-2 py-2 text-sm" />
    </div>
  )
}

export default function RawMaterialsConfigPage({ scope = 'raw' }: { scope?: 'raw' | 'intermediate' }) {
  const isInt = scope === 'intermediate'
  // Raw = grain only. Intermediate = non-grain: additives + repack items ('other'). Same page, by scope.
  const catFilter = isInt ? 'exclude=grain' : 'category=grain'
  const noun = isInt ? 'material' : 'raw material'
  const CAT_OPTIONS = isInt ? (['additive', 'other'] as const) : (['grain'] as const)
  const CAT_LABELS: Record<string, string> = { grain: 'Grain', additive: 'Additive', other: 'Repack item' }
  const [items, setItems] = useState<RawMaterial[]>([])
  const [vendors, setVendors] = useState<Vendor[]>([])
  const [productKeys, setProductKeys] = useState<string[]>([])
  const [form, setForm] = useState({ ...EMPTY, category: (isInt ? 'additive' : 'grain') as typeof CATEGORIES[number] })
  const [err, setErr] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [editing, setEditing] = useState<string | null>(null)
  const [editForm, setEditForm] = useState<Partial<RawMaterial>>({})

  const load = async () => {
    const [r, v, p] = await Promise.all([
      apiGet<{ items: RawMaterial[] }>(`/raw-materials?${catFilter}`),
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
    const varietyKey = normalizeKey(form.varietyKey)
    if (items.some(i => i.varietyKey === varietyKey)) { setErr(`Variety key "${varietyKey}" already exists.`); return }
    setSaving(true)
    try {
      await apiPost('/raw-materials', {
        name: form.name.trim(), varietyKey, category: form.category, unit: form.unit,
        unitCost: form.unitCost === '' ? undefined : Number(form.unitCost),
        hsn: form.hsn.trim() || undefined, gstRate: form.gstRate === '' ? undefined : Number(form.gstRate),
        countryOfOrigin: form.countryOfOrigin.trim() || undefined, preferredVendorId: form.preferredVendorId || undefined,
        parLevel: Number(form.parLevel), amberThreshold: Number(form.amberThreshold),
        redThreshold: Number(form.redThreshold), orderMultiple: Number(form.orderMultiple),
        leadTimeDays: Number(form.leadTimeDays),
        shelfLifeDays: form.shelfLifeDays === '' ? undefined : Number(form.shelfLifeDays),
      })
      // Keep the category just used: resetting to EMPTY's 'grain' on the Intermediate page silently filed every
      // item after the first as grain, and this page hides grain — they "vanished" (Tahsin 2026-11-03).
      setForm(f => ({ ...EMPTY, category: f.category })); await load()
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : ''
      setErr(msg.includes('variety_key_exists') ? `Variety key "${varietyKey}" already exists (it may be on the ${isInt ? 'Raw Materials' : 'Intermediate Materials'} page).` : msg || 'Failed to save.')
    } finally { setSaving(false) }
  }

  const saveEdit = async (id: string) => {
    setErr(null)
    const varietyKey = editForm.varietyKey ? normalizeKey(editForm.varietyKey) : undefined
    if (varietyKey !== undefined && !varietyKey) { setErr('Variety key cannot be blank.'); return }
    if (varietyKey && items.some(i => i._id !== id && i.varietyKey === varietyKey)) {
      setErr(`Variety key "${varietyKey}" already exists.`); return
    }
    try {
      await apiPatch(`/raw-materials/${id}`, {
        name: editForm.name?.trim(), varietyKey, category: editForm.category, unit: editForm.unit || 'kg',
        unitCost: editForm.unitCost, hsn: editForm.hsn, gstRate: editForm.gstRate,
        countryOfOrigin: editForm.countryOfOrigin, preferredVendorId: editForm.preferredVendorId || undefined,
        parLevel: editForm.parLevel, amberThreshold: editForm.amberThreshold,
        redThreshold: editForm.redThreshold, orderMultiple: editForm.orderMultiple,
        leadTimeDays: editForm.leadTimeDays,
        shelfLifeDays: editForm.shelfLifeDays ?? '',   // '' clears it (backend $unset)
      })
      setEditing(null); setEditForm({}); await load()
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : ''
      setErr(msg.includes('invalid_unit') ? 'Unit must be kg or litre. Pick one and enter the price per kg / litre.' : msg || 'Failed to update.')
    }
  }

  const del = async (m: RawMaterial) => {
    if (!confirm(`Delete "${m.name}"? If it has stock history or is used in a product recipe, it's deactivated (kept) instead.`)) return
    setErr(null)
    try {
      const r = await apiDelete<{ deleted: boolean; deactivated?: boolean }>(`/raw-materials/${m._id}`)
      if (r.deactivated) alert(`"${m.name}" is in use, so it was deactivated (hidden) rather than deleted — its stock/recipe history is preserved.`)
      await load()
    } catch (e: unknown) { setErr(e instanceof Error ? e.message : 'Delete failed.') }
  }

  const vendorName = (id?: string) => vendors.find(v => v._id === id)?.name ?? '—'

  // Suggest existing keys (raw-material varietyKeys + product keys) so the operator reuses one instead
  // of coining a near-duplicate — but the field is free text, so a brand-new key (e.g. "soy") is allowed.
  const keySuggestions = [...new Set([...items.map(i => i.varietyKey), ...productKeys])].filter(Boolean).sort()

  return (
    <div className="min-h-screen bg-surface-alt p-4 space-y-4 max-w-2xl mx-auto">
      <h1 className="font-semibold text-ink">{isInt ? 'Materials & Costs' : 'Raw Materials Config'}</h1>
      <a href="/admin" className="text-sm text-accent">← System Admin</a>

      <div className="bg-surface rounded-lg p-4 shadow-sm space-y-2">
        <p className="font-semibold text-sm">Add {noun}</p>
        <div className="grid grid-cols-2 gap-2">
          <label className="text-xs text-ink-soft">Name
            <input value={form.name} onChange={e => setForm(f => ({ ...f, name: e.target.value }))}
              placeholder="e.g. Wheat Sharbati" className="mt-0.5 w-full border border-line rounded-lg px-3 py-2 text-sm" /></label>
          <label className="text-xs text-ink-soft">Variety key
            <VarietyKeyPicker value={form.varietyKey} onChange={v => setForm(f => ({ ...f, varietyKey: v }))} keys={keySuggestions} />
            {form.varietyKey.trim() && normalizeKey(form.varietyKey) !== form.varietyKey && (
              <span className="text-[11px] text-warn">saved as “{normalizeKey(form.varietyKey)}”</span>
            )}</label>
          <label className="text-xs text-ink-soft">Category
            <select value={form.category} onChange={e => setForm(f => ({ ...f, category: e.target.value as typeof CATEGORIES[number] }))}
              className="mt-0.5 w-full border border-line rounded-lg px-3 py-2 text-sm">
              {CAT_OPTIONS.map(c => <option key={c} value={c}>{CAT_LABELS[c] ?? c}</option>)}
            </select></label>
          <label className="text-xs text-ink-soft">Unit
            <select value={form.unit} onChange={e => setForm(f => ({ ...f, unit: e.target.value }))}
              className="mt-0.5 w-full border border-line rounded-lg px-3 py-2 text-sm">
              {UNITS.map(u => <option key={u.v} value={u.v}>{u.label}</option>)}
            </select></label>
        </div>
        <p className="text-xs font-medium text-ink-soft pt-1">Price catalogue</p>
        <div className="grid grid-cols-3 gap-2">
          <label className="text-xs text-ink-soft">₹ per {form.unit === 'L' ? 'litre' : 'kg'}
            <input type="number" min={0} value={form.unitCost} onChange={e => setForm(f => ({ ...f, unitCost: e.target.value }))}
              placeholder="0" className="mt-0.5 w-full border border-line rounded-lg px-3 py-2 text-sm" /></label>
          <label className="text-xs text-ink-soft">HSN
            <input value={form.hsn} onChange={e => setForm(f => ({ ...f, hsn: e.target.value }))}
              placeholder="HSN code" className="mt-0.5 w-full border border-line rounded-lg px-3 py-2 text-sm" /></label>
          <label className="text-xs text-ink-soft">GST %
            <input type="number" min={0} value={form.gstRate} onChange={e => setForm(f => ({ ...f, gstRate: e.target.value }))}
              placeholder="0" className="mt-0.5 w-full border border-line rounded-lg px-3 py-2 text-sm" /></label>
        </div>
        <label className="text-xs text-ink-soft">Preferred vendor
          <select value={form.preferredVendorId} onChange={e => setForm(f => ({ ...f, preferredVendorId: e.target.value }))}
            className="mt-0.5 w-full border border-line rounded-lg px-3 py-2 text-sm">
            <option value="">None</option>
            {vendors.map(v => <option key={v._id} value={v._id}>{v.name}</option>)}
          </select></label>
        <p className="text-xs font-medium text-ink-soft pt-1">Thresholds &amp; reorder</p>
        <div className="grid grid-cols-4 gap-2">
          {(['parLevel', 'amberThreshold', 'redThreshold', 'orderMultiple', 'leadTimeDays'] as const).map(k => (
            <label key={k} className="text-xs text-ink-soft">{THRESHOLD_LABELS[k]}
              <input type="number" min={0} value={form[k]} onChange={e => setForm(f => ({ ...f, [k]: Number(e.target.value) }))}
                className="mt-0.5 w-full border border-line rounded-lg px-2 py-2 text-sm" /></label>
          ))}
        </div>
        <p className="text-xs font-medium text-ink-soft pt-1">Shelf life</p>
        <label className="text-xs text-ink-soft block">Shelf life (days)
          <input type="number" min={1} value={form.shelfLifeDays} onChange={e => setForm(f => ({ ...f, shelfLifeDays: e.target.value }))}
            placeholder="leave blank if none" className="mt-0.5 w-full border border-line rounded-lg px-2 py-2 text-sm" />
          <span className="block text-[11px] text-ink-faint">a lot's expiry = received date + shelf life (unless a printed date is entered at intake)</span></label>
        {err && <p className="text-xs text-bad">{err}</p>}
        <button onClick={add} disabled={saving}
          className="w-full bg-ink text-canvas rounded-lg py-2.5 text-sm font-semibold disabled:opacity-40">
          {saving ? 'Saving…' : `Add ${noun}`}</button>
      </div>

      {items.length > 0 && (
        <div className="bg-surface rounded-lg p-4 shadow-sm space-y-2">
          <p className="text-xs font-medium text-ink-soft">Configured {isInt ? 'materials' : 'raw materials'}</p>
          {items.map(m => (
            <div key={m._id} className="py-2 border-t first:border-t-0">
              {editing === m._id ? (
                <div className="space-y-2">
                  <div className="grid grid-cols-3 gap-2">
                    <label className="text-xs text-ink-soft col-span-3">Variety key
                      <VarietyKeyPicker value={editForm.varietyKey ?? ''} onChange={v => setEditForm(f => ({ ...f, varietyKey: v }))} keys={keySuggestions} />
                      {editForm.varietyKey?.trim() && normalizeKey(editForm.varietyKey) !== editForm.varietyKey && (
                        <span className="text-[11px] text-warn">saved as “{normalizeKey(editForm.varietyKey)}”</span>
                      )}
                      <span className="block text-[11px] text-ink-faint">the link to products — rename only if no product relies on this key</span></label>
                    <label className="text-xs text-ink-soft">Category
                      <select value={editForm.category ?? 'grain'} onChange={e => setEditForm(f => ({ ...f, category: e.target.value }))}
                        className="mt-0.5 w-full border border-line rounded-lg px-2 py-2 text-sm">
                        {CAT_OPTIONS.map(c => <option key={c} value={c}>{CAT_LABELS[c] ?? c}</option>)}
                      </select></label>
                    <label className="text-xs text-ink-soft col-span-2">Unit
                      <select value={editForm.unit ?? 'kg'} onChange={e => setEditForm(f => ({ ...f, unit: e.target.value }))}
                        className="mt-0.5 w-full border border-line rounded-lg px-2 py-2 text-sm">
                        {unitOptions(editForm.unit).map(u => <option key={u.v} value={u.v}>{u.label}</option>)}
                      </select></label>
                  </div>
                  <div className="grid grid-cols-3 gap-2">
                    <label className="text-xs text-ink-soft col-span-3">Name
                      <input value={editForm.name ?? ''} onChange={e => setEditForm(f => ({ ...f, name: e.target.value }))}
                        className="mt-0.5 w-full border border-line rounded-lg px-2 py-2 text-sm" /></label>
                    <label className="text-xs text-ink-soft">₹ per {editForm.unit === 'L' ? 'litre' : 'kg'}
                      <input type="number" value={editForm.unitCost ?? 0} onChange={e => setEditForm(f => ({ ...f, unitCost: Number(e.target.value) }))}
                        className="mt-0.5 w-full border border-line rounded-lg px-2 py-2 text-sm" /></label>
                    <label className="text-xs text-ink-soft">HSN
                      <input value={editForm.hsn ?? ''} onChange={e => setEditForm(f => ({ ...f, hsn: e.target.value }))}
                        className="mt-0.5 w-full border border-line rounded-lg px-2 py-2 text-sm" /></label>
                    <label className="text-xs text-ink-soft">GST %
                      <input type="number" value={editForm.gstRate ?? 0} onChange={e => setEditForm(f => ({ ...f, gstRate: Number(e.target.value) }))}
                        className="mt-0.5 w-full border border-line rounded-lg px-2 py-2 text-sm" /></label>
                  </div>
                  <div className="grid grid-cols-3 gap-2">
                    {(['parLevel', 'amberThreshold', 'redThreshold', 'orderMultiple', 'leadTimeDays'] as const).map(k => (
                      <label key={k} className="text-xs text-ink-soft">{THRESHOLD_LABELS[k]}
                        <input type="number" min={0} value={editForm[k] ?? 0} onChange={e => setEditForm(f => ({ ...f, [k]: Number(e.target.value) }))}
                          className="mt-0.5 w-full border border-line rounded-lg px-2 py-2 text-sm" /></label>
                    ))}
                  </div>
                  <div className="grid grid-cols-2 gap-2">
                    <label className="text-xs text-ink-soft">Shelf life (days)
                      <input type="number" min={1} value={editForm.shelfLifeDays ?? ''} placeholder="none"
                        onChange={e => setEditForm(f => ({ ...f, shelfLifeDays: e.target.value === '' ? undefined : Number(e.target.value) }))}
                        className="mt-0.5 w-full border border-line rounded-lg px-2 py-2 text-sm" /></label>
                    <label className="text-xs text-ink-soft">Country of origin
                      <input value={editForm.countryOfOrigin ?? ''} onChange={e => setEditForm(f => ({ ...f, countryOfOrigin: e.target.value }))}
                        className="mt-0.5 w-full border border-line rounded-lg px-2 py-2 text-sm" /></label>
                  </div>
                  <div className="grid grid-cols-2 gap-2">
                    <label className="text-xs text-ink-soft">Preferred vendor
                      <select value={editForm.preferredVendorId ?? ''} onChange={e => setEditForm(f => ({ ...f, preferredVendorId: e.target.value }))}
                        className="mt-0.5 w-full border border-line rounded-lg px-2 py-2 text-sm">
                        <option value="">None</option>
                        {vendors.map(v => <option key={v._id} value={v._id}>{v.name}</option>)}
                      </select></label>
                  </div>
                  {err && <p className="text-xs text-bad">{err}</p>}
                  <div className="grid grid-cols-2 gap-2">
                    <button onClick={() => saveEdit(m._id)} className="bg-accent text-white rounded-lg py-2 text-sm">Save</button>
                    <button onClick={() => { setEditing(null); setEditForm({}) }} className="border rounded-lg py-2 text-sm">Cancel</button>
                  </div>
                </div>
              ) : (
                <div className="flex justify-between items-start">
                  <div>
                    <p className="text-sm font-medium text-ink">{m.name} <span className="text-xs text-ink-faint">{m.varietyKey}</span></p>
                    <p className="text-xs text-ink-soft">{m.category} · {m.unit}{m.unitCost != null && ` · ₹${m.unitCost}`}{m.gstRate != null && ` · ${m.gstRate}% GST`}{m.hsn && ` · HSN ${m.hsn}`}</p>
                    <p className="text-xs text-ink-faint">par {m.parLevel} · amber {m.amberThreshold} · red {m.redThreshold} · ×{m.orderMultiple} · lead {m.leadTimeDays}d{m.shelfLifeDays != null && ` · shelf ${m.shelfLifeDays}d`}{m.preferredVendorId && ` · ${vendorName(m.preferredVendorId)}`}</p>
                  </div>
                  <div className="flex flex-col items-end gap-1 shrink-0 ml-2">
                    <button onClick={() => { setEditing(m._id); setErr(null); setEditForm({ name: m.name, varietyKey: m.varietyKey, category: m.category, unit: canonUnit(m.unit), unitCost: m.unitCost, hsn: m.hsn, gstRate: m.gstRate, countryOfOrigin: m.countryOfOrigin, preferredVendorId: m.preferredVendorId, parLevel: m.parLevel, amberThreshold: m.amberThreshold, redThreshold: m.redThreshold, orderMultiple: m.orderMultiple, leadTimeDays: m.leadTimeDays, shelfLifeDays: m.shelfLifeDays }) }}
                      className="text-xs text-accent">Edit</button>
                    <button onClick={() => del(m)} className="text-xs text-bad">Delete</button>
                  </div>
                </div>
              )}
            </div>
          ))}
        </div>
      )}
      {items.length === 0 && <p className="text-sm text-ink-faint">No raw materials yet.</p>}
    </div>
  )
}
