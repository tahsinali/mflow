import { useEffect, useState } from 'react'
import { apiGet, apiPost, apiPatch } from '../api/client'

interface Vendor {
  _id: string; name: string
  paymentTermsDays?: number; billingEmail?: string; sendReminders?: boolean
}
const EMPTY = { name: '', address: '', gstin: '', contact: '', paymentTermsDays: '', billingEmail: '' }

// Vendors are shared across every material type (raw grains, additives, packing, intermediate). This is
// where they're created, and where accounts-payable terms (credit days + billing email) are set so a
// received PO becomes a payable due `paymentTermsDays` after receipt.
export default function VendorsPage() {
  const [vendors, setVendors] = useState<Vendor[]>([])
  const [form, setForm] = useState({ ...EMPTY })
  const [err, setErr] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [savingRow, setSavingRow] = useState<string | null>(null)
  const [dirty, setDirty] = useState<Set<string>>(new Set())

  const load = async () => setVendors((await apiGet<{ vendors: Vendor[] }>('/materials/vendors')).vendors)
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
        paymentTermsDays: form.paymentTermsDays === '' ? undefined : Number(form.paymentTermsDays),
        billingEmail: form.billingEmail.trim() || undefined,
      })
      setForm({ ...EMPTY }); await load()
    } catch (e: unknown) {
      setErr(e instanceof Error ? e.message : 'Failed to save vendor.')
    } finally { setSaving(false) }
  }

  // Edit AP terms locally (marks row dirty); persist on the row's Save button.
  const updateVendor = (id: string, patch: Partial<Vendor>) => {
    setVendors(vs => vs.map(v => v._id === id ? { ...v, ...patch } : v))
    setDirty(prev => new Set(prev).add(id))
  }
  const saveVendor = async (v: Vendor) => {
    setSavingRow(v._id)
    try {
      await apiPatch(`/materials/vendors/${v._id}`, { paymentTermsDays: v.paymentTermsDays ?? 0, billingEmail: v.billingEmail ?? '', sendReminders: !!v.sendReminders })
      setDirty(prev => { const n = new Set(prev); n.delete(v._id); return n })
    } catch { await load() }
    finally { setSavingRow(null) }
  }

  const inp = 'mt-0.5 w-full border border-line rounded-lg px-3 py-2 text-sm'
  return (
    <div className="min-h-screen bg-surface-alt p-4 max-w-2xl mx-auto space-y-4">
      <h1 className="font-semibold text-ink">Vendors</h1>
      <a href="/admin" className="text-sm text-accent">← System Admin</a>
      <p className="text-xs text-ink-faint">Suppliers for all material types. Payment terms (credit days) drive when a received PO becomes a payable due.</p>

      {/* Add vendor */}
      <div className="bg-surface rounded-lg p-4 shadow-sm space-y-2">
        <p className="font-semibold text-sm">Add vendor</p>
        <label className="text-xs text-ink-soft block">Vendor name
          <input value={form.name} onChange={e => setForm(f => ({ ...f, name: e.target.value }))} placeholder="e.g. Rainier Foods" className={inp} />
        </label>
        <label className="text-xs text-ink-soft block">Address <span className="text-ink-faint">(optional)</span>
          <input value={form.address} onChange={e => setForm(f => ({ ...f, address: e.target.value }))} className={inp} />
        </label>
        <div className="grid grid-cols-2 gap-2">
          <label className="text-xs text-ink-soft">GSTIN <span className="text-ink-faint">(optional)</span>
            <input value={form.gstin} onChange={e => setForm(f => ({ ...f, gstin: e.target.value }))} className={inp} />
          </label>
          <label className="text-xs text-ink-soft">Contact <span className="text-ink-faint">(optional)</span>
            <input value={form.contact} onChange={e => setForm(f => ({ ...f, contact: e.target.value }))} className={inp} />
          </label>
        </div>
        <div className="grid grid-cols-2 gap-2">
          <label className="text-xs text-ink-soft">Payment terms (days) <span className="text-ink-faint">credit they give us</span>
            <input type="number" min={0} max={365} value={form.paymentTermsDays} onChange={e => setForm(f => ({ ...f, paymentTermsDays: e.target.value }))} placeholder="0" className={inp} />
          </label>
          <label className="text-xs text-ink-soft">Billing email <span className="text-ink-faint">(for reminders)</span>
            <input type="email" value={form.billingEmail} onChange={e => setForm(f => ({ ...f, billingEmail: e.target.value }))} placeholder="ap@vendor.com" className={inp} />
          </label>
        </div>
        {err && <p className="text-xs text-bad">{err}</p>}
        <button onClick={add} disabled={saving} className="w-full bg-ink text-canvas rounded-lg py-2.5 text-sm font-semibold disabled:opacity-40">{saving ? 'Saving…' : 'Add vendor'}</button>
      </div>

      {/* Vendor list + inline AP-terms edit */}
      {vendors.length > 0 && (
        <div className="bg-surface rounded-lg p-4 shadow-sm space-y-2">
          <p className="text-xs font-medium text-ink-soft">Vendors ({vendors.length}) · payment terms</p>
          {vendors.map(v => (
            <div key={v._id} className="border-t first:border-t-0 pt-2 first:pt-0 space-y-1.5">
              <span className="text-sm font-medium text-ink truncate block">{v.name}</span>
              <div className="flex flex-wrap items-center gap-2">
                <label className="text-[11px] text-ink-soft flex items-center gap-1">
                  Terms
                  <input type="number" min={0} max={365} value={v.paymentTermsDays ?? 0}
                    onChange={e => updateVendor(v._id, { paymentTermsDays: Number(e.target.value) })}
                    className="w-16 border border-line rounded px-2 py-1 text-sm text-right tabular-nums" /> days
                </label>
                <input type="email" value={v.billingEmail ?? ''} placeholder="billing email"
                  onChange={e => updateVendor(v._id, { billingEmail: e.target.value })}
                  className="flex-1 min-w-[10rem] border border-line rounded px-2 py-1 text-sm" />
                <label className="text-[11px] text-ink-soft flex items-center gap-1">
                  <input type="checkbox" checked={!!v.sendReminders} onChange={e => updateVendor(v._id, { sendReminders: e.target.checked })} />
                  email vendor
                </label>
                <button onClick={() => saveVendor(v)} disabled={savingRow === v._id || !dirty.has(v._id)}
                  className="ml-auto bg-ink text-canvas rounded px-3 py-1 text-xs font-semibold disabled:opacity-40">
                  {savingRow === v._id ? 'Saving…' : dirty.has(v._id) ? 'Save' : 'Saved'}</button>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
