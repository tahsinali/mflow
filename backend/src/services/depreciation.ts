// Straight-line depreciation, full-month convention: an asset depreciates a full month from its
// purchase month, every month, until it is fully written down (accumulated hits cost − salvage) or
// disposed (the disposal month itself gets a full month; later months are zero). Pure + DB-free.

export interface DepreciableAsset {
  cost: number
  salvageValue: number
  usefulLifeYears: number
  purchaseMonth: string          // 'YYYY-MM'
  disposedMonth?: string | null  // 'YYYY-MM' or null
}
export interface AssetDepreciation { thisMonth: number; accumulated: number; bookValue: number }

const r2 = (n: number) => Math.round(n * 100) / 100
export const monthIndex = (m: string): number => { const [y, mo] = m.split('-').map(Number); return y * 12 + (mo - 1) }
const prevMonthStr = (m: string): string => { const [y, mo] = m.split('-').map(Number); return mo === 1 ? `${y - 1}-12` : `${y}-${String(mo - 1).padStart(2, '0')}` }

// Accumulated depreciation at the END of `month`, capped at the depreciable base and frozen at disposal.
function accumulatedAt(a: DepreciableAsset, month: string): number {
  const depreciable = Math.max(0, a.cost - a.salvageValue)
  if (a.usefulLifeYears <= 0 || depreciable === 0) return 0
  const start = monthIndex(a.purchaseMonth)
  // The last month that still earns depreciation: min(month, disposalMonth).
  const capMonth = a.disposedMonth ? Math.min(monthIndex(month), monthIndex(a.disposedMonth)) : monthIndex(month)
  const monthsElapsed = capMonth - start + 1
  if (monthsElapsed <= 0) return 0
  const monthly = depreciable / (a.usefulLifeYears * 12)
  return r2(Math.min(monthly * monthsElapsed, depreciable))
}

export function depreciationFor(a: DepreciableAsset, month: string): AssetDepreciation {
  const accumulated = accumulatedAt(a, month)
  const thisMonth = r2(accumulated - accumulatedAt(a, prevMonthStr(month)))
  return { thisMonth, accumulated, bookValue: r2(a.cost - accumulated) }
}

export function sumDepreciation(assets: DepreciableAsset[], month: string): AssetDepreciation {
  return assets.reduce<AssetDepreciation>((acc, a) => {
    const d = depreciationFor(a, month)
    return { thisMonth: r2(acc.thisMonth + d.thisMonth), accumulated: r2(acc.accumulated + d.accumulated), bookValue: r2(acc.bookValue + d.bookValue) }
  }, { thisMonth: 0, accumulated: 0, bookValue: 0 })
}
