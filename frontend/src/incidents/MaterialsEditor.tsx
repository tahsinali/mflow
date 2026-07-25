import { Plus, X } from 'lucide-react'
import type { IncidentMaterial } from './types'

// A lightweight, reference-only material/parts list editor — used for a triage parts plan and for
// "what was used" on an action. NOT a stock picker: free-text items, optional qty/unit, optional ₹.
// `showCost` is gated to plant_manager at the call site (₹ visibility).
export default function MaterialsEditor({
  value, onChange, showCost = false, disabled = false,
}: {
  value: IncidentMaterial[]
  onChange: (v: IncidentMaterial[]) => void
  showCost?: boolean
  disabled?: boolean
}) {
  const set = (i: number, patch: Partial<IncidentMaterial>) =>
    onChange(value.map((m, idx) => idx === i ? { ...m, ...patch } : m))
  const add = () => onChange([...value, { item: '' }])
  const remove = (i: number) => onChange(value.filter((_, idx) => idx !== i))
  const num = (v: string) => v === '' ? undefined : Number(v)

  return (
    <div className="space-y-2">
      {value.map((m, i) => (
        <div key={i} className="flex gap-1.5 items-start">
          <input value={m.item} disabled={disabled} placeholder="Item / part"
            onChange={e => set(i, { item: e.target.value })}
            className="flex-1 border border-gray-200 rounded-lg px-2.5 py-2 text-sm" />
          <input value={m.qty ?? ''} disabled={disabled} type="number" min={0} placeholder="Qty"
            onChange={e => set(i, { qty: num(e.target.value) })}
            className="w-16 border border-gray-200 rounded-lg px-2 py-2 text-sm tabular-nums" />
          <input value={m.unit ?? ''} disabled={disabled} placeholder="Unit"
            onChange={e => set(i, { unit: e.target.value })}
            className="w-16 border border-gray-200 rounded-lg px-2 py-2 text-sm" />
          {showCost && (
            <input value={m.cost ?? ''} disabled={disabled} type="number" min={0} placeholder="₹"
              onChange={e => set(i, { cost: num(e.target.value) })}
              className="w-20 border border-gray-200 rounded-lg px-2 py-2 text-sm tabular-nums" />
          )}
          <button type="button" onClick={() => remove(i)} disabled={disabled}
            className="p-2 text-gray-400 hover:text-red-600 shrink-0"><X className="w-4 h-4" /></button>
        </div>
      ))}
      <button type="button" onClick={add} disabled={disabled}
        className="text-xs text-indigo-600 hover:text-indigo-800 flex items-center gap-1">
        <Plus className="w-3.5 h-3.5" /> Add material
      </button>
    </div>
  )
}
