import { apiGet, apiPatch, apiPost } from '../api/client'

export type StockStatus = 'ok' | 'amber' | 'red' | 'out'
export interface RawMaterialStock {
  _id: string; name: string; varietyKey: string; category: string; unit: string
  onHand: number; status: StockStatus
  parLevel: number; amberThreshold: number; redThreshold: number
}
export type LotStatus = 'open' | 'exhausted' | 'closed' | 'quarantined'
export interface LabReport { url: string; name?: string }
export interface GrainLot {
  _id: string; lotId: string; materialName: string; varietyKey?: string | null; rawMaterialId: string
  category?: string        // 'grain' | 'additive' | 'other' — grain vs intermediate goods
  qtyReceived: number; remaining: number; status: LotStatus
  supplierBatchRef?: string; vendorName?: string | null
  qc?: {
    moisture?: number; foreignMatter?: number; result: 'pass' | 'hold'
    photos?: { url: string; tag?: string }[]
    readings?: Record<string, number>
    visual?: Record<string, boolean>
    odour?: 'normal' | 'musty'
    fumigationDate?: string
    coa?: { url: string; name?: string }
    outOfSpec?: string[]; overrideNote?: string
  }
  labReports?: LabReport[]
  receivedAt?: string; closedReason?: string
  inspectedByName?: string; inspectedAt?: string
  expiresAt?: string        // lot-expiry best-before; absent for pre-feature / no-shelf-life lots
}
export interface Vendor { _id: string; name: string }

// filter: 'exclude=additive' (raw view) | 'category=additive' (intermediate view) | undefined (all).
export const getRawStock = (filter?: string) => apiGet<{ items: RawMaterialStock[] }>(`/raw-materials${filter ? `?${filter}` : ''}`)
export const getLots = (status?: string, filter?: string) => {
  const qs = [status ? `status=${status}` : '', filter ?? ''].filter(Boolean).join('&')
  return apiGet<{ items: GrainLot[]; expiryWarnDays?: number }>(`/raw-materials/lots${qs ? `?${qs}` : ''}`)
}
export const getVendors = () => apiGet<{ vendors: Vendor[] }>('/materials/vendors')

export interface InwardingBody {
  rawMaterialId: string; qtyReceived: number; vendorId?: string; supplierBatchRef?: string
  unitCost?: number
  qc?: { moisture?: number; foreignMatter?: number; result: 'pass' | 'hold' }
  poId?: string; lineIndex?: number
}
export const recordInwarding = (body: InwardingBody) =>
  apiPost<{ _id: string; lotId: string; status: LotStatus }>('/raw-materials/inwarding', body)
export const closeLot = (id: string, closedReason?: string) =>
  apiPost(`/raw-materials/lots/${id}/close`, { closedReason })
export const adjustLot = (lotId: string, delta: number, reason: string) =>
  apiPost(`/raw-materials/lots/${lotId}/adjust`, { delta, reason })
// Material-level adjustment — works even when the material has no lot yet (seeds/corrects on-hand).
// Optional unitCost pins what the seeded stock was actually worth; omitted, valuation falls back to
// the material's master price.
export const adjustMaterial = (materialId: string, delta: number, reason: string, unitCost?: number) =>
  apiPost(`/raw-materials/${materialId}/adjust`, { delta, reason, ...(unitCost != null ? { unitCost } : {}) })
export interface InwardInspectionQc {
  moisture?: number; foreignMatter?: number; notes?: string
  photos?: { url: string; tag: string }[]
  readings?: Record<string, number>
  visual?: Record<string, boolean>
  odour?: 'normal' | 'musty'
  fumigationDate?: string
  coa?: { url: string; name?: string }
  outOfSpec?: string[]; overrideNote?: string
}
export const disposeQuarantine = (
  id: string, decision: 'release' | 'reject',
  qc?: InwardInspectionQc,
  labReports?: LabReport[],
) =>
  apiPost(`/raw-materials/lots/${id}/quarantine`, { decision, qc, labReports })

export interface InvoiceLine {
  description: string; qty: number; unit: string; unitCost: number | null; hsn?: string; gstRate: number | null; batchRef?: string | null
  rawMaterialId: string | null; proposedName: string; proposedVarietyKey: string; proposedCategory: 'grain' | 'additive' | 'other'; isNewMaterial: boolean; lotId?: string | null
}
export interface InvoiceDraft {
  _id: string; vendorName: string; vendorGstin?: string; invoiceNumber: string; date?: string
  status: 'review' | 'confirmed' | 'discarded'; lines: InvoiceLine[]
}
export const uploadInvoice = (dataBase64: string, force = false) =>
  apiPost<InvoiceDraft | { error: string; draftId?: string }>('/vendor-invoices/upload', { dataBase64, force })
export const getInvoiceDrafts = () => apiGet<InvoiceDraft[]>('/vendor-invoices/')
export const getInvoiceDraft = (id: string) => apiGet<InvoiceDraft>(`/vendor-invoices/${id}`)
export const patchInvoiceLine = (id: string, idx: number, body: Partial<InvoiceLine>) =>
  apiPatch<InvoiceDraft>(`/vendor-invoices/${id}/line/${idx}`, body)
export const confirmInvoice = (id: string) => apiPost<{ ok: boolean; materials: number; lots: number }>(`/vendor-invoices/${id}/confirm`, {})
export const discardInvoice = (id: string) => apiPost<{ ok: boolean }>(`/vendor-invoices/${id}/discard`, {})
