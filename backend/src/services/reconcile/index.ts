import type { ReconcileAdapter, ReconcileCategory } from './types'
import { flourAdapter } from './flourAdapter'
import { rawAdapter } from './rawAdapter'
import { finishedGoodsAdapter } from './finishedGoodsAdapter'
import { packingAdapter } from './packingAdapter'
import { fgSkuAdapter } from './fgSkuAdapter'

const ADAPTERS: Record<ReconcileCategory, ReconcileAdapter> = {
  flour: flourAdapter, raw: rawAdapter, finished_goods: finishedGoodsAdapter, finished_goods_sku: fgSkuAdapter, packing: packingAdapter,
}

export function reconcileAdapter(category: string): ReconcileAdapter | null {
  return (ADAPTERS as Record<string, ReconcileAdapter>)[category] ?? null
}

export type { ReconcilePlan, ReconcileItem, ReconcileCategory } from './types'
