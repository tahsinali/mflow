import { useEffect, useState } from 'react'
import { Loader2 } from 'lucide-react'
import { apiGet, apiPost, apiErrorMessage } from '../api/client'
import { useAuth } from '../auth/AuthContext'
import LocalPhotoPicker from '../photos/LocalPhotoPicker'
import { uploadCompliancePhoto } from '../compliance/photoUpload'
import { TYPE_LABEL } from '../compliance/types'
import MaterialsEditor from './MaterialsEditor'
import type { Incident, IncidentMaterial } from './types'

interface Vendor { _id: string; name: string }

// A doer records what they did on an incident assigned to them (or a rework redo). Money fields show
// only to supervisors+ (they record repair spend); a floor worker just records the fix + a photo.
export default function IncidentActionModal({ incident, onClose, onSaved }: {
  incident: Incident; onClose: () => void; onSaved: () => void
}) {
  const { user } = useAuth()
  const orgId = user?.orgId ?? ''
  const canRepair = (user?.roles ?? []).some(r => ['supervisor', 'ops_manager', 'plant_manager'].includes(r))
  const canMoney = (user?.roles ?? []).includes('plant_manager')

  const [notes, setNotes] = useState('')
  const [files, setFiles] = useState<File[]>([])
  const [materials, setMaterials] = useState<IncidentMaterial[]>(incident.materials ?? [])
  const [cost, setCost] = useState<number | ''>('')
  const [paymentTiming, setPaymentTiming] = useState<'paid' | 'due'>('paid')
  const [vendorId, setVendorId] = useState('')
  const [performer, setPerformer] = useState('')
  const [vendors, setVendors] = useState<Vendor[]>([])
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)

  useEffect(() => {
    if (!canRepair) return
    apiGet<{ vendors: Vendor[] }>('/materials/vendors').then(v => setVendors(v.vendors)).catch(() => {})
  }, [canRepair])

  const submit = async () => {
    if (!notes.trim()) { setErr('Say what you did.'); return }
    setBusy(true); setErr(null)
    try {
      const photos: string[] = []
      for (const f of files) photos.push(await uploadCompliancePhoto(f, orgId))
      const body: any = { notes: notes.trim(), materials, photos }
      if (canRepair) {
        body.cost = cost === '' ? 0 : Number(cost)
        body.paymentTiming = paymentTiming
        body.vendorId = vendorId || undefined
        body.externalPerformer = performer.trim() || undefined
      }
      await apiPost(`/incidents/${incident._id}/action`, body)
      onSaved()
    } catch (e) { setErr(apiErrorMessage(e)); setBusy(false) }
  }

  const isRedo = incident.status === 'rework'
  return (
    <div className="fixed inset-0 z-50 bg-black/40 flex items-end sm:items-center justify-center p-0 sm:p-4" onClick={onClose}>
      <div className="bg-white w-full sm:max-w-md sm:rounded-xl rounded-t-xl max-h-[90vh] overflow-y-auto p-4" onClick={e => e.stopPropagation()}>
        <h2 className="text-lg font-bold mb-1">{isRedo ? 'Redo' : 'Record what you did'}</h2>
        <div className="text-sm text-gray-500 mb-3">{incident.location || TYPE_LABEL[incident.type]}</div>
        {isRedo && incident.reviewReason && (
          <div className="text-[13px] text-amber-700 bg-amber-50 border border-amber-200 rounded-lg p-2 mb-3">
            Sent back: “{incident.reviewReason}”
          </div>
        )}
        {incident.materials && incident.materials.length > 0 && (
          <div className="text-xs text-gray-500 mb-3">
            Parts to use: {incident.materials.map(m => `${m.item}${m.qty ? ` ×${m.qty}` : ''}`).join(', ')}
          </div>
        )}

        <div className="space-y-3">
          <label className="text-xs font-medium text-gray-500 block">What did you do? *
            <textarea value={notes} onChange={e => setNotes(e.target.value)} rows={3}
              className="mt-0.5 w-full border border-gray-200 rounded-lg px-2.5 py-2 text-sm" />
          </label>

          {canRepair && (
            <>
              <div className="grid grid-cols-2 gap-3">
                <label className="text-xs font-medium text-gray-500 block">Cost (₹)
                  <input type="number" min={0} value={cost} onChange={e => setCost(e.target.value === '' ? '' : Number(e.target.value))}
                    className="mt-0.5 w-full border border-gray-200 rounded-lg px-2.5 py-2 text-sm tabular-nums" />
                </label>
                <label className="text-xs font-medium text-gray-500 block">Payment
                  <select value={paymentTiming} onChange={e => setPaymentTiming(e.target.value as 'paid' | 'due')}
                    className="mt-0.5 w-full border border-gray-200 rounded-lg px-2.5 py-2 text-sm bg-white">
                    <option value="paid">Already paid</option>
                    <option value="due">Owed (bill later)</option>
                  </select>
                </label>
              </div>
              <label className="text-xs font-medium text-gray-500 block">Vendor
                <select value={vendorId} onChange={e => setVendorId(e.target.value)}
                  className="mt-0.5 w-full border border-gray-200 rounded-lg px-2.5 py-2 text-sm bg-white">
                  <option value="">— none / in-house —</option>
                  {vendors.map(v => <option key={v._id} value={v._id}>{v.name}</option>)}
                </select>
              </label>
              {!vendorId && (
                <label className="text-xs font-medium text-gray-500 block">Done by (optional)
                  <input value={performer} onChange={e => setPerformer(e.target.value)} placeholder="e.g. in-house / local technician"
                    className="mt-0.5 w-full border border-gray-200 rounded-lg px-2.5 py-2 text-sm" />
                </label>
              )}
              <div className="text-[11px] text-gray-400">Any cost goes to the expense review after this is approved.</div>
            </>
          )}

          <div>
            <span className="text-xs font-medium text-gray-500 block">Parts / materials used</span>
            <div className="mt-1"><MaterialsEditor value={materials} onChange={setMaterials} showCost={canMoney} disabled={busy} /></div>
          </div>

          <div>
            <span className="text-xs font-medium text-gray-500 block">Photo</span>
            <div className="mt-1"><LocalPhotoPicker files={files} onChange={setFiles} disabled={busy} allowFile={false} /></div>
          </div>

          {err && <div className="text-sm text-red-600">{err}</div>}
          <div className="flex gap-2 pt-1">
            <button onClick={onClose} className="flex-1 border border-gray-200 rounded-lg py-2.5 text-sm">Cancel</button>
            <button onClick={submit} disabled={busy}
              className="flex-1 bg-emerald-600 text-white rounded-lg py-2.5 text-sm font-semibold disabled:opacity-50 flex items-center justify-center gap-1.5">
              {busy ? <Loader2 className="w-4 h-4 animate-spin" /> : null} Submit
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}
