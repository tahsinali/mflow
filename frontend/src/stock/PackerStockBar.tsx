import { useEffect, useState } from 'react'
import { getOnHand } from './api'

// Shown on the packer's fill card: remaining atta for the variety. (The low-stock alert button moved
// into the card's "Need help?" flow — see HelpButton's "Out of raw materials" option.)
export default function PackerStockBar({ grainVariety }: { grainVariety: string }) {
  const [onHand, setOnHand] = useState<number | null>(null)

  useEffect(() => {
    let live = true
    getOnHand().then(m => live && setOnHand(m[grainVariety] ?? 0)).catch(() => {})
    return () => { live = false }
  }, [grainVariety])

  return (
    <div className="mt-2 rounded-lg bg-gray-50 border border-gray-200 px-3 py-2">
      <div className="flex items-center justify-between">
        <span className="text-xs text-gray-500 capitalize">{grainVariety} atta left</span>
        <span className={`text-sm font-semibold tabular-nums ${onHand != null && onHand <= 0 ? 'text-red-600' : 'text-gray-900'}`}>
          {onHand == null ? '…' : `${Math.round(onHand)} kg`}
        </span>
      </div>
    </div>
  )
}
