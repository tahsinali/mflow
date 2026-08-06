import { Fragment, useEffect, useMemo, useState } from 'react'
import { Plus, Pencil, Trash2, SlidersHorizontal } from 'lucide-react'
import { apiGet, apiPost, apiPatch, apiErrorMessage } from '../api/client'

interface Vendor { _id: string; name: string }
interface Consumable {
  _id: string; name: string; unit: string; unitCost?: number; gstRate?: number; hsn?: string
  preferredVendorId?: string | null; parLevel?: number; amberThreshold?: number; redThreshold?: number
  onHand: number; status: 'ok' | 'amber' | 'red' | 'out'
}

const STOCK_PILL: Record<string, string> = {
  ok: 'bg-gray-100 text-gray-500', amber: 'bg-amber-100 text-amber-700',
  red: 'bg-red-100 text-red-700', out: 'bg-red-100 text-red-700 font-bold',
}
const rupees = (n?: number) => (n == null ? '—' : `₹${Number(n).toLocaleString('en-IN')}`)

interface FormState {
  name: string; unit: string; unitCost: string; gstRate: string; hsn: string
  preferredVendorId: string; parLevel: string; amberThreshold: string; redThreshold: string
}
const emptyForm: FormState = { name: '', unit: 'pieces', unitCost: '', gstRate: '18', hsn: '', preferredVendorId: '', parLevel: '', amberThreshold: '', redThreshold: '' }

const inp = 'border border-gray-200 rounded-lg px-2 py-1.5 text-sm bg-white'

// Module-level so it keeps a stable identity across ConsumablesPage re-renders. Defining it INSIDE
// the page component makes React remount the inputs on every keystroke, which steals focus.
function FormFields({ f, set, vendors }: { f: FormState; set: (u: Partial<FormState>) => void; vendors: Vendor[] }) {
  return (
    <div className="flex flex-wrap items-end gap-2">
      <label className="text-xs font-medium text-gray-500">Name
        <input className={`${inp} block mt-0.5 w-44`} placeholder="e.g. Face mask" value={f.name} onChange={e => set({ name: e.target.value })} />
      </label>
      <label className="text-xs font-medium text-gray-500">Unit
        <input className={`${inp} block mt-0.5 w-24`} placeholder="pieces" value={f.unit} onChange={e => set({ unit: e.target.value })} />
      </label>
      <label className="text-xs font-medium text-gray-500">Price ₹/unit
        <input type="number" min={0} step="0.01" className={`${inp} block mt-0.5 w-24`} value={f.unitCost} onChange={e => set({ unitCost: e.target.value })} />
      </label>
      <label className="text-xs font-medium text-gray-500">GST %
        <input type="number" min={0} max={100} step="0.5" className={`${inp} block mt-0.5 w-20`} value={f.gstRate} onChange={e => set({ gstRate: e.target.value })} />
      </label>
      <label className="text-xs font-medium text-gray-500">Preferred vendor
        <select className={`${inp} block mt-0.5 w-44`} value={f.preferredVendorId} onChange={e => set({ preferredVendorId: e.target.value })}>
          <option value="">— none —</option>
          {vendors.map(v => <option key={v._id} value={v._id}>{v.name}</option>)}
        </select>
      </label>
      <label className="text-xs font-medium text-gray-500">Reorder-to (par)
        <input type="number" min={0} className={`${inp} block mt-0.5 w-24`} value={f.parLevel} onChange={e => set({ parLevel: e.target.value })} />
      </label>
      <label className="text-xs font-medium text-gray-500">Amber ≤
        <input type="number" min={0} className={`${inp} block mt-0.5 w-20`} value={f.amberThreshold} onChange={e => set({ amberThreshold: e.target.value })} />
      </label>
      <label className="text-xs font-medium text-gray-500">Red ≤
        <input type="number" min={0} className={`${inp} block mt-0.5 w-20`} value={f.redThreshold} onChange={e => set({ redThreshold: e.target.value })} />
      </label>
    </div>
  )
}

const toPayload = (f: FormState) => ({
  name: f.name.trim(), unit: f.unit.trim() || 'pieces',
  unitCost: f.unitCost === '' ? undefined : Number(f.unitCost),
  gstRate: f.gstRate === '' ? undefined : Number(f.gstRate),
  hsn: f.hsn.trim(),
  preferredVendorId: f.preferredVendorId || null,
  parLevel: f.parLevel === '' ? undefined : Number(f.parLevel),
  amberThreshold: f.amberThreshold === '' ? undefined : Number(f.amberThreshold),
  redThreshold: f.redThreshold === '' ? undefined : Number(f.redThreshold),
})

export default function ConsumablesPage() {
  const [items, setItems] = useState<Consumable[]>([])
  const [vendors, setVendors] = useState<Vendor[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  const [adding, setAdding] = useState(false)
  const [form, setForm] = useState<FormState>(emptyForm)
  const [editId, setEditId] = useState<string | null>(null)
  const [editForm, setEditForm] = useState<FormState>(emptyForm)
  const [adjustId, setAdjustId] = useState<string | null>(null)
  const [adjustQty, setAdjustQty] = useState('')
  const [adjustNote, setAdjustNote] = useState('')
  const [busy, setBusy] = useState(false)

  const vendorName = useMemo(() => new Map(vendors.map(v => [v._id, v.name])), [vendors])

  const load = async () => {
    setLoading(true); setError(null)
    try {
      const [it, vn] = await Promise.all([
        apiGet<{ items: Consumable[] }>('/consumables'),
        apiGet<{ vendors: Vendor[] }>('/materials/vendors').catch(() => ({ vendors: [] })),
      ])
      setItems(it.items ?? [])
      setVendors(vn.vendors ?? [])
    } catch (e) { setError(apiErrorMessage(e)) }
    finally { setLoading(false) }
  }
  useEffect(() => { load() }, [])

  const submitAdd = async () => {
    if (!form.name.trim()) { setError('Give the consumable a name.'); return }
    setBusy(true); setError(null)
    try { await apiPost('/consumables', toPayload(form)); setForm(emptyForm); setAdding(false); await load() }
    catch (e) { setError(apiErrorMessage(e)) }
    finally { setBusy(false) }
  }

  const startEdit = (c: Consumable) => {
    setEditId(c._id); setAdjustId(null)
    setEditForm({
      name: c.name, unit: c.unit ?? 'pieces', unitCost: c.unitCost?.toString() ?? '', gstRate: c.gstRate?.toString() ?? '18',
      hsn: c.hsn ?? '', preferredVendorId: c.preferredVendorId ?? '', parLevel: c.parLevel?.toString() ?? '',
      amberThreshold: c.amberThreshold?.toString() ?? '', redThreshold: c.redThreshold?.toString() ?? '',
    })
  }
  const submitEdit = async () => {
    if (!editId) return
    setBusy(true); setError(null)
    try { await apiPatch(`/consumables/${editId}`, toPayload(editForm)); setEditId(null); await load() }
    catch (e) { setError(apiErrorMessage(e)) }
    finally { setBusy(false) }
  }

  const submitAdjust = async (sign: 1 | -1) => {
    if (!adjustId) return
    const qty = Number(adjustQty)
    if (!Number.isFinite(qty) || qty <= 0) { setError('Enter a quantity to adjust.'); return }
    setBusy(true); setError(null)
    try {
      await apiPost(`/consumables/${adjustId}/adjust`, { delta: sign * qty, note: adjustNote.trim() || undefined })
      setAdjustId(null); setAdjustQty(''); setAdjustNote(''); await load()
    } catch (e) { setError(apiErrorMessage(e)) }
    finally { setBusy(false) }
  }

  const deactivate = async (c: Consumable) => {
    if (!confirm(`Remove "${c.name}" from the consumables list? Its history is kept.`)) return
    setBusy(true); setError(null)
    try { await apiPost(`/consumables/${c._id}/deactivate`); await load() }
    catch (e) { setError(apiErrorMessage(e)) }
    finally { setBusy(false) }
  }

  return (
    <div className="min-h-screen bg-gray-50 p-4 max-w-6xl mx-auto space-y-4">
      <div className="flex items-center justify-between">
        <h1 className="text-lg font-semibold text-gray-900">Consumables</h1>
        <a href="/purchasing?type=consumable" className="text-sm text-blue-600">Purchase Orders →</a>
      </div>
      <p className="text-xs text-gray-500 -mt-2">Factory supplies (face masks, hairnets, gloves…). Standalone stock — replenished by purchase orders, drawn down only by manual adjustment. Not tied to production jobs.</p>

      {error && <p className="text-sm text-red-600">{error}</p>}

      {/* add */}
      {adding ? (
        <div className="bg-white rounded-xl border border-gray-200 p-3 space-y-3">
          <div className="text-sm font-medium text-gray-700">New consumable</div>
          <FormFields f={form} set={u => setForm(s => ({ ...s, ...u }))} vendors={vendors} />
          <div className="flex gap-2">
            <button disabled={busy} onClick={submitAdd} className="text-sm bg-gray-900 text-white rounded-lg px-3 py-1.5 disabled:opacity-50">Save</button>
            <button onClick={() => { setAdding(false); setForm(emptyForm) }} className="text-sm text-gray-500 px-2">Cancel</button>
          </div>
        </div>
      ) : (
        <button onClick={() => { setAdding(true); setEditId(null); setAdjustId(null) }} className="inline-flex items-center gap-1 text-sm bg-gray-900 text-white rounded-lg px-3 py-1.5">
          <Plus size={14} /> Define consumable
        </button>
      )}

      {/* table */}
      {loading ? (
        <p className="text-sm text-gray-400 py-8 text-center">Loading…</p>
      ) : items.length === 0 ? (
        <p className="text-sm text-gray-400 py-8 text-center">No consumables defined yet. Use “Define consumable”.</p>
      ) : (
        <div className="overflow-x-auto bg-white rounded-lg border border-gray-200">
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-[11px] uppercase tracking-wide text-gray-500 border-b border-gray-100">
                <th className="px-3 py-2 font-medium">Consumable</th>
                <th className="px-3 py-2 font-medium text-right">On hand</th>
                <th className="px-3 py-2 font-medium text-right">Price</th>
                <th className="px-3 py-2 font-medium text-right">GST</th>
                <th className="px-3 py-2 font-medium">Vendor</th>
                <th className="px-3 py-2 font-medium text-right">Par</th>
                <th className="px-3 py-2 font-medium text-right">Actions</th>
              </tr>
            </thead>
            <tbody>
              {items.map(c => (
                <Fragment key={c._id}>
                  <tr className="border-b border-gray-50 last:border-0">
                    <td className="px-3 py-2 text-gray-800">{c.name}</td>
                    <td className="px-3 py-2 text-right whitespace-nowrap">
                      <span className={`text-[11px] px-2 py-0.5 rounded-full ${STOCK_PILL[c.status]}`}>
                        {c.onHand.toLocaleString('en-IN')} {c.unit}
                      </span>
                    </td>
                    <td className="px-3 py-2 text-right text-gray-600">{rupees(c.unitCost)}</td>
                    <td className="px-3 py-2 text-right text-gray-600">{c.gstRate != null ? `${c.gstRate}%` : '—'}</td>
                    <td className="px-3 py-2 text-gray-600">{c.preferredVendorId ? (vendorName.get(c.preferredVendorId) ?? '—') : '—'}</td>
                    <td className="px-3 py-2 text-right text-gray-600">{c.parLevel || '—'}</td>
                    <td className="px-3 py-2 text-right whitespace-nowrap">
                      <button title="Adjust stock" onClick={() => { setAdjustId(adjustId === c._id ? null : c._id); setEditId(null); setAdjustQty(''); setAdjustNote('') }} className="text-gray-500 hover:text-gray-800 p-1"><SlidersHorizontal size={15} /></button>
                      <button title="Edit" onClick={() => startEdit(c)} className="text-gray-500 hover:text-gray-800 p-1"><Pencil size={15} /></button>
                      <button title="Remove" onClick={() => deactivate(c)} className="text-gray-400 hover:text-red-600 p-1"><Trash2 size={15} /></button>
                    </td>
                  </tr>
                  {adjustId === c._id && (
                    <tr className="bg-gray-50/70">
                      <td colSpan={7} className="px-3 py-3">
                        <div className="flex flex-wrap items-end gap-2">
                          <span className="text-xs text-gray-500">Adjust stock — log usage or correct a count:</span>
                          <input type="number" min={0} placeholder="Qty" className={`${inp} w-24`} value={adjustQty} onChange={e => setAdjustQty(e.target.value)} />
                          <input placeholder="Note (optional)" className={`${inp} w-56`} value={adjustNote} onChange={e => setAdjustNote(e.target.value)} />
                          <button disabled={busy} onClick={() => submitAdjust(1)} className="text-sm bg-green-600 text-white rounded-lg px-3 py-1.5 disabled:opacity-50">+ Add</button>
                          <button disabled={busy} onClick={() => submitAdjust(-1)} className="text-sm bg-red-600 text-white rounded-lg px-3 py-1.5 disabled:opacity-50">− Remove</button>
                        </div>
                      </td>
                    </tr>
                  )}
                  {editId === c._id && (
                    <tr className="bg-gray-50/70">
                      <td colSpan={7} className="px-3 py-3 space-y-3">
                        <FormFields f={editForm} set={u => setEditForm(s => ({ ...s, ...u }))} vendors={vendors} />
                        <div className="flex gap-2">
                          <button disabled={busy} onClick={submitEdit} className="text-sm bg-gray-900 text-white rounded-lg px-3 py-1.5 disabled:opacity-50">Save changes</button>
                          <button onClick={() => setEditId(null)} className="text-sm text-gray-500 px-2">Cancel</button>
                        </div>
                      </td>
                    </tr>
                  )}
                </Fragment>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}
