import { useState } from 'react'
import { Camera, Loader2, Send } from 'lucide-react'
import { apiPost, apiErrorMessage } from '../api/client'
import { useAuth } from '../auth/AuthContext'
import { uploadCompliancePhoto } from './photoUpload'
import type { ComplianceType } from './types'

const inp = 'border border-gray-200 rounded-lg px-2.5 py-2 text-sm bg-white w-full'
const lbl = 'text-xs font-medium text-gray-500 block'

// Incident types are the SAME three the registers use, worded for reporting rather than completion.
// "Maintenance" here means needs-repair, not I-serviced-it — the wording carries that.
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

export default function IncidentPage() {
  const { user } = useAuth()
  const orgId = user?.orgId ?? ''
  const [type, setType] = useState<ComplianceType>('maintenance')
  const [urgency, setUrgency] = useState('attention')
  const [location, setLocation] = useState('')
  const [notes, setNotes] = useState('')
  const [files, setFiles] = useState<File[]>([])
  const [saving, setSaving] = useState(false)
  const [done, setDone] = useState(false)
  const [err, setErr] = useState<string | null>(null)

  const submit = async () => {
    setSaving(true); setErr(null)
    try {
      const photos: string[] = []
      for (const f of files) photos.push(await uploadCompliancePhoto(f, orgId))
      await apiPost('/compliance/logs', {
        type, isIncident: true, incident: { urgency, location }, notes, photos,
      })
      setDone(true)
    } catch (e) { setErr(apiErrorMessage(e)); setSaving(false) }
  }

  if (done) return (
    <div className="max-w-lg mx-auto px-4 py-16 text-center">
      <div className="text-4xl mb-3">✅</div>
      <h1 className="text-lg font-bold mb-1">Reported</h1>
      <p className="text-sm text-gray-500 mb-5">Your supervisor will review it. Thanks for flagging it.</p>
      <button onClick={() => {
        setDone(false); setLocation(''); setNotes(''); setFiles([]); setSaving(false)
        // Reset the picks too, not just the free text — otherwise a second, unrelated report
        // silently inherits whatever type/urgency was left selected from the first one.
        setType('maintenance'); setUrgency('attention')
      }} className="border border-gray-200 rounded-lg px-4 py-2 text-sm hover:bg-gray-50">Report another</button>
    </div>
  )

  return (
    <div className="max-w-lg mx-auto px-4 py-5">
      <h1 className="text-xl font-bold mb-1">Report an incident</h1>
      <p className="text-sm text-gray-500 mb-5">
        Something you noticed that isn’t part of your scheduled work. Reporting it is enough — you don’t have to fix it.
      </p>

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

        <label className={lbl}>What did you see?
          <textarea className={`${inp} mt-0.5`} rows={3} value={notes} onChange={e => setNotes(e.target.value)} />
        </label>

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

        <div>
          <span className={lbl}>Photos</span>
          <label className="mt-1 flex items-center justify-center gap-2 border border-dashed border-gray-300 rounded-lg py-3 text-sm text-gray-600 cursor-pointer hover:bg-gray-50">
            <Camera className="w-4 h-4" /> Take / attach photo
            <input type="file" accept="image/*" capture="environment" multiple className="hidden"
              onChange={e => setFiles(f => [...f, ...Array.from(e.target.files ?? [])].slice(0, 6))} />
          </label>
          {files.length > 0 && <div className="text-xs text-gray-500 mt-1">{files.length} attached</div>}
        </div>

        {err && <div className="text-sm text-red-600">{err}</div>}

        <button onClick={submit} disabled={saving || !notes.trim()}
          className="w-full bg-indigo-600 text-white rounded-lg py-2.5 text-sm font-medium hover:bg-indigo-700 disabled:opacity-60 flex items-center justify-center gap-2">
          {saving ? <><Loader2 className="w-4 h-4 animate-spin" /> Reporting…</> : <><Send className="w-4 h-4" /> Report it</>}
        </button>
        <div className="text-[11px] text-gray-400 text-center">Goes to your supervisor to review.</div>
      </div>
    </div>
  )
}
