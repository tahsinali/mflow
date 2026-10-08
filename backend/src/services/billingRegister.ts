import Challan, { DISPATCHED_STATUSES } from '../models/Challan'
import GrnReceipt from '../models/GrnReceipt'
import ClientTerms from '../models/ClientTerms'
import ProductionJob from '../models/ProductionJob'
import { lineValue } from './grnReconcile'
import { allocateReceived, candidateChallans, isPlaceholderInvoiceNo } from './invoiceAttribution'

// B2B Billing register: one row per dispatched challan (= one invoice) in a dispatch-date window, with the
// GRN value of the uploads attributed to THAT challan (services/invoiceAttribution.ts; a GRN receipting several
// dispatches contributes its split share to each), plus one row per GRN
// upload that couldn't be attributed — so received value never silently vanishes from the totals.
// Money uses the same GST-inclusive lineValue as GRN reconciliation, so this page and SO Dispatch agree.

export type RowGrnStatus = 'awaiting' | 'received' | 'short' | 'excess'

export interface RegisterRow {
  challanId: string
  dispatchedAt: string | null
  invoiceNo: string | null            // null ⇒ placeholder (dispatched without a real invoice number yet)
  invoiceNoSource: 'dispatch' | 'grn' | 'credit_note'
  poNumbers: string[]
  clientGstin: string
  clientName: string | null
  customer: string                    // short name ?? legal name ?? GSTIN
  channel: string | null
  invoiceValue: number
  grnValue: number | null             // null ⇒ no GRN attributed yet
  variance: number | null
  grnStatus: RowGrnStatus
  grnCount: number
  matchedByQty: boolean               // at least one attributed GRN was pinned by quantities, not invoice number
}

export interface UnallocatedGrn {
  grnReceiptId: string
  fileHash: string
  fileUrl: string | null
  uploadedAt: string
  poNumber: string
  clientGstin: string
  customer: string
  channel: string | null
  parsedInvoiceNos: string[]
  note: 'invoice_mismatch' | 'ambiguous' | 'no_dispatch' | null
  grnValue: number | null             // null when nothing on the PO is priced (no dispatch to price against)
  candidates: { challanId: string; invoiceNo: string | null; dispatchedAt: string | null; invoiceValue: number }[]
}

const r2 = (n: number) => Math.round(n * 100) / 100
const iso = (d: any) => (d ? new Date(d).toISOString() : null)

interface PricedSku { units: number; price: number; gstRate: number }
function skuTable(lines: any[]): Map<string, PricedSku> {
  const m = new Map<string, PricedSku>()
  for (const l of lines ?? []) {
    const ex = m.get(l.clientSku)
    if (ex) ex.units += Number(l.dispatchedUnits) || 0
    else m.set(l.clientSku, { units: Number(l.dispatchedUnits) || 0, price: Number(l.unitSellPrice) || 0, gstRate: Number(l.gstRate) || 0 })
  }
  return m
}
const invoiceValueOf = (lines: any[], mode: 'intra' | 'inter') =>
  r2((lines ?? []).reduce((s, l) => s + lineValue(Number(l.dispatchedUnits) || 0, Number(l.unitSellPrice) || 0, Number(l.gstRate) || 0, mode), 0))

// Received value of GRN lines priced at a challan's own per-SKU sell price. SKUs the challan never shipped
// contribute nothing (they'd have no price) — attribution already refuses a GRN naming such a SKU.
function receivedValue(grnLines: { clientSku: string; receivedQty: number }[], skus: Map<string, PricedSku>, mode: 'intra' | 'inter'): { value: number; recv: Map<string, number> } {
  const recv = new Map<string, number>()
  for (const l of grnLines) recv.set(l.clientSku, (recv.get(l.clientSku) ?? 0) + (Number(l.receivedQty) || 0))
  let value = 0
  for (const [sku, qty] of recv) { const p = skus.get(sku); if (p) value += lineValue(qty, p.price, p.gstRate, mode) }
  return { value: r2(value), recv }
}

export async function buildBillingRegister(orgId: string, from: Date, to: Date): Promise<{ rows: RegisterRow[]; unallocated: UnallocatedGrn[] }> {
  const [challans, terms] = await Promise.all([
    Challan.find({ orgId, status: { $in: DISPATCHED_STATUSES }, dispatchedAt: { $gte: from, $lt: to }, isTest: { $ne: true } })
      .select('clientGstin clientName poNumbers externalInvoiceNo invoiceNoSource gstMode lines dispatchedAt').sort({ dispatchedAt: -1 }).lean() as Promise<any[]>,
    ClientTerms.find({ orgId }).select('clientGstin clientName shortName channel').lean() as Promise<any[]>,
  ])
  const termsBy = new Map(terms.map(t => [String(t.clientGstin), t]))
  const customerOf = (gstin: string, name?: string | null) => termsBy.get(gstin)?.shortName || name || termsBy.get(gstin)?.clientName || gstin
  const channelOf = (gstin: string) => termsBy.get(gstin)?.channel ?? null

  // Legacy challans carry no poNumbers tag — recover the PO from each line's job (dispatchAttribution's rule).
  const untaggedJobIds = challans.filter(c => !(c.poNumbers ?? []).length).flatMap(c => (c.lines ?? []).map((l: any) => l.jobId)).filter(Boolean)
  const jobPo = new Map<string, string>()
  if (untaggedJobIds.length) {
    const jobs = await ProductionJob.find({ orgId, _id: { $in: untaggedJobIds } }).select('poNumber').lean() as any[]
    for (const j of jobs) if (j.poNumber) jobPo.set(String(j._id), j.poNumber)
  }
  const posOf = (c: any): string[] => (c.poNumbers ?? []).length
    ? c.poNumbers
    : [...new Set<string>((c.lines ?? []).map((l: any) => jobPo.get(String(l.jobId))).filter(Boolean))]

  const allPos = [...new Set(challans.flatMap(posOf))]
  const receipts = await GrnReceipt.find({
    orgId, isTest: { $ne: true },
    $or: [{ poNumber: { $in: allPos } }, { grns: { $elemMatch: { uploadedAt: { $gte: from, $lt: to } } } }],
  }).select('poNumber clientGstin grns').lean() as any[]

  // Received qty per challan. An upload pinned to several challans (a GRN receipting several dispatches) is
  // split across them by allocateReceived, in dispatch order, using each challan's own dispatched units —
  // so the pinned challans' docs are fetched even when they fall outside the window.
  const pinnedIds = [...new Set(receipts.flatMap(r => (r.grns ?? []).flatMap((g: any) => (g.challanIds ?? []).map(String))))]
  const pinnedDocs = new Map<string, any>(challans.map(c => [String(c._id), c]))
  const missing = pinnedIds.filter(id => !pinnedDocs.has(id))
  if (missing.length) {
    for (const d of await Challan.find({ orgId, _id: { $in: missing } }).select('lines dispatchedAt').lean() as any[]) pinnedDocs.set(String(d._id), d)
  }
  // Uploads pinned to the SAME set of challans are pooled before splitting, so two partial GRNs for one
  // multi-dispatch receipt don't each fill the first dispatch.
  const groups = new Map<string, { ids: string[]; lines: { clientSku: string; receivedQty: number }[]; uploads: any[] }>()
  for (const r of receipts) for (const g of r.grns ?? []) {
    const ids = [...new Set(((g.challanIds ?? []) as any[]).map(String))].filter(id => pinnedDocs.has(id)).sort()
    if (!ids.length) continue
    const k = ids.join(' ')
    const e = groups.get(k) ?? { ids, lines: [], uploads: [] }
    e.lines.push(...(g.parsedLines ?? [])); e.uploads.push(g)
    groups.set(k, e)
  }
  const recvByChallan = new Map<string, { lines: { clientSku: string; receivedQty: number }[]; uploads: any[] }>()
  for (const grp of groups.values()) {
    const targets = grp.ids
      .map(id => ({ challanId: id, at: new Date(pinnedDocs.get(id).dispatchedAt ?? 0).getTime(), units: new Map([...skuTable(pinnedDocs.get(id).lines)].map(([s, p]) => [s, p.units])) }))
      .sort((a, b) => a.at - b.at)
    const split = allocateReceived(grp.lines, targets)
    for (const t of targets) {
      const e = recvByChallan.get(t.challanId) ?? { lines: [], uploads: [] }
      if (targets.length === 1) e.lines.push(...grp.lines)   // whole receipt, including SKUs the challan never shipped (priced at 0)
      else for (const [clientSku, receivedQty] of split.get(t.challanId)!) e.lines.push({ clientSku, receivedQty })
      e.uploads.push(...grp.uploads)
      recvByChallan.set(t.challanId, e)
    }
  }

  const rows: RegisterRow[] = challans.map(c => {
    const mode: 'intra' | 'inter' = c.gstMode ?? 'inter'
    const skus = skuTable(c.lines)
    const got = recvByChallan.get(String(c._id))
    const uploads = got?.uploads ?? []
    const invoiceValue = invoiceValueOf(c.lines, mode)
    let grnValue: number | null = null
    let grnStatus: RowGrnStatus = 'awaiting'
    if (uploads.length) {
      const { value, recv } = receivedValue(got!.lines, skus, mode)
      grnValue = value
      const diffs = [...skus].map(([sku, p]) => (recv.get(sku) ?? 0) - p.units)
      grnStatus = diffs.some(d => d < 0) ? 'short' : diffs.some(d => d > 0) ? 'excess' : 'received'
    }
    return {
      challanId: String(c._id),
      dispatchedAt: iso(c.dispatchedAt),
      invoiceNo: isPlaceholderInvoiceNo(c.externalInvoiceNo) ? null : String(c.externalInvoiceNo).trim(),
      invoiceNoSource: c.invoiceNoSource === 'grn' || c.invoiceNoSource === 'credit_note' ? c.invoiceNoSource : 'dispatch',
      poNumbers: posOf(c),
      clientGstin: c.clientGstin,
      clientName: c.clientName ?? null,
      customer: customerOf(c.clientGstin, c.clientName),
      channel: channelOf(c.clientGstin),
      invoiceValue,
      grnValue,
      variance: grnValue == null ? null : r2(invoiceValue - grnValue),
      grnStatus,
      grnCount: uploads.length,
      matchedByQty: uploads.some(u => u.matchedBy === 'qty_fit'),
    }
  })

  // Unattributed uploads: those landing in the window, or on a PO that has an invoice row in the window.
  const rowPos = new Set(allPos)
  const unallocated: UnallocatedGrn[] = []
  const candCache = new Map<string, { cands: Awaited<ReturnType<typeof candidateChallans>>; docs: Map<string, any> }>()
  for (const r of receipts) {
    const loose = (r.grns ?? []).filter((g: any) => !(g.challanIds ?? []).length &&
      (rowPos.has(r.poNumber) || (new Date(g.uploadedAt) >= from && new Date(g.uploadedAt) < to)))
    if (!loose.length) continue
    const key = `${r.poNumber} ${r.clientGstin}`
    if (!candCache.has(key)) {
      const cands = await candidateChallans(orgId, r.poNumber, r.clientGstin)
      const docs = cands.length
        ? new Map(((await Challan.find({ orgId, _id: { $in: cands.map(c => c.challanId) } }).select('lines gstMode externalInvoiceNo dispatchedAt').lean()) as any[]).map(d => [String(d._id), d]))
        : new Map<string, any>()
      candCache.set(key, { cands, docs })
    }
    const { cands, docs } = candCache.get(key)!
    const candidates = cands.map(c => {
      const d = docs.get(c.challanId)
      return { challanId: c.challanId, invoiceNo: isPlaceholderInvoiceNo(d?.externalInvoiceNo) ? null : d.externalInvoiceNo,
               dispatchedAt: iso(d?.dispatchedAt), invoiceValue: d ? invoiceValueOf(d.lines, d.gstMode ?? 'inter') : 0 }
    })
    // Price the loose GRN at the PO's dispatched sell prices (first challan naming each SKU).
    const priceDocs = [...docs.values()]
    const prices = new Map<string, PricedSku>()
    for (const d of priceDocs) for (const [sku, p] of skuTable(d.lines)) if (!prices.has(sku)) prices.set(sku, p)
    const mode: 'intra' | 'inter' = priceDocs[0]?.gstMode ?? 'inter'
    for (const g of loose) {
      unallocated.push({
        grnReceiptId: String(r._id), fileHash: g.fileHash, fileUrl: g.fileUrl ?? null, uploadedAt: iso(g.uploadedAt)!,
        poNumber: r.poNumber, clientGstin: r.clientGstin,
        customer: customerOf(r.clientGstin), channel: channelOf(r.clientGstin),
        parsedInvoiceNos: g.parsedInvoiceNos ?? [], note: g.attributionNote ?? null,
        grnValue: prices.size ? receivedValue(g.parsedLines ?? [], prices, mode).value : null,
        candidates,
      })
    }
  }
  unallocated.sort((a, b) => b.uploadedAt.localeCompare(a.uploadedAt))
  return { rows, unallocated }
}
