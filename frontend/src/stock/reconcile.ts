// frontend/src/stock/reconcile.ts
import { apiPost } from '../api/client'

export type ReconcileCategory = 'flour' | 'raw' | 'finished_goods' | 'finished_goods_sku' | 'packing'

export interface ReconcileItem { itemId: string; label: string; unit: string; bookOnHand: number }
export interface ReconcileWriteOff { lotId: string; label: string; qty: number; expired: boolean }
export interface ReconcilePlan {
  category: ReconcileCategory
  itemId: string
  label: string
  unit: string
  bookOnHand: number
  physicalQty: number
  gap: number
  writeOffs: ReconcileWriteOff[]
  correction: number
  residual: number
  resultingOnHand: number
}

export const reconcilePreview = (category: ReconcileCategory, itemId: string, physicalQty: number) =>
  apiPost<ReconcilePlan>(`/stock/reconcile/${category}/preview`, { itemId, physicalQty })
export const reconcileCommit = (category: ReconcileCategory, itemId: string, physicalQty: number) =>
  apiPost<ReconcilePlan>(`/stock/reconcile/${category}/commit`, { itemId, physicalQty })
