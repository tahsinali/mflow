import ProductConfig from '../models/ProductConfig'
import { computeStock } from './stock'
import type { IntermediateStockRow } from './dailyReview'

// Current on-hand of intermediate goods (milled/sieved flour) pooled by variety, for a levels-only
// panel. No demand/breach projection — just "how much milled flour is sitting in stock right now".
export async function computeIntermediateStock(orgId: string): Promise<IntermediateStockRow[]> {
  const [stock, cfgs] = await Promise.all([
    computeStock(orgId),
    // $ne:'blend' (not exact 'milled') so legacy configs with no stored productType still count as
    // intermediate goods — the schema default is 'milled' but isn't backfilled onto old docs.
    ProductConfig.find({ orgId, productType: { $ne: 'blend' } }).select('productKey name minStockKg').lean(),
  ])
  const cfgByKey = new Map((cfgs as any[]).map((c) => [c.productKey, c]))
  const rows: IntermediateStockRow[] = []
  for (const [variety, s] of Object.entries(stock)) {
    const cfg = cfgByKey.get(variety)
    const onHandKg = s.onHand
    const floorKg = Number(cfg?.minStockKg ?? 0)
    // skip long-dead rows (never a floor, nothing on hand); keep anything with stock or a set floor
    if (onHandKg === 0 && floorKg === 0) continue
    rows.push({
      productKey: variety,
      name: String(cfg?.name ?? variety),
      onHandKg,
      floorKg,
      belowFloor: floorKg > 0 && onHandKg < floorKg,
    })
  }
  // most at-risk first: below-floor rows, then lowest on-hand
  rows.sort((a, b) => Number(b.belowFloor) - Number(a.belowFloor) || a.onHandKg - b.onHandKg)
  return rows
}
