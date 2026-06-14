import { useState } from 'react'
import { apiPost } from '../api/client'
import { PSD_FIELDS } from '../tasks/fields/psdFields'
import type { PsdSpec } from '../tasks/fields/psdFields'

export default function PsdSpecEditor({ productKey, spec, onSaved }: { productKey: string; spec: PsdSpec; onSaved: () => void }) {
  const [draft, setDraft] = useState<PsdSpec>(spec)
  const [open, setOpen] = useState(false)
  const [saving, setSaving] = useState(false)
  const [err, setErr] = useState<string | null>(null)

  const setRange = (key: keyof PsdSpec, bound: 'min' | 'max', raw: string) =>
    setDraft(d => ({ ...d, [key]: { ...d[key], [bound]: raw === '' ? 0 : Number(raw) } }))

  const isBad = (key: keyof PsdSpec) => { const r = draft[key]; return !(r.min >= 0 && r.max >= r.min) }
  const anyBad = PSD_FIELDS.some(f => isBad(f.key))

  const save = async () => {
    if (anyBad) return
    setSaving(true); setErr(null)
    try { await apiPost(`/product-config/${productKey}/psd-spec`, { psdSpec: draft }); setOpen(false); onSaved() }
    catch (e) {
      const msg = e instanceof Error ? e.message : ''
      setErr(msg.includes('forbidden') ? 'Save failed — you must be logged in as a manager (plant_manager / quality_manager).'
        : msg ? `Save failed: ${msg.slice(0, 140)}` : 'Save failed — please retry.')
    }
    finally { setSaving(false) }
  }

  if (!open) return <button onClick={() => setOpen(true)} className="text-xs text-blue-600">edit PSD ranges</button>
  return (
    <div className="mt-2 border-t pt-2 space-y-1">
      {PSD_FIELDS.map(f => {
        const bad = isBad(f.key)
        return (
          <div key={f.key} className="text-xs">
            <div className="flex items-center gap-2">
              <span className="flex-1 text-gray-600">{f.label}</span>
              <input type="number" step="0.01" value={draft[f.key].min}
                onChange={e => setRange(f.key, 'min', e.target.value)}
                className={`w-16 border rounded px-2 py-1 ${bad ? 'border-red-400 bg-red-50' : 'border-gray-200'}`} />
              <span className="text-gray-400">–</span>
              <input type="number" step="0.01" value={draft[f.key].max}
                onChange={e => setRange(f.key, 'max', e.target.value)}
                className={`w-16 border rounded px-2 py-1 ${bad ? 'border-red-400 bg-red-50' : 'border-gray-200'}`} />
            </div>
            {bad && <p className="text-[11px] text-red-600 mt-0.5">max must be ≥ min, and min ≥ 0</p>}
          </div>
        )
      })}
      {err && <p className="text-xs text-red-600">{err}</p>}
      <div className="grid grid-cols-2 gap-2 pt-1">
        <button onClick={save} disabled={saving || anyBad} className="bg-blue-600 text-white rounded-lg py-1.5 text-xs disabled:opacity-50">{saving ? 'Saving…' : 'Save ranges'}</button>
        <button onClick={() => setOpen(false)} className="border rounded-lg py-1.5 text-xs">Cancel</button>
      </div>
    </div>
  )
}
