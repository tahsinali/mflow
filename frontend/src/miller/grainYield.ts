import { useEffect, useState } from 'react'
import { apiGet } from '../api/client'

// One place to turn a finished-flour target into the grain (input) you must load — the EXACT inverse
// of extraction yield: flour = grain × yield ⟹ grain = flour ÷ yield. This replaces two inconsistent
// approximations that used to disagree on screen: the compact progress bar multiplied by a hardcoded
// 1.05, while the run form multiplied by (2 − yield); e.g. a 3021.6 kg flour target read 3173 on the
// card and 3264 in the form, when the correct grain-to-load at 92% yield is ~3285. Ceil to whole kg.
export const DEFAULT_YIELD = 0.92

export function grainForFlour(flourKg: number | undefined, yieldPct: number): number | null {
  return typeof flourKg === 'number' && flourKg > 0 && yieldPct > 0 ? Math.ceil(flourKg / yieldPct) : null
}

// The configured extraction yield for a grain variety (from product-config), defaulting to 0.92 until
// it loads / when unset. Shared so the card and the form always show the same grain target.
export function useYieldPct(variety?: string): number {
  const [yieldPct, setYieldPct] = useState(DEFAULT_YIELD)
  useEffect(() => {
    if (!variety) return
    let on = true
    apiGet<{ productKey: string; yieldPct?: number }[]>('/product-config')
      .then(cfgs => { if (!on) return; const c = cfgs.find(c => c.productKey === variety); if (c?.yieldPct) setYieldPct(c.yieldPct) })
      .catch(() => {})
    return () => { on = false }
  }, [variety])
  return yieldPct
}
