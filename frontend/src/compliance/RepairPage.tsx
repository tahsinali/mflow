import { useEffect, useState, useCallback } from 'react'
import { Hammer, Plus } from 'lucide-react'
import { apiGet, apiPost, apiErrorMessage } from '../api/client'
import { useAuth } from '../auth/AuthContext'
import LocalPhotoPicker from '../photos/LocalPhotoPicker'
import { uploadCompliancePhoto } from './photoUpload'

interface Vendor { _id: string; name: string }
interface Repair {
  _id: string
  performedAt: string
  target: string
  vendorName: string
  cost: number
  partsReplaced: string
  downtimeMinutes: number | null
  notes: string
  performedByName: string
  photos: string[]
  payable: { status: string; dueDate: string | null } | null
}

const rupees = (n: number) => `₹${Math.round(n).toLocaleString('en-IN')}`
const fmtDate = (iso?: string | null) =>
  iso ? new Date(iso).toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: '2-digit', year: 'numeric' }) : '—'
const todayIso = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }) // yyyy-mm-dd

const PAYABLE_PILL: Record<string, string> = {
  open: 'bg-amber-100 text-amber-700',
  settled: 'bg-emerald-100 text-emerald-700',
  cancelled: 'bg-gray-100 text-gray-500',
}

// Repair log — a cost-bearing maintenance record for supervisors + managers. Each repair with a cost
// posts an open payable to the AP ledger (visible in Cash Flow). Unlike the rest of compliance, the
// ₹ cost is shown here — this is where repair spend is recorded.
export default function RepairPage() {
  const [repairs, setRepairs] = useState<Repair[]>([])
  const [vendors, setVendors] = useState<Vendor[]>([])
  const [loading, setLoading] = useState(true)
  const [err, setErr] = useState<string | null>(null)
  const [open, setOpen] = useState(false)

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const [r, v] = await Promise.all([
        apiGet<{ repairs: Repair[] }>('/compliance/repairs'),
        apiGet<{ vendors: Vendor[] }>('/materials/vendors'),
      ])
      setRepairs(r.repairs)
      setVendors(v.vendors)
      setErr(null)
    } catch (e) { setErr(apiErrorMessage(e)) }
    finally { setLoading(false) }
  }, [])
  useEffect(() => { load() }, [load])

  const total = repairs.reduce((s, r) => s + (r.cost || 0), 0)
  const outstanding = repairs
    .filter(r => r.payable?.status === 'open')
    .reduce((s, r) => s + (r.cost || 0), 0)

  return (
    <div className="max-w-2xl mx-auto px-4 py-5">
      <div className="flex items-start justify-between gap-3 mb-1">
        <h1 className="text-xl font-bold">Repair</h1>
        <button onClick={() => setOpen(true)}
          className="bg-gray-900 text-white rounded-lg px-3 py-2 text-sm font-medium flex items-center gap-1.5 shrink-0">
          <Plus className="w-4 h-4" /> Log a repair
        </button>
      </div>
      <p className="text-sm text-gray-500 mb-5">
        Record a repair and its cost. Any cost above zero posts to payables (Cash Flow).
      </p>

      {!loading && !err && repairs.length > 0 && (
        <div className="grid grid-cols-2 gap-3 mb-5">
          <div className="bg-white border border-gray-200 rounded-lg p-3">
            <div className="text-xs text-gray-400">Total spend</div>
            <div className="text-lg font-bold tabular-nums">{rupees(total)}</div>
          </div>
          <div className="bg-white border border-gray-200 rounded-lg p-3">
            <div className="text-xs text-gray-400">Outstanding (unpaid)</div>
            <div className="text-lg font-bold tabular-nums text-amber-700">{rupees(outstanding)}</div>
          </div>
        </div>
      )}

      {loading && <div className="text-sm text-gray-400">Loading…</div>}
      {!loading && err && (
        <div className="text-sm text-gray-500 bg-white border border-gray-200 rounded-lg p-4">{err}</div>
      )}
      {!loading && !err && repairs.length === 0 && (
        <div className="text-center py-16 text-gray-400">
          <Hammer className="w-10 h-10 mx-auto mb-3 opacity-40" />
          <div className="text-sm">No repairs logged yet.</div>
        </div>
      )}

      <div className="space-y-2">
        {repairs.map(r => (
          <div key={r._id} className="bg-white border border-gray-200 rounded-lg p-3">
            <div className="flex items-center gap-3">
              <div className="min-w-0 flex-1">
                <div className="font-medium text-sm truncate">{r.target || 'Repair'}</div>
                <div className="text-xs text-gray-400">
                  {fmtDate(r.performedAt)}{r.vendorName ? ` · ${r.vendorName}` : ''}{r.performedByName ? ` · by ${r.performedByName}` : ''}
                </div>
              </div>
              <div className="text-right shrink-0">
                <div className="font-bold text-sm tabular-nums">{rupees(r.cost)}</div>
                {r.payable && (
                  <span className={`text-[11px] px-1.5 py-0.5 rounded-full ${PAYABLE_PILL[r.payable.status] ?? 'bg-gray-100 text-gray-500'}`}>
                    {r.payable.status === 'open' ? `due ${fmtDate(r.payable.dueDate)}` : r.payable.status}
                  </span>
                )}
              </div>
            </div>
            {(r.notes || r.partsReplaced || r.downtimeMinutes) && (
              <div className="text-xs text-gray-500 mt-1.5">
                {r.partsReplaced && <span>Parts: {r.partsReplaced}. </span>}
                {r.downtimeMinutes ? <span>Downtime: {r.downtimeMinutes} min. </span> : null}
                {r.notes && <span>{r.notes}</span>}
              </div>
            )}
            {r.photos.length > 0 && (
              <div className="flex gap-1.5 mt-2">
                {r.photos.map((url, i) => (
                  <a key={i} href={url} target="_blank" rel="noreferrer" className="shrink-0">
                    <img src={url} alt="repair" className="h-12 w-12 rounded object-cover border border-gray-200" />
                  </a>
                ))}
              </div>
            )}
          </div>
        ))}
      </div>

      {open && (
        <RepairModal vendors={vendors} onClose={() => setOpen(false)} onSaved={() => { setOpen(false); load() }} />
      )}
    </div>
  )
}

function RepairModal({ vendors, onClose, onSaved }: { vendors: Vendor[]; onClose: () => void; onSaved: () => void }) {
  const { user } = useAuth()
  const orgId = user?.orgId ?? ''
  const [target, setTarget] = useState('')
  const [vendorId, setVendorId] = useState('')
  const [performer, setPerformer] = useState('')
  const [cost, setCost] = useState<number | ''>('')
  const [performedAt, setPerformedAt] = useState(todayIso())
  const [parts, setParts] = useState('')
  const [downtime, setDowntime] = useState<number | ''>('')
  const [notes, setNotes] = useState('')
  const [files, setFiles] = useState<File[]>([])
  const [saving, setSaving] = useState(false)
  const [err, setErr] = useState<string | null>(null)

  const submit = async () => {
    if (!target.trim()) { setErr('Say what was repaired.'); return }
    setSaving(true); setErr(null)
    try {
      const photos: string[] = []
      for (const f of files) photos.push(await uploadCompliancePhoto(f, orgId))
      await apiPost('/compliance/repairs', {
        target: target.trim(),
        vendorId: vendorId || undefined,
        externalPerformer: performer.trim() || undefined,
        performedAt,
        notes: notes.trim() || undefined,
        photos,
        details: {
          cost: cost === '' ? 0 : Number(cost),
          partsReplaced: parts.trim() || undefined,
          downtimeMinutes: downtime === '' ? undefined : Number(downtime),
        },
      })
      onSaved()
    } catch (e) { setErr(apiErrorMessage(e)); setSaving(false) }
  }

  return (
    <div className="fixed inset-0 z-50 bg-black/40 flex items-end sm:items-center justify-center p-0 sm:p-4" onClick={onClose}>
      <div className="bg-white w-full sm:max-w-md sm:rounded-xl rounded-t-xl max-h-[90vh] overflow-y-auto p-4" onClick={e => e.stopPropagation()}>
        <h2 className="text-lg font-bold mb-3">Log a repair</h2>
        <div className="space-y-3">
          <label className="block text-sm">
            <span className="text-gray-600">What was repaired *</span>
            <input value={target} onChange={e => setTarget(e.target.value)} placeholder="e.g. Roller mill #2 bearing"
              className="mt-1 w-full border border-gray-200 rounded-lg px-3 py-2 text-sm" />
          </label>
          <div className="grid grid-cols-2 gap-3">
            <label className="block text-sm">
              <span className="text-gray-600">Cost (₹)</span>
              <input type="number" min={0} value={cost}
                onChange={e => setCost(e.target.value === '' ? '' : Number(e.target.value))}
                className="mt-1 w-full border border-gray-200 rounded-lg px-3 py-2 text-sm tabular-nums" />
            </label>
            <label className="block text-sm">
              <span className="text-gray-600">Date</span>
              <input type="date" value={performedAt} onChange={e => setPerformedAt(e.target.value)}
                className="mt-1 w-full border border-gray-200 rounded-lg px-3 py-2 text-sm" />
            </label>
          </div>
          <label className="block text-sm">
            <span className="text-gray-600">Vendor</span>
            <select value={vendorId} onChange={e => setVendorId(e.target.value)}
              className="mt-1 w-full border border-gray-200 rounded-lg px-3 py-2 text-sm bg-white">
              <option value="">— none / in-house —</option>
              {vendors.map(v => <option key={v._id} value={v._id}>{v.name}</option>)}
            </select>
          </label>
          {!vendorId && (
            <label className="block text-sm">
              <span className="text-gray-600">Done by (optional)</span>
              <input value={performer} onChange={e => setPerformer(e.target.value)} placeholder="e.g. in-house / local technician"
                className="mt-1 w-full border border-gray-200 rounded-lg px-3 py-2 text-sm" />
            </label>
          )}
          <div className="grid grid-cols-2 gap-3">
            <label className="block text-sm">
              <span className="text-gray-600">Parts replaced</span>
              <input value={parts} onChange={e => setParts(e.target.value)}
                className="mt-1 w-full border border-gray-200 rounded-lg px-3 py-2 text-sm" />
            </label>
            <label className="block text-sm">
              <span className="text-gray-600">Downtime (min)</span>
              <input type="number" min={0} value={downtime}
                onChange={e => setDowntime(e.target.value === '' ? '' : Number(e.target.value))}
                className="mt-1 w-full border border-gray-200 rounded-lg px-3 py-2 text-sm tabular-nums" />
            </label>
          </div>
          <label className="block text-sm">
            <span className="text-gray-600">Notes</span>
            <textarea value={notes} onChange={e => setNotes(e.target.value)} rows={2}
              className="mt-1 w-full border border-gray-200 rounded-lg px-3 py-2 text-sm" />
          </label>
          <div className="block text-sm">
            <span className="text-gray-600">Photos (invoice / evidence)</span>
            <div className="mt-1">
              <LocalPhotoPicker files={files} onChange={setFiles} disabled={saving} allowFile={false} />
            </div>
          </div>
          {err && <p className="text-sm text-red-600">{err}</p>}
          <div className="flex gap-2 pt-1">
            <button onClick={onClose} className="flex-1 border border-gray-200 rounded-lg py-2.5 text-sm">Cancel</button>
            <button onClick={submit} disabled={saving}
              className="flex-1 bg-gray-900 text-white rounded-lg py-2.5 text-sm font-semibold disabled:opacity-50">
              {saving ? 'Saving…' : 'Save repair'}</button>
          </div>
        </div>
      </div>
    </div>
  )
}
