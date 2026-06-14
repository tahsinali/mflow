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

  const save = async () => {
    setSaving(true); setErr(null)
    try { await apiPost(`/product-config/${productKey}/psd-spec`, { psdSpec: draft }); setOpen(false); onSaved() }
    catch { setErr('Save failed — check ranges (min ≥ 0, max ≥ min).') }
    finally { setSaving(false) }
  }

  if (!open) return <button onClick={() => setOpen(true)} className="text-xs text-blue-600">edit PSD ranges</button>
  return (
    <div className="mt-2 border-t pt-2 space-y-1">
      {PSD_FIELDS.map(f => (
        <div key={f.key} className="flex items-center gap-2 text-xs">
          <span className="flex-1 text-gray-600">{f.label}</span>
          <input type="number" step="0.01" value={draft[f.key].min}
            onChange={e => setRange(f.key, 'min', e.target.value)} className="w-16 border border-gray-200 rounded px-2 py-1" />
          <span className="text-gray-400">–</span>
          <input type="number" step="0.01" value={draft[f.key].max}
            onChange={e => setRange(f.key, 'max', e.target.value)} className="w-16 border border-gray-200 rounded px-2 py-1" />
        </div>
      ))}
      {err && <p className="text-xs text-red-600">{err}</p>}
      <div className="grid grid-cols-2 gap-2 pt-1">
        <button onClick={save} disabled={saving} className="bg-blue-600 text-white rounded-lg py-1.5 text-xs disabled:opacity-50">{saving ? 'Saving…' : 'Save ranges'}</button>
        <button onClick={() => setOpen(false)} className="border rounded-lg py-1.5 text-xs">Cancel</button>
      </div>
    </div>
  )
}
