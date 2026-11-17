import { apiGet, apiPost } from '../api/client'

export interface FinishedGoodsLot {
  _id: string; jobId: string; batchCode: string | null; clientSku: string | null
  productLabel: string | null; grainVariety: string | null; packSizeGrams: number | null
  packForm: string | null; producedQty: number; onHand: number; dispatched: number
  expiryDate: string | null; mrp: number | null; unitSellPrice: number | null; value: number
  unitCost?: number | null; source?: 'production' | 'white_label'; receivedAt?: string | null
}

export const getFinishedGoods = (inStock = false) =>
  apiGet<{ items: FinishedGoodsLot[] }>(`/finished-goods${inStock ? '?inStock=1' : ''}`)
export const adjustFinishedGoodsLot = (lotId: string, delta: number, reason: string) =>
  apiPost(`/finished-goods/lots/${lotId}/adjust`, { delta, reason })

export interface FlowValue {
  units: number; nlc: number; mrp: number; selling: number
  gstNlc: number; gstMrp: number; gstSelling: number
}
export interface ProductValue extends FlowValue { product: string; clientSku: string }
export interface WindowReport {
  key: string; label: string; from: string; to: string
  sealed: FlowValue; dispatched: FlowValue
  sealedByProduct: ProductValue[]; dispatchedByProduct: ProductValue[]
}
export interface FgValueReport {
  asOf: string
  onHand: FlowValue
  onHandByProduct: ProductValue[]
  windows: WindowReport[]
  missingPrices: { clientSku: string; productLabel: string; missing: string[] }[]
}

export const getFgValueReport = (from?: string, to?: string) => {
  const q = from && to ? `?from=${from}&to=${to}` : ''
  return apiGet<FgValueReport>(`/finished-goods/value-report${q}`)
}
