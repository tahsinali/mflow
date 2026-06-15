import { useState } from 'react'
import { apiPost } from '../api/client'

export default function LotSizeEditor({ productKey, value, onSaved }: { productKey: string; value: number; onSaved: () => void }) {
  const [open, setOpen] = useState(false)
  const [lot, setLot] = useState<number | ''>(value)
  const [saving, setSaving] = useState(false)
  const [err, setErr] = useState<string | null>(null)

  const save = async () => {
    if (lot === '' || Number(lot) <= 0) { setErr('Lot size must be a positive number.'); return }
    setSaving(true); setErr(null)
    try { await apiPost(`/product-config/${productKey}/lot-size`, { lotSizeDrums: Number(lot) }); setOpen(false); onSaved() }
    catch { setErr('Save failed.') }
    finally { setSaving(false) }
  }

  if (!open) return <button onClick={() => setOpen(true)} className="text-xs text-blue-600">edit lot size ({value} drums)</button>
  return (
    <div className="mt-2 border-t pt-2 flex items-center gap-2">
      <span className="text-xs text-gray-600 flex-1">Lot size (drums)</span>
      <input type="number" step="1" min="1" value={lot}
        onChange={e => setLot(e.target.value === '' ? '' : Number(e.target.value))}
        className="w-16 border border-gray-200 rounded px-2 py-1 text-xs" />
      <button onClick={save} disabled={saving} className="bg-blue-600 text-white rounded-lg px-3 py-1.5 text-xs disabled:opacity-50">{saving ? '…' : 'Save'}</button>
      <button onClick={() => setOpen(false)} className="border rounded-lg px-3 py-1.5 text-xs">Cancel</button>
      {err && <span className="text-xs text-red-600">{err}</span>}
    </div>
  )
}
