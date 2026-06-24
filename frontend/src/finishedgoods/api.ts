import { apiGet, apiPost } from '../api/client'

export interface FinishedGoodsLot {
  _id: string; jobId: string; batchCode: string | null; clientSku: string | null
  productLabel: string | null; grainVariety: string | null; packSizeGrams: number | null
  packForm: string | null; producedQty: number; onHand: number; dispatched: number
  expiryDate: string | null; mrp: number | null; unitSellPrice: number | null; value: number
}

export const getFinishedGoods = (inStock = false) =>
  apiGet<{ items: FinishedGoodsLot[] }>(`/finished-goods${inStock ? '?inStock=1' : ''}`)
export const adjustFinishedGoodsLot = (lotId: string, delta: number, reason: string) =>
  apiPost(`/finished-goods/lots/${lotId}/adjust`, { delta, reason })
