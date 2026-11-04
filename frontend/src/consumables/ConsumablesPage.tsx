import { useEffect, useMemo, useState } from 'react'
import { Plus, Trash2, SlidersHorizontal } from 'lucide-react'
import { apiGet, apiPost, apiPatch, apiErrorMessage } from '../api/client'
import RecordGrid, { type GridCol } from '../inventory/RecordGrid'
import { onHandCol, thresholdCols, vendorCol, thresholdProblem, restatus } from '../inventory/columns'

interface Vendor { _id: string; name: string }
interface Consumable {
  _id: string; name: string; unit: string; unitCost?: number; gstRate?: number; hsn?: string
  preferredVendorId?: string | null; parLevel?: number; amberThreshold?: number; redThreshold?: number
  orderMultiple?: number; leadTimeDays?: number; onHand: number; status: string
}


interface FormState {
  name: string; unit: string; unitCost: string; gstRate: string; hsn: string
  preferredVendorId: string; parLevel: string; amberThreshold: string; redThreshold: string
}
const emptyForm: FormState = { name: '', unit: 'pieces', unitCost: '', gstRate: '18', hsn: '', preferredVendorId: '', parLevel: '', amberThreshold: '', redThreshold: '' }

const inp = 'border border-line rounded-lg px-2 py-1.5 text-sm bg-surface'

// Module-level so it keeps a stable identity across ConsumablesPage re-renders. Defining it INSIDE
// the page component makes React remount the inputs on every keystroke, which steals focus.
function FormFields({ f, set, vendors }: { f: FormState; set: (u: Partial<FormState>) => void; vendors: Vendor[] }) {
  return (
    <div className="flex flex-wrap items-end gap-2">
      <label className="text-xs font-medium text-ink-soft">Name
        <input className={`${inp} block mt-0.5 w-44`} placeholder="e.g. Face mask" value={f.name} onChange={e => set({ name: e.target.value })} />
      </label>
      <label className="text-xs font-medium text-ink-soft">Unit
        <input className={`${inp} block mt-0.5 w-24`} placeholder="pieces" value={f.unit} onChange={e => set({ unit: e.target.value })} />
      </label>
      <label className="text-xs font-medium text-ink-soft">Price ₹/unit
        <input type="number" min={0} step="0.01" className={`${inp} block mt-0.5 w-24`} value={f.unitCost} onChange={e => set({ unitCost: e.target.value })} />
      </label>
      <label className="text-xs font-medium text-ink-soft">GST %
        <input type="number" min={0} max={100} step="0.5" className={`${inp} block mt-0.5 w-20`} value={f.gstRate} onChange={e => set({ gstRate: e.target.value })} />
      </label>
      <label className="text-xs font-medium text-ink-soft">Preferred vendor
        <select className={`${inp} block mt-0.5 w-44`} value={f.preferredVendorId} onChange={e => set({ preferredVendorId: e.target.value })}>
          <option value="">— none —</option>
          {vendors.map(v => <option key={v._id} value={v._id}>{v.name}</option>)}
        </select>
      </label>
      <label className="text-xs font-medium text-ink-soft">Reorder-to (par)
        <input type="number" min={0} className={`${inp} block mt-0.5 w-24`} value={f.parLevel} onChange={e => set({ parLevel: e.target.value })} />
      </label>
      <label className="text-xs font-medium text-ink-soft">Amber ≤
        <input type="number" min={0} className={`${inp} block mt-0.5 w-20`} value={f.amberThreshold} onChange={e => set({ amberThreshold: e.target.value })} />
      </label>
      <label className="text-xs font-medium text-ink-soft">Red ≤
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
  const [adjustId, setAdjustId] = useState<string | null>(null)
  const [adjustQty, setAdjustQty] = useState('')
  const [adjustNote, setAdjustNote] = useState('')
  const [busy, setBusy] = useState(false)

  const cols = useMemo<GridCol<Consumable>[]>(() => [
    { key: 'name', label: 'Consumable', kind: 'text', required: true, width: 'min-w-[13rem]' },
    { key: 'unit', label: 'Unit', kind: 'text', required: true, width: 'min-w-[5rem]' },
    onHandCol<Consumable>(c => c.unit),
    ...thresholdCols<Consumable>(),
    { key: 'unitCost', label: '₹ / unit', kind: 'num', width: 'min-w-[6rem]' },
    { key: 'gstRate', label: 'GST %', kind: 'num', width: 'min-w-[4.5rem]' },
    { key: 'hsn', label: 'HSN', kind: 'text', width: 'min-w-[6rem]' },
    vendorCol<Consumable>(vendors),
  ], [vendors])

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
    <div className="min-h-screen bg-surface-alt p-4 max-w-[1600px] mx-auto space-y-4">
      <div className="flex items-center justify-between">
        <h1 className="text-lg font-semibold text-ink">Consumables</h1>
        <a href="/purchasing?type=consumable" className="text-sm text-accent">Purchase Orders →</a>
      </div>
      <p className="text-xs text-ink-soft -mt-2">Factory supplies (face masks, hairnets, gloves…). Standalone stock — replenished by purchase orders, drawn down only by manual adjustment. Not tied to production jobs.</p>

      {error && <p className="text-sm text-bad">{error}</p>}

      {/* add */}
      {adding ? (
        <div className="bg-surface rounded-xl border border-line p-3 space-y-3">
          <div className="text-sm font-medium text-ink-soft">New consumable</div>
          <FormFields f={form} set={u => setForm(s => ({ ...s, ...u }))} vendors={vendors} />
          <div className="flex gap-2">
            <button disabled={busy} onClick={submitAdd} className="text-sm bg-ink text-canvas rounded-lg px-3 py-1.5 disabled:opacity-50">Save</button>
            <button onClick={() => { setAdding(false); setForm(emptyForm) }} className="text-sm text-ink-soft px-2">Cancel</button>
          </div>
        </div>
      ) : (
        <button onClick={() => { setAdding(true); setAdjustId(null) }} className="inline-flex items-center gap-1 text-sm bg-ink text-canvas rounded-lg px-3 py-1.5">
          <Plus size={14} /> Define consumable
        </button>
      )}

      {/* table */}
      {loading ? (
        <p className="text-sm text-ink-faint py-8 text-center">Loading…</p>
      ) : items.length === 0 ? (
        <p className="text-sm text-ink-faint py-8 text-center">No consumables defined yet. Use “Define consumable”.</p>
      ) : (
        <RecordGrid<Consumable> rows={items} cols={cols} nameOf={c => c.name} noun="consumable" csvName="consumables"
          patch={(id, body) => apiPatch(`/consumables/${id}`, body)}
          onSaved={(id, ch) => setItems(xs => xs.map(x => (x._id === id ? restatus({ ...x, ...ch } as Consumable) : x)))}
          problem={thresholdProblem}
          actions={c => (
            <>
              <button title="Adjust stock" onClick={() => { setAdjustId(adjustId === c._id ? null : c._id); setAdjustQty(''); setAdjustNote('') }} className="text-ink-soft hover:text-ink p-1"><SlidersHorizontal size={15} /></button>
              <button title="Remove" onClick={() => deactivate(c)} className="text-ink-faint hover:text-bad p-1"><Trash2 size={15} /></button>
            </>
          )}
          expanded={c => adjustId !== c._id ? null : (
            <div className="flex flex-wrap items-end gap-2">
              <span className="text-xs text-ink-soft">Adjust stock — log usage or correct a count:</span>
              <input type="number" min={0} placeholder="Qty" className={`${inp} w-24`} value={adjustQty} onChange={e => setAdjustQty(e.target.value)} />
              <input placeholder="Note (optional)" className={`${inp} w-56`} value={adjustNote} onChange={e => setAdjustNote(e.target.value)} />
              <button disabled={busy} onClick={() => submitAdjust(1)} className="text-sm bg-good text-white rounded-lg px-3 py-1.5 disabled:opacity-50">+ Add</button>
              <button disabled={busy} onClick={() => submitAdjust(-1)} className="text-sm bg-bad text-white rounded-lg px-3 py-1.5 disabled:opacity-50">− Remove</button>
            </div>
          )} />
      )}
    </div>
  )
}
