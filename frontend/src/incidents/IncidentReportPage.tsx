import { useEffect, useState, useCallback } from 'react'
import { Loader2, Send, Wrench } from 'lucide-react'
import { apiGet, apiPost, apiErrorMessage } from '../api/client'
import { useAuth } from '../auth/AuthContext'
import LocalPhotoPicker from '../photos/LocalPhotoPicker'
import { uploadCompliancePhoto } from '../compliance/photoUpload'
import { TYPE_PILL, TYPE_LABEL, fmtDate } from '../compliance/types'
import type { ComplianceType } from '../compliance/types'
import MaterialsEditor from './MaterialsEditor'
import { STATUS_META } from './types'
import type { Incident, IncidentMaterial } from './types'

const inp = 'border border-gray-200 rounded-lg px-2.5 py-2 text-sm bg-white w-full'
const lbl = 'text-xs font-medium text-gray-500 block'

const KINDS: { value: ComplianceType; label: string }[] = [
  { value: 'maintenance', label: 'Something needs repair — machine, fitting, structure' },
  { value: 'hygiene', label: 'Spill or contamination — needs cleaning' },
  { value: 'pest', label: 'Pest sign or sighting' },
]
const URGENCIES = [
  { value: 'note', label: 'Note it' },
  { value: 'attention', label: 'Needs attention' },
  { value: 'stop_work', label: 'Stop work' },
]

interface Vendor { _id: string; name: string }

// File an incident report (any role). Reporting is enough — a manager triages it into work. A
// supervisor+ may instead log a REACTIVE REPAIR already done (cost + parts), which skips triage and
// work-review and hands its cost to the expense flow. Below the form: a short window of the reports
// you filed and what happened to them, so a dismissal never just vanishes.
export default function IncidentReportPage() {
  const { user } = useAuth()
  const orgId = user?.orgId ?? ''
  const canRepair = (user?.roles ?? []).some(r => ['supervisor', 'ops_manager', 'plant_manager'].includes(r))
  const canMoney = (user?.roles ?? []).includes('plant_manager')

  const [type, setType] = useState<ComplianceType>('maintenance')
  const [urgency, setUrgency] = useState('attention')
  const [location, setLocation] = useState('')
  const [notes, setNotes] = useState('')
  const [files, setFiles] = useState<File[]>([])
  const [saving, setSaving] = useState(false)
  const [done, setDone] = useState(false)
  const [err, setErr] = useState<string | null>(null)

  // reactive-repair mode
  const [resolved, setResolved] = useState(false)
  const [cost, setCost] = useState<number | ''>('')
  const [paymentTiming, setPaymentTiming] = useState<'paid' | 'due'>('paid')
  const [vendorId, setVendorId] = useState('')
  const [performer, setPerformer] = useState('')
  const [materials, setMaterials] = useState<IncidentMaterial[]>([])
  const [vendors, setVendors] = useState<Vendor[]>([])

  const [reported, setReported] = useState<Incident[]>([])

  const loadMine = useCallback(async () => {
    try { setReported((await apiGet<{ reported: Incident[] }>('/incidents/mine')).reported) } catch { /* non-critical */ }
  }, [])
  useEffect(() => { loadMine() }, [loadMine])
  useEffect(() => {
    if (!canRepair) return
    apiGet<{ vendors: Vendor[] }>('/materials/vendors').then(v => setVendors(v.vendors)).catch(() => {})
  }, [canRepair])

  const reset = () => {
    setDone(false); setLocation(''); setNotes(''); setFiles([]); setSaving(false)
    setType('maintenance'); setUrgency('attention')
    setResolved(false); setCost(''); setPaymentTiming('paid'); setVendorId(''); setPerformer(''); setMaterials([])
  }

  const submit = async () => {
    setSaving(true); setErr(null)
    try {
      const photos: string[] = []
      for (const f of files) photos.push(await uploadCompliancePhoto(f, orgId))
      const body: any = { type, urgency: resolved ? 'note' : urgency, location, notes, photos }
      if (resolved) {
        body.resolved = true
        body.action = {
          notes,
          cost: cost === '' ? 0 : Number(cost),
          paymentTiming,
          vendorId: vendorId || undefined,
          externalPerformer: performer.trim() || undefined,
          materials,
          photos,
        }
      }
      await apiPost('/incidents', body)
      setDone(true)
      loadMine()
    } catch (e) { setErr(apiErrorMessage(e)); setSaving(false) }
  }

  if (done) return (
    <div className="max-w-lg mx-auto px-4 py-16 text-center">
      <div className="text-4xl mb-3">✅</div>
      <h1 className="text-lg font-bold mb-1">{resolved ? 'Repair logged' : 'Reported'}</h1>
      <p className="text-sm text-gray-500 mb-5">
        {resolved ? 'Recorded. Any cost is on its way to the expense review.' : 'Your supervisor will review it. Thanks for flagging it.'}
      </p>
      <button onClick={reset} className="border border-gray-200 rounded-lg px-4 py-2 text-sm hover:bg-gray-50">
        Log another
      </button>
    </div>
  )

  return (
    <div className="max-w-lg mx-auto px-4 py-5">
      <h1 className="text-xl font-bold mb-1">Report an incident</h1>
      <p className="text-sm text-gray-500 mb-4">
        Something you noticed that isn’t part of your scheduled work. Reporting it is enough — you don’t have to fix it.
      </p>

      {canRepair && (
        <label className="flex items-center gap-2 mb-4 text-sm bg-gray-50 border border-gray-200 rounded-lg px-3 py-2 cursor-pointer">
          <input type="checkbox" checked={resolved} onChange={e => setResolved(e.target.checked)} />
          <Wrench className="w-4 h-4 text-gray-500" />
          <span>I already resolved this — log a repair with its cost</span>
        </label>
      )}

      <div className="space-y-3">
        <label className={lbl}>What kind?
          <select className={`${inp} mt-0.5`} value={type} onChange={e => setType(e.target.value as ComplianceType)}>
            {KINDS.map(k => <option key={k.value} value={k.value}>{k.label}</option>)}
          </select>
        </label>

        <label className={lbl}>Where?
          <input className={`${inp} mt-0.5`} placeholder="e.g. Packing hall — near conveyor 2"
            value={location} onChange={e => setLocation(e.target.value)} />
        </label>

        <label className={lbl}>{resolved ? 'What happened & what you did' : 'What did you see?'}
          <textarea className={`${inp} mt-0.5`} rows={3} value={notes} onChange={e => setNotes(e.target.value)} />
        </label>

        {!resolved && (
          <div>
            <span className={lbl}>How urgent?</span>
            <div className="flex gap-1.5 mt-1">
              {URGENCIES.map(u => (
                <button key={u.value} type="button" onClick={() => setUrgency(u.value)}
                  className={`flex-1 py-2 rounded-lg text-xs font-medium border ${
                    urgency === u.value
                      ? u.value === 'stop_work' ? 'bg-red-600 text-white border-red-600' : 'bg-indigo-600 text-white border-indigo-600'
                      : 'bg-white border-gray-200 text-gray-600'}`}>
                  {u.label}
                </button>
              ))}
            </div>
            {urgency === 'stop_work' &&
              <div className="text-[11px] text-red-600 mt-1">This raises an immediate alarm for all managers.</div>}
          </div>
        )}

        {resolved && (
          <div className="space-y-3 border-t border-gray-100 pt-3">
            <div className="grid grid-cols-2 gap-3">
              <label className={lbl}>Cost (₹)
                <input type="number" min={0} value={cost} className={`${inp} mt-0.5 tabular-nums`}
                  onChange={e => setCost(e.target.value === '' ? '' : Number(e.target.value))} />
              </label>
              <label className={lbl}>Payment
                <select className={`${inp} mt-0.5`} value={paymentTiming} onChange={e => setPaymentTiming(e.target.value as 'paid' | 'due')}>
                  <option value="paid">Already paid</option>
                  <option value="due">Owed (bill later)</option>
                </select>
              </label>
            </div>
            <label className={lbl}>Vendor
              <select className={`${inp} mt-0.5`} value={vendorId} onChange={e => setVendorId(e.target.value)}>
                <option value="">— none / in-house —</option>
                {vendors.map(v => <option key={v._id} value={v._id}>{v.name}</option>)}
              </select>
            </label>
            {!vendorId && (
              <label className={lbl}>Done by (optional)
                <input className={`${inp} mt-0.5`} value={performer} onChange={e => setPerformer(e.target.value)}
                  placeholder="e.g. in-house / local technician" />
              </label>
            )}
            <div>
              <span className={lbl}>Parts / materials used</span>
              <div className="mt-1"><MaterialsEditor value={materials} onChange={setMaterials} showCost={canMoney} disabled={saving} /></div>
            </div>
          </div>
        )}

        <div>
          <span className={lbl}>{resolved ? 'Invoice / evidence photo' : 'Photos'}</span>
          <div className="mt-1">
            <LocalPhotoPicker files={files} onChange={setFiles} disabled={saving} allowFile={false} />
          </div>
        </div>

        {err && <div className="text-sm text-red-600">{err}</div>}

        <button onClick={submit} disabled={saving || !notes.trim()}
          className="w-full bg-indigo-600 text-white rounded-lg py-2.5 text-sm font-medium hover:bg-indigo-700 disabled:opacity-60 flex items-center justify-center gap-2">
          {saving ? <><Loader2 className="w-4 h-4 animate-spin" /> {resolved ? 'Logging…' : 'Reporting…'}</>
            : <><Send className="w-4 h-4" /> {resolved ? 'Log repair' : 'Report it'}</>}
        </button>
        {!resolved && <div className="text-[11px] text-gray-400 text-center">Goes to your supervisor to triage.</div>}
      </div>

      {reported.length > 0 && (
        <div className="mt-8">
          <div className="text-xs font-semibold uppercase tracking-wide text-gray-400 mb-2">Your recent reports</div>
          <div className="space-y-2">
            {reported.map(i => {
              const meta = STATUS_META[i.status]
              return (
                <div key={i._id} className="bg-white border border-gray-200 rounded-lg p-3">
                  <div className="flex items-center gap-2">
                    <span className={`text-[11px] px-2 py-0.5 rounded-full shrink-0 ${TYPE_PILL[i.type]}`}>{TYPE_LABEL[i.type].split(' ')[0]}</span>
                    <span className={`text-[11px] px-2 py-0.5 rounded-full shrink-0 ${meta.pill}`}>{meta.label}</span>
                    <div className="min-w-0 flex-1 text-xs text-gray-400 text-right">{fmtDate(i.reportedAt)}</div>
                  </div>
                  <div className="text-sm mt-1">{i.location || i.notes || TYPE_LABEL[i.type]}</div>
                  {i.status === 'dismissed' && i.dismissReason && (
                    <div className="text-[13px] text-gray-500 mt-1">Dismissed: “{i.dismissReason}”</div>
                  )}
                </div>
              )
            })}
          </div>
        </div>
      )}
    </div>
  )
}
