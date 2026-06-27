import { apiGet, apiPatch, apiPost } from '../api/client'

export type PackingCategory = 'printed_pouch' | 'blank_pouch' | 'jar' | 'front_label' | 'back_label' | 'jar_label' | 'consumable'
export interface PackingInvoiceLine {
  description: string; qty: number; unit: string; unitCost: number | null
  hsn?: string | null; gstRate: number | null; batchRef?: string | null
  materialId: string | null; proposedName: string; proposedCategory: PackingCategory
  proposedSize: string | null; isNewMaterial: boolean
}
export interface PackingInvoiceDraft {
  _id: string; vendorName: string; vendorGstin?: string; invoiceNumber: string; date?: string
  status: 'review' | 'confirmed' | 'discarded'; lines: PackingInvoiceLine[]
}
// Minimal shape from GET /materials for the match dropdown.
export interface PackingMaterialLite { _id: string; name: string; category: string; size?: string }

export const uploadPackingInvoice = (dataBase64: string, force = false) =>
  apiPost<PackingInvoiceDraft | { error: string; draftId?: string }>('/packing-invoices/upload', { dataBase64, force })
export const getPackingInvoiceDrafts = () => apiGet<PackingInvoiceDraft[]>('/packing-invoices/')
export const getPackingInvoiceDraft = (id: string) => apiGet<PackingInvoiceDraft>(`/packing-invoices/${id}`)
export const patchPackingInvoiceLine = (id: string, idx: number, body: Partial<PackingInvoiceLine>) =>
  apiPatch<PackingInvoiceDraft>(`/packing-invoices/${id}/line/${idx}`, body)
export const confirmPackingInvoice = (id: string) => apiPost<{ ok: boolean; receipts: number }>(`/packing-invoices/${id}/confirm`, {})
export const discardPackingInvoice = (id: string) => apiPost<{ ok: boolean }>(`/packing-invoices/${id}/discard`, {})
export const getPackingMaterialsLite = () => apiGet<{ items: PackingMaterialLite[] }>('/materials')
