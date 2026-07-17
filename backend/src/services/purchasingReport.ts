import MaterialPO from '../models/MaterialPO'

// Cross-kind purchasing overview: every stock purchase order in one place, regardless of goods type
// (packing / raw / intermediate / whitelabel). Unlike the per-kind history lists this does NOT union
// in open POs outside the window — a report filtered to a date range must show ONLY what was raised in
// that range, or the numbers can't be trusted. Money figures here are gated to PO roles at the route.

export const PO_KINDS = ['packing', 'raw', 'intermediate', 'whitelabel', 'consumable'] as const
export type PoKind = (typeof PO_KINDS)[number]

// The stored PO status set that still counts as "in flight" (nothing received, or only partially).
const OPEN_STATUSES = new Set(['draft', 'pending_approval', 'approved', 'sent', 'partially_received'])

export interface PoLineLite { qtyOrdered?: number; qtyReceived?: number; estUnitCost?: number; unitCost?: number; gstRate?: number }

export interface PurchaseOrderRow {
  id: string
  kind: PoKind
  poNumber: string
  vendorName: string
  status: string
  open: boolean
  createdAt: string
  createdByName: string
  lineCount: number
  qtyOrdered: number
  qtyReceived: number
  subtotal: number // ex-tax ₹ ordered value
  tax: number      // ₹ GST on the ordered value
  total: number    // incl-tax ₹ ordered value
  receivedSubtotal: number // ex-tax ₹ actually received so far
  receipts: ReceiptLite[]  // goods-receipt photo evidence captured on each receive event
}

// One receipt-photo attachment (a picture of the physical receipt/challan), newest first in the row.
export interface ReceiptLite { photoUrl: string; receivedByName: string; receivedAt: string | null }

export interface VendorOption { id: string; name: string }
export interface KindSummary { kind: PoKind; count: number; total: number }
export interface PurchasingSummary {
  count: number
  openCount: number
  subtotal: number
  tax: number
  total: number
  receivedSubtotal: number
  byKind: KindSummary[]
}
export interface PurchasingReport {
  from: string | null
  to: string | null
  kind: PoKind | 'all'
  vendorId: string | null
  vendors: VendorOption[] // every vendor with a PO in the type+date window (for the filter dropdown)
  rows: PurchaseOrderRow[]
  summary: PurchasingSummary
}

// A line's unit cost: the exact cost captured at receipt wins, else the good-faith estimate, else 0.
const lineCost = (l: PoLineLite) => Number(l.unitCost) || Number(l.estUnitCost) || 0

export async function computePurchasingReport(
  orgId: string,
  opts: { kind?: string; from?: string; to?: string; vendorId?: string },
): Promise<PurchasingReport> {
  const kind: PoKind | 'all' = PO_KINDS.includes(opts.kind as PoKind) ? (opts.kind as PoKind) : 'all'
  const vendorId = opts.vendorId && opts.vendorId.trim() ? opts.vendorId.trim() : null

  const query: Record<string, unknown> = { orgId }
  if (kind !== 'all') query.kind = kind

  const fromD = opts.from ? new Date(opts.from) : null
  const toD = opts.to ? new Date(opts.to) : null
  const range: Record<string, Date> = {}
  if (fromD && !isNaN(fromD.getTime())) range.$gte = fromD
  if (toD && !isNaN(toD.getTime())) range.$lte = toD
  if (Object.keys(range).length) query.createdAt = range

  const allPos = await MaterialPO.find(query).sort({ createdAt: -1 }).populate('vendorId', 'name').lean()

  // Vendor dropdown options are the distinct vendors across the type+date window, computed BEFORE the
  // vendor filter so selecting one never collapses the list to just that vendor.
  const vendorMap = new Map<string, string>()
  for (const po of allPos as any[]) {
    if (po.vendorId && po.vendorId._id) vendorMap.set(String(po.vendorId._id), String(po.vendorId.name ?? '—'))
  }
  const vendors: VendorOption[] = [...vendorMap.entries()]
    .map(([id, name]) => ({ id, name }))
    .sort((a, b) => a.name.localeCompare(b.name))

  const pos = vendorId ? allPos.filter((po: any) => po.vendorId && String(po.vendorId._id) === vendorId) : allPos

  const rows: PurchaseOrderRow[] = pos.map((po: any) => {
    const lines: PoLineLite[] = Array.isArray(po.lines) ? po.lines : []
    let qtyOrdered = 0, qtyReceived = 0, subtotal = 0, tax = 0, receivedSubtotal = 0
    for (const l of lines) {
      const cost = lineCost(l)
      const qo = Number(l.qtyOrdered) || 0
      const qr = Number(l.qtyReceived) || 0
      const gst = Number(l.gstRate) || 0
      qtyOrdered += qo
      qtyReceived += qr
      subtotal += qo * cost
      tax += qo * cost * (gst / 100)
      receivedSubtotal += qr * cost
    }
    const status = String(po.status ?? 'draft')
    const receipts: ReceiptLite[] = (Array.isArray(po.receipts) ? po.receipts : [])
      .filter((r: any) => r && typeof r.photoUrl === 'string' && r.photoUrl)
      .map((r: any) => ({
        photoUrl: String(r.photoUrl),
        receivedByName: String(r.receivedByName ?? ''),
        receivedAt: r.receivedAt ? new Date(r.receivedAt).toISOString() : null,
      }))
      .sort((a: ReceiptLite, b: ReceiptLite) => (b.receivedAt ?? '').localeCompare(a.receivedAt ?? ''))
    return {
      id: String(po._id),
      kind: (po.kind ?? 'packing') as PoKind,
      poNumber: String(po.poNumber ?? ''),
      vendorName: (po.vendorId && po.vendorId.name) ? String(po.vendorId.name) : '—',
      status,
      open: OPEN_STATUSES.has(status),
      createdAt: po.createdAt ? new Date(po.createdAt).toISOString() : new Date(0).toISOString(),
      createdByName: String(po.createdByName ?? ''),
      lineCount: lines.length,
      qtyOrdered: Math.round(qtyOrdered * 100) / 100,
      qtyReceived: Math.round(qtyReceived * 100) / 100,
      subtotal: Math.round(subtotal),
      tax: Math.round(tax),
      total: Math.round(subtotal + tax),
      receivedSubtotal: Math.round(receivedSubtotal),
      receipts,
    }
  })

  const byKindMap = new Map<PoKind, KindSummary>()
  for (const k of PO_KINDS) byKindMap.set(k, { kind: k, count: 0, total: 0 })
  let subtotal = 0, tax = 0, total = 0, receivedSubtotal = 0, openCount = 0
  for (const r of rows) {
    subtotal += r.subtotal
    tax += r.tax
    total += r.total
    receivedSubtotal += r.receivedSubtotal
    if (r.open) openCount++
    const k = byKindMap.get(r.kind)
    if (k) { k.count++; k.total += r.total }
  }

  return {
    from: fromD && !isNaN(fromD.getTime()) ? fromD.toISOString() : null,
    to: toD && !isNaN(toD.getTime()) ? toD.toISOString() : null,
    kind,
    vendorId,
    vendors,
    rows,
    summary: {
      count: rows.length,
      openCount,
      subtotal: Math.round(subtotal),
      tax: Math.round(tax),
      total: Math.round(total),
      receivedSubtotal: Math.round(receivedSubtotal),
      byKind: [...byKindMap.values()].filter(k => k.count > 0),
    },
  }
}
