import { apiGet, apiPost } from '../api/client'

export type StockStatus = 'ok' | 'amber' | 'red' | 'out'
export interface RawMaterialStock {
  _id: string; name: string; varietyKey: string; category: string; unit: string
  onHand: number; status: StockStatus
  parLevel: number; amberThreshold: number; redThreshold: number
}
export type LotStatus = 'open' | 'exhausted' | 'closed' | 'quarantined'
export interface GrainLot {
  _id: string; lotId: string; materialName: string; rawMaterialId: string
  qtyReceived: number; remaining: number; status: LotStatus
  supplierBatchRef?: string; qc?: { moisture?: number; foreignMatter?: number; result: 'pass' | 'hold' }
  receivedAt?: string; closedReason?: string
}
export interface Vendor { _id: string; name: string }

export const getRawStock = () => apiGet<{ items: RawMaterialStock[] }>('/raw-materials')
export const getLots = (status?: string) =>
  apiGet<{ items: GrainLot[] }>(`/raw-materials/lots${status ? `?status=${status}` : ''}`)
export const getVendors = () => apiGet<{ vendors: Vendor[] }>('/materials/vendors')

export interface InwardingBody {
  rawMaterialId: string; qtyReceived: number; vendorId?: string; supplierBatchRef?: string
  qc?: { moisture?: number; foreignMatter?: number; result: 'pass' | 'hold' }
  poId?: string; lineIndex?: number
}
export const recordInwarding = (body: InwardingBody) =>
  apiPost<{ _id: string; lotId: string; status: LotStatus }>('/raw-materials/inwarding', body)
export const closeLot = (id: string, closedReason?: string) =>
  apiPost(`/raw-materials/lots/${id}/close`, { closedReason })
export const disposeQuarantine = (id: string, decision: 'release' | 'reject') =>
  apiPost(`/raw-materials/lots/${id}/quarantine`, { decision })
