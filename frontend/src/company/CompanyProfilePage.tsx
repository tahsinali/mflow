import { useEffect, useState } from 'react'
import { apiGet, apiPatch } from '../api/client'
import { useAuth } from '../auth/AuthContext'

interface CompanyProfile {
  legalName: string; gstin: string; pan: string
  billingAddress: string; shippingAddress: string; shippingSameAsBilling: boolean
  contactPhone: string; contactEmail: string
  logoDataUrl: string | null
}

const EMPTY: CompanyProfile = {
  legalName: '', gstin: '', pan: '', billingAddress: '', shippingAddress: '',
  shippingSameAsBilling: true, contactPhone: '', contactEmail: '', logoDataUrl: null,
}

// Plant-manager Company Profile: the buyer-side identity printed on procurement PO documents.
export default function CompanyProfilePage() {
  const { logout } = useAuth()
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

  if (loading) return <div className="p-4 text-sm text-gray-500">Loading company profile…</div>

  const field = 'mt-1 w-full border border-gray-200 rounded-lg px-3 py-2 text-sm'
  return (
    <div className="min-h-screen bg-gray-50 p-4 space-y-4 max-w-2xl mx-auto">
      <div className="flex justify-between items-start">
        <h1 className="font-semibold text-gray-900">Company Profile</h1>
        <button onClick={logout} className="text-sm text-gray-500">Sign out</button>
      </div>
      <a href="/admin" className="text-sm text-blue-600">← System Admin</a>
      <p className="text-xs text-gray-400">Used as the buyer letterhead on generated purchase orders.</p>

      {err && <p className="text-sm text-red-600">{err}</p>}
      {msg && <p className="text-sm text-green-600">{msg}</p>}

      <div className="bg-white rounded-lg p-4 shadow-sm space-y-3">
        <label className="block text-xs font-medium text-gray-600">Legal company name
          <input className={field} value={form.legalName} onChange={e => set('legalName', e.target.value)}
            placeholder="Rainier Foods & Health Pvt Ltd" />
        </label>
        <div className="grid grid-cols-2 gap-3">
          <label className="block text-xs font-medium text-gray-600">GSTIN
            <input className={field} value={form.gstin} onChange={e => set('gstin', e.target.value)} />
          </label>
          <label className="block text-xs font-medium text-gray-600">PAN
            <input className={field} value={form.pan} onChange={e => set('pan', e.target.value)} />
          </label>
        </div>
        <div className="grid grid-cols-2 gap-3">
          <label className="block text-xs font-medium text-gray-600">Contact phone
            <input className={field} value={form.contactPhone} onChange={e => set('contactPhone', e.target.value)} />
          </label>
          <label className="block text-xs font-medium text-gray-600">Contact email
            <input className={field} value={form.contactEmail} onChange={e => set('contactEmail', e.target.value)} />
          </label>
        </div>
      </div>

      <div className="bg-white rounded-lg p-4 shadow-sm space-y-3">
        <label className="block text-xs font-medium text-gray-600">Billing address
          <textarea className={field} rows={3} value={form.billingAddress}
            onChange={e => set('billingAddress', e.target.value)} />
        </label>
        <label className="flex items-center gap-2 text-xs text-gray-600">
          <input type="checkbox" checked={form.shippingSameAsBilling}
            onChange={e => set('shippingSameAsBilling', e.target.checked)} />
          Shipping address same as billing
        </label>
        {!form.shippingSameAsBilling && (
          <label className="block text-xs font-medium text-gray-600">Shipping address
            <textarea className={field} rows={3} value={form.shippingAddress}
              onChange={e => set('shippingAddress', e.target.value)} />
          </label>
        )}
      </div>

      <div className="bg-white rounded-lg p-4 shadow-sm space-y-2">
        <p className="text-xs font-medium text-gray-600">Logo (PNG/JPEG, ≤ 500 KB)</p>
        {form.logoDataUrl && (
          <img src={form.logoDataUrl} alt="Company logo" className="h-16 object-contain border border-gray-100 rounded" />
        )}
        <div className="flex items-center gap-3">
          <input type="file" accept="image/png,image/jpeg" onChange={e => onLogoFile(e.target.files?.[0])}
            className="text-xs" />
          {form.logoDataUrl && (
            <button type="button" onClick={() => { set('logoDataUrl', null); setLogoChanged(true) }}
              className="text-xs text-red-600 underline">Remove</button>
          )}
        </div>
      </div>

      <button onClick={save} disabled={saving}
        className="w-full bg-green-600 text-white rounded-lg py-2.5 font-medium disabled:opacity-50">
        {saving ? 'Saving…' : 'Save company profile'}
      </button>
    </div>
  )
}
