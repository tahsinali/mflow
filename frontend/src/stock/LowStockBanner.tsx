import { useEffect, useState } from 'react'
import { getAlerts, type StockAlert, type MaterialAlert } from './api'

// Floor low-stock alert (L2). Two signals: milled flour projected short → "produce more"; and purchased
// materials (raw grain / repack / additive) at/below their red threshold → "reorder". Polled in-app.
const CAT_LABEL: Record<string, string> = { grain: 'grain', other: 'repack', additive: 'additive' }

export default function LowStockBanner() {
  const [flour, setFlour] = useState<StockAlert[]>([])
  const [materials, setMaterials] = useState<MaterialAlert[]>([])

  useEffect(() => {
    let active = true
    const load = async () => {
      try {
        const a = await getAlerts()
        if (active) { setFlour(a.flour ?? []); setMaterials(a.materials ?? []) }
      } catch { /* role not permitted / offline */ }
    }
    load()
    const id = setInterval(load, 60_000)
    return () => { active = false; clearInterval(id) }
  }, [])

  if (flour.length === 0 && materials.length === 0) return null

  return (
    <div className="mx-4 mt-3 rounded-lg bg-amber-50 border border-amber-300 px-3 py-2 text-amber-900 space-y-2">
      {flour.length > 0 && (
        <div>
          <p className="text-xs font-semibold">⚠ Low stock — produce more</p>
          <div className="mt-1 flex flex-wrap gap-1.5">
            {flour.map(a => (
              <span key={a.grainVariety} className="text-xs bg-white border border-amber-200 rounded px-2 py-0.5">
                <span className="capitalize font-medium">{a.grainVariety}</span> · short {a.shortfallDay?.slice(5)} · {Math.round(a.onHand)} kg on hand
              </span>
            ))}
          </div>
        </div>
      )}
      {materials.length > 0 && (
        <div>
          <p className="text-xs font-semibold">⚠ Low materials — reorder</p>
          <div className="mt-1 flex flex-wrap gap-1.5">
            {materials.map(m => (
              <span key={m.name} className={`text-xs bg-white border rounded px-2 py-0.5 ${m.status === 'out' ? 'border-red-300' : 'border-amber-200'}`}>
                <span className="capitalize font-medium">{m.name}</span> <span className="text-amber-700">({CAT_LABEL[m.category] ?? m.category})</span> · {m.status === 'out' ? 'out' : `${Math.round(m.onHand)} ${m.unit || 'kg'} left`}
              </span>
            ))}
          </div>
        </div>
      )}
    </div>
  )
}
