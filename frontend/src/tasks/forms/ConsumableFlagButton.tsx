import { useEffect, useState } from 'react'
import { apiGet, apiPost } from '../../api/client'

interface Material { _id: string; name: string; category: string }

// Lets any packer flag a consumable (tape, ribbon, etc.) as out of stock — raises a low_stock
// SystemFlag for the inventory/plant managers. Consumables are not auto-deducted, so this manual
// signal is their only stock alert.
export default function ConsumableFlagButton() {
  const [consumables, setConsumables] = useState<Material[]>([])
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState<string | null>(null)
  const [done, setDone] = useState<Set<string>>(new Set())

  useEffect(() => {
    apiGet<{ items: Material[] }>('/materials')
      .then(({ items }) => setConsumables(items.filter(m => m.category === 'consumable')))
      .catch(() => {})
  }, [])

  if (consumables.length === 0) return null

  const flag = async (id: string) => {
    setBusy(id)
    try { await apiPost(`/materials/${id}/flag-low`); setDone(prev => new Set(prev).add(id)) }
    catch { /* ignore */ } finally { setBusy(null) }
  }

  return (
    <div className="mt-2 rounded-lg bg-gray-50 border border-gray-200 px-3 py-2">
      <button type="button" onClick={() => setOpen(o => !o)} className="text-xs text-amber-700 font-medium">
        ⚠ Out of a consumable?
      </button>
      {open && (
        <div className="mt-2 space-y-1">
          {consumables.map(m => (
            <div key={m._id} className="flex items-center justify-between text-xs">
              <span className="text-gray-700">{m.name}</span>
              {done.has(m._id) ? (
                <span className="text-green-600">flagged ✓</span>
              ) : (
                <button type="button" onClick={() => flag(m._id)} disabled={busy === m._id}
                  className="text-amber-600 border border-amber-200 rounded px-2 py-0.5 disabled:opacity-40">
                  {busy === m._id ? '…' : 'Flag out'}
                </button>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
