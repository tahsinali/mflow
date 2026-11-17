export type ReconcileCategory = 'flour' | 'raw' | 'finished_goods' | 'finished_goods_sku' | 'packing'

export interface ReconcileWriteOff { lotId: string; label: string; qty: number; expired: boolean }
export interface ReconcileItem { itemId: string; label: string; unit: string; bookOnHand: number }

export interface ReconcilePlan {
  category: ReconcileCategory
  itemId: string
  label: string
  unit: string
  bookOnHand: number
  physicalQty: number
  gap: number                       // book − physical; >0 shrink, <0 overage, 0 balanced
  writeOffs: ReconcileWriteOff[]    // FEFO shrink allocation; [] for FG/packing/overage
  correction: number                // signed grouping-level delta not tied to a lot (overage>0, residual-shrink<0)
  residual: number                  // shrink that couldn't tie to a lot (≥0)
  resultingOnHand: number
}

export interface ReconcileAdapter {
  category: ReconcileCategory
  plan(orgId: string, itemId: string, physicalQty: number): Promise<ReconcilePlan>
  commit(orgId: string, itemId: string, physicalQty: number, userId: string): Promise<ReconcilePlan>
}
