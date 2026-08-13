import type { ReconcileAdapter, ReconcileCategory } from './types'
import { flourAdapter } from './flourAdapter'
import { rawAdapter } from './rawAdapter'
import { finishedGoodsAdapter } from './finishedGoodsAdapter'
import { packingAdapter } from './packingAdapter'

const ADAPTERS: Record<ReconcileCategory, ReconcileAdapter> = {
  flour: flourAdapter, raw: rawAdapter, finished_goods: finishedGoodsAdapter, packing: packingAdapter,
}

export function reconcileAdapter(category: string): ReconcileAdapter | null {
  return (ADAPTERS as Record<string, ReconcileAdapter>)[category] ?? null
}

export type { ReconcilePlan, ReconcileItem, ReconcileCategory } from './types'
