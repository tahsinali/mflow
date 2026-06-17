import { useEffect, useState } from 'react'
import { getAlerts, type StockAlert } from './api'

// Floor low-stock alert (L2): varieties projected short within the horizon. Shown to miller/siever
// so they can produce more. Polled in-app (no server-side push needed).
export default function LowStockBanner() {
  const [alerts, setAlerts] = useState<StockAlert[]>([])

  useEffect(() => {
    let active = true
    const load = async () => {
      try { const a = await getAlerts(); if (active) setAlerts(a) } catch { /* role not permitted / offline */ }
    }
    load()
    const id = setInterval(load, 60_000)
    return () => { active = false; clearInterval(id) }
  }, [])

  if (alerts.length === 0) return null

  return (
    <div className="mx-4 mt-3 rounded-lg bg-amber-50 border border-amber-300 px-3 py-2 text-amber-900">
      <p className="text-xs font-semibold">⚠ Low stock — produce more</p>
      <div className="mt-1 flex flex-wrap gap-1.5">
        {alerts.map(a => (
          <span key={a.grainVariety} className="text-xs bg-white border border-amber-200 rounded px-2 py-0.5">
            <span className="capitalize font-medium">{a.grainVariety}</span> · short {a.shortfallDay?.slice(5)} · {Math.round(a.onHand)} kg on hand
          </span>
        ))}
      </div>
    </div>
  )
}
