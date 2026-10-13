import { useEffect, useState } from 'react'
import { apiGet, apiPatch } from '../api/client'

interface CompanyProfile {
  legalName: string; gstin: string; pan: string
  billingAddress: string; shippingAddress: string; shippingSameAsBilling: boolean
  contactPhone: string; contactEmail: string
  website: string; cin: string; stateName: string; cityName: string
  logoDataUrl: string | null
}

const EMPTY: CompanyProfile = {
  legalName: '', gstin: '', pan: '', billingAddress: '', shippingAddress: '',
  shippingSameAsBilling: true, contactPhone: '', contactEmail: '',
  website: '', cin: '', stateName: '', cityName: '', logoDataUrl: null,
}

// Plant-manager Company Profile: the buyer-side identity printed on procurement PO documents.
export default function CompanyProfilePage() {
  const [form, setForm] = useState<CompanyProfile>(EMPTY)
  const [logoChanged, setLogoChanged] = useState(false)
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [msg, setMsg] = useState<string | null>(null)
  const [err, setErr] = useState<string | null>(null)

  useEffect(() => {
    apiGet<CompanyProfile>('/org/company')
      .then(c => setForm({ ...EMPTY, ...c }))
      .catch(() => setErr('Failed to load company profile.'))
      .finally(() => setLoading(false))
  }, [])

  const set = <K extends keyof CompanyProfile>(k: K, v: CompanyProfile[K]) =>
    setForm(f => ({ ...f, [k]: v }))

  const onLogoFile = (file: File | undefined) => {
    if (!file) return
    if (!['image/png', 'image/jpeg'].includes(file.type)) { setErr('Logo must be PNG or JPEG.'); return }
    if (file.size > 500 * 1024) { setErr('Logo must be ≤ 500 KB.'); return }
    const reader = new FileReader()
    reader.onload = () => { set('logoDataUrl', reader.result as string); setLogoChanged(true); setErr(null) }
    reader.readAsDataURL(file)
  }

  const save = async () => {
    setSaving(true); setMsg(null); setErr(null)
    try {
      const body: Record<string, unknown> = {
        legalName: form.legalName, gstin: form.gstin, pan: form.pan,
        billingAddress: form.billingAddress,
        shippingAddress: form.shippingSameAsBilling ? form.billingAddress : form.shippingAddress,
        shippingSameAsBilling: form.shippingSameAsBilling,
        contactPhone: form.contactPhone, contactEmail: form.contactEmail,
        website: form.website, cin: form.cin, stateName: form.stateName, cityName: form.cityName,
      }
      if (logoChanged) body.logoDataUrl = form.logoDataUrl   // null clears, data URL sets
      const updated = await apiPatch<CompanyProfile>('/org/company', body)
      setForm({ ...EMPTY, ...updated })
      setLogoChanged(false)
      setMsg('Saved ✓')
    } catch (e: unknown) {
      setErr(e instanceof Error ? e.message : 'Save failed.')
    } finally { setSaving(false) }
  }

  if (loading) return <div className="p-4 text-sm text-ink-soft">Loading company profile…</div>

  const field = 'mt-1 w-full border border-line rounded-lg px-3 py-2 text-sm'
  return (
    <div className="min-h-screen bg-surface-alt p-4 space-y-4 max-w-2xl mx-auto">
      <h1 className="font-semibold text-ink">Company Profile</h1>
      <a href="/admin" className="text-sm text-accent">← System Admin</a>
      <p className="text-xs text-ink-faint">Used as the buyer letterhead on generated purchase orders.</p>

      {err && <p className="text-sm text-bad">{err}</p>}
      {msg && <p className="text-sm text-good">{msg}</p>}

      <div className="bg-surface rounded-lg p-4 shadow-sm space-y-3">
        <label className="block text-xs font-medium text-ink-soft">Legal company name
          <input className={field} value={form.legalName} onChange={e => set('legalName', e.target.value)}
            placeholder="Rainier Foods & Health Pvt Ltd" />
        </label>
        <div className="grid grid-cols-2 gap-3">
          <label className="block text-xs font-medium text-ink-soft">GSTIN
            <input className={field} value={form.gstin} onChange={e => set('gstin', e.target.value)} />
          </label>
          <label className="block text-xs font-medium text-ink-soft">PAN
            <input className={field} value={form.pan} onChange={e => set('pan', e.target.value)} />
          </label>
        </div>
        <div className="grid grid-cols-2 gap-3">
          <label className="block text-xs font-medium text-ink-soft">Contact phone
            <input className={field} value={form.contactPhone} onChange={e => set('contactPhone', e.target.value)} />
          </label>
          <label className="block text-xs font-medium text-ink-soft">Contact email
            <input className={field} value={form.contactEmail} onChange={e => set('contactEmail', e.target.value)} />
          </label>
        </div>
        <div className="grid grid-cols-2 gap-3">
          <label className="block text-xs font-medium text-ink-soft">Website
            <input className={field} value={form.website} onChange={e => set('website', e.target.value)} placeholder="millstory.in" />
          </label>
          <label className="block text-xs font-medium text-ink-soft">CIN
            <input className={field} value={form.cin} onChange={e => set('cin', e.target.value)} placeholder="U10619KA2024PTC190706" />
          </label>
        </div>
        {/* Entered deliberately rather than parsed out of the address block: a tax invoice naming the
            wrong state is a filing problem, and the address is free text people format as they like. */}
        <div className="grid grid-cols-2 gap-3">
          <label className="block text-xs font-medium text-ink-soft">State
            <input className={field} value={form.stateName} onChange={e => set('stateName', e.target.value)} placeholder="Karnataka" />
          </label>
          <label className="block text-xs font-medium text-ink-soft">City
            <input className={field} value={form.cityName} onChange={e => set('cityName', e.target.value)} placeholder="Bangalore" />
          </label>
        </div>
        <p className="text-[11px] text-ink-faint">Website, CIN, State and City print on the tax invoices we issue.</p>
      </div>

      <div className="bg-surface rounded-lg p-4 shadow-sm space-y-3">
        <label className="block text-xs font-medium text-ink-soft">Billing address
          <textarea className={field} rows={3} value={form.billingAddress}
            onChange={e => set('billingAddress', e.target.value)} />
        </label>
        <label className="flex items-center gap-2 text-xs text-ink-soft">
          <input type="checkbox" checked={form.shippingSameAsBilling}
            onChange={e => set('shippingSameAsBilling', e.target.checked)} />
          Shipping address same as billing
        </label>
        {!form.shippingSameAsBilling && (
          <label className="block text-xs font-medium text-ink-soft">Shipping address
            <textarea className={field} rows={3} value={form.shippingAddress}
              onChange={e => set('shippingAddress', e.target.value)} />
          </label>
        )}
      </div>

      <div className="bg-surface rounded-lg p-4 shadow-sm space-y-2">
        <p className="text-xs font-medium text-ink-soft">Logo (PNG/JPEG, ≤ 500 KB)</p>
        {form.logoDataUrl && (
          <img src={form.logoDataUrl} alt="Company logo" className="h-16 object-contain border border-line-soft rounded" />
        )}
        <div className="flex items-center gap-3">
          <input type="file" accept="image/png,image/jpeg" onChange={e => onLogoFile(e.target.files?.[0])}
            className="text-xs" />
          {form.logoDataUrl && (
            <button type="button" onClick={() => { set('logoDataUrl', null); setLogoChanged(true) }}
              className="text-xs text-bad underline">Remove</button>
          )}
        </div>
      </div>

      <button onClick={save} disabled={saving}
        className="w-full bg-good text-white rounded-lg py-2.5 font-medium disabled:opacity-50">
        {saving ? 'Saving…' : 'Save company profile'}
      </button>
    </div>
  )
}
