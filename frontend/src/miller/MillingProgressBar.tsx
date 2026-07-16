import { useEffect, useState } from 'react'
import { apiGet } from '../api/client'
import { grainForFlour, useYieldPct } from './grainYield'

interface MillRun { status: string; hopperLoads: { kg: number }[] }

// Compact milling progress (grain loaded vs target) for the miller's task card / list view. The grain
// target = flour target ÷ the variety's yield (grainForFlour) — same figure the run form shows.
export default function MillingProgressBar({ jobId, targetQty, variety }: { jobId: string; targetQty?: number; variety?: string }) {
  const [loadedKg, setLoadedKg] = useState(0)
  const yieldPct = useYieldPct(variety)

  useEffect(() => {
    if (!jobId) return
    let on = true
    const fetch = () => apiGet<MillRun[]>(`/mill-runs?jobId=${jobId}`)
      .then(rs => { if (on) setLoadedKg(rs.reduce((s, r) => s + r.hopperLoads.reduce((a, l) => a + l.kg, 0), 0)) })
      .catch(() => {})
    fetch()
    const id = setInterval(fetch, 15000)
    return () => { on = false; clearInterval(id) }
  }, [jobId])

  const target = grainForFlour(targetQty, yieldPct)
  if (!target) return null
  const pct = Math.min(100, (loadedKg / target) * 100)
  const over = loadedKg > target

  return (
    <div className="mt-2">
      <div className="flex justify-between text-[11px] text-gray-500 mb-0.5">
        <span>Milling: {loadedKg} / {target} kg grain</span>
        <span>{pct.toFixed(0)}%</span>
      </div>
      <div className="h-1.5 bg-gray-100 rounded-full overflow-hidden">
        <div className={`h-full ${over ? 'bg-amber-500' : 'bg-green-500'}`} style={{ width: `${pct}%` }} />
      </div>
    </div>
  )
}
