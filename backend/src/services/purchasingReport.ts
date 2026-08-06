import MaterialPO from '../models/MaterialPO'
import RawMaterial from '../models/RawMaterial'
import PackingMaterial from '../models/PackingMaterial'
import Consumable from '../models/Consumable'
import ClientSkuMapping from '../models/ClientSkuMapping'

// Cross-kind purchasing overview: every stock purchase order in one place, regardless of goods type
// (packing / raw / intermediate / whitelabel). Unlike the per-kind history lists this does NOT union
// in open POs outside the window — a report filtered to a date range must show ONLY what was raised in
// that range, or the numbers can't be trusted. Money figures here are gated to PO roles at the route.

export const PO_KINDS = ['packing', 'raw', 'intermediate', 'whitelabel', 'consumable'] as const
export type PoKind = (typeof PO_KINDS)[number]

// The stored PO status set that still counts as "in flight" (nothing received, or only partially).
const OPEN_STATUSES = new Set(['draft', 'pending_approval', 'approved', 'sent', 'partially_received'])

// Statuses that represent an outstanding action on the consolidated Raise/Approve PO page.
// A PO awaiting the plant manager's approval, vs. an approved PO whose goods are still to be received.
const PENDING_APPROVAL_STATUSES = ['pending_approval']
const AWAITING_RECEIPT_STATUSES = ['approved', 'sent', 'partially_received']

export interface PoLineLite { materialId?: unknown; qtyOrdered?: number; qtyReceived?: number; estUnitCost?: number; unitCost?: number; gstRate?: number }

// A line as shown in the PO detail drawer: resolved item name + qty/₹ (₹ zeroed for non-plant-manager).
export interface PoLineDetail {
  name: string
  qtyOrdered: number
  qtyReceived: number
  unitCost: number // actual-at-receipt if present else the estimate; 0 when money is hidden
  gstRate: number
}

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
  lines: PoLineDetail[]    // per-line breakdown for the detail drawer (item names resolved)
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
  money: boolean          // false ⇒ ₹ figures below are zeroed (viewer isn't the plant manager)
  vendors: VendorOption[] // every vendor with a PO in the type+date window (for the filter dropdown)
  rows: PurchaseOrderRow[]
  summary: PurchasingSummary
}

// A line's unit cost: the exact cost captured at receipt wins, else the good-faith estimate, else 0.
const lineCost = (l: PoLineLite) => Number(l.unitCost) || Number(l.estUnitCost) || 0

export async function computePurchasingReport(
  orgId: string,
  opts: { kind?: string; from?: string; to?: string; vendorId?: string; money?: boolean },
): Promise<PurchasingReport> {
  // ₹ figures are plant-manager-only across MFlow. When the viewer can't see money we still return the
  // full row/summary shape (counts, statuses, receipts) but zero every rupee field, so the client can
  // render the page without ever receiving the amounts.
  const money = opts.money !== false
  const rupee = (n: number) => money ? Math.round(n) : 0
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

  // Resolve line-item names for the detail drawer. Which collection a line's materialId lives in
  // depends on the PO kind (raw+intermediate → RawMaterial, packing → PackingMaterial, consumable →
  // Consumable, whitelabel → ClientSkuMapping). Gather the ids per collection, one batched query each.
  const idsFor = { rawMat: new Set<string>(), packing: new Set<string>(), consumable: new Set<string>(), sku: new Set<string>() }
  const bucketOf = (kind: string) =>
    kind === 'packing' ? idsFor.packing : kind === 'consumable' ? idsFor.consumable : kind === 'whitelabel' ? idsFor.sku : idsFor.rawMat
  for (const po of pos as any[]) {
    for (const l of (Array.isArray(po.lines) ? po.lines : [])) {
      if (l && l.materialId) bucketOf(String(po.kind ?? 'packing')).add(String(l.materialId))
    }
  }
  const nameMap = new Map<string, string>()
  const collect = async (model: any, ids: Set<string>, toName: (d: any) => string) => {
    if (!ids.size) return
    const docs = await model.find({ _id: { $in: [...ids] } }).lean()
    for (const d of docs) nameMap.set(String(d._id), toName(d))
  }
  await Promise.all([
    collect(RawMaterial, idsFor.rawMat, (d) => String(d.name ?? '')),
    collect(PackingMaterial, idsFor.packing, (d) => d.category ? `${d.name} ${String(d.category).replace(/_/g, ' ')}` : String(d.name ?? '')),
    collect(Consumable, idsFor.consumable, (d) => String(d.name ?? '')),
    collect(ClientSkuMapping, idsFor.sku, (d) => `${d.productLabel ?? ''} (${d.clientSku ?? ''})`),
  ])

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
      subtotal: rupee(subtotal),
      tax: rupee(tax),
      total: rupee(subtotal + tax),
      receivedSubtotal: rupee(receivedSubtotal),
      receipts,
      lines: lines.map((l): PoLineDetail => ({
        name: nameMap.get(String(l.materialId)) || 'Unknown item',
        qtyOrdered: Number(l.qtyOrdered) || 0,
        qtyReceived: Number(l.qtyReceived) || 0,
        unitCost: money ? lineCost(l) : 0, // per-unit ₹ keeps decimals (unlike the rounded row totals)
        gstRate: Number(l.gstRate) || 0,
      })),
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
    money,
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

// ---- Pending actions (Raise/Approve PO badges) ----------------------------
// Window-independent counts of the two outstanding actions on the consolidated page, so a manager
// always sees what needs doing regardless of the history date filter. `byKind` lets the page point the
// user at the exact type to open. Money-free by design — these are counts, not amounts.
export interface PendingBucket { total: number; byKind: Partial<Record<PoKind, number>> }
export interface PendingActions { pendingApproval: PendingBucket; awaitingReceipt: PendingBucket }

export async function computePendingActions(orgId: string): Promise<PendingActions> {
  const grouped = await MaterialPO.aggregate<{ _id: { kind: string; status: string }; n: number }>([
    { $match: { orgId, status: { $in: [...PENDING_APPROVAL_STATUSES, ...AWAITING_RECEIPT_STATUSES] } } },
    { $group: { _id: { kind: '$kind', status: '$status' }, n: { $sum: 1 } } },
  ])

  const pendingApproval: PendingBucket = { total: 0, byKind: {} }
  const awaitingReceipt: PendingBucket = { total: 0, byKind: {} }
  const approvalSet = new Set(PENDING_APPROVAL_STATUSES)

  for (const g of grouped) {
    const kind = (PO_KINDS.includes(g._id.kind as PoKind) ? g._id.kind : 'packing') as PoKind
    const bucket = approvalSet.has(g._id.status) ? pendingApproval : awaitingReceipt
    bucket.total += g.n
    bucket.byKind[kind] = (bucket.byKind[kind] ?? 0) + g.n
  }
  return { pendingApproval, awaitingReceipt }
}
