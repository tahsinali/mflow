import GrnReceipt from '../models/GrnReceipt'
import Challan from '../models/Challan'
import Invoice from '../models/Invoice'
import AccountEntry from '../models/AccountEntry'
import { draftForMemberPo, dispatchedToPo } from './dispatchOps'
import { attributedDispatchLines } from './dispatchAttribution'
import { startOfTodayIST } from './poExpiry'
import { skuName } from './skuName'

// Dispatch reads the ORDER, not production. One line per SKU on the PO: what was ordered, what has
// already gone out, what is still owed. The operator types how many are going out now (a part
// shipment is normal) and which batch they came from.
//
// This used to be built by iterating the PO's ProductionJobs, which meant a SKU with no job never
// appeared on the page at all and the quantity was capped by what some job had packed. On the floor
// that cap was what stopped dispatch being recorded: jobs sat untouched, their packed count stayed 0,
// so nothing could ship. Goods left the building anyway and the paperwork diverged. Nothing here
// consults a job.
export interface PoDispatchLine {
  clientSku: string; productLabel: string
  // remainingUnits is the ceiling: still owed (ordered − dispatched) PLUS grnShortUnits, so an invoiced
  // dispatch the client GRN'd short can be shipped again on a fresh invoice (Shobhit 2026-12-03).
  orderedUnits: number; dispatchedUnits: number; remainingUnits: number
  // What to pre-fill: the outstanding balance only. A re-ship of GRN-short units is allowed up to
  // remainingUnits but never pre-filled — it has to be typed on purpose.
  suggestedUnits: number
  // What the client's GRNs say they actually took in, summed across every GRN on this PO. Display only.
  // null = no GRN yet, which is different from a GRN that reported zero.
  receivedUnits: number | null
  // Units on dispatches a GRN has receipted that the GRN did not take in. Only dispatches a GRN is pinned
  // to count, so a dispatch whose GRN is merely late never reads as goods to re-ship.
  grnShortUnits: number
  unitSellPrice: number | null; hsn: string | null; gstRate: number | null
  packSizeGrams: number | null; coo: string
}

// The most recent dispatch on this PO, and whether it can still be corrected in place. Carried on
// the read so the page can offer "correct this" — and grey it out for the same reason the route
// would refuse — without a second round trip or a second copy of the guards.
export interface LastDispatch {
  challanId: string; challanNo: string | null
  invoiceId: string | null; invoiceNo: string | null
  dispatchedAt: string | null
  units: number
  lines: { clientSku: string; units: number; batchCode: string | null }[]
  /** null = correctable. Otherwise the guard that blocks it, for the operator-facing reason. */
  blockedBy: string | null
  notes: string | null   // what the invoice's Notes say — prefilled when the dispatch is corrected
  shipTo: string | null  // the invoice's Ship To — prefilled when the dispatch is corrected
}

export interface PoDispatchHeader {
  poNumber: string; clientGstin: string; clientName: string | null; draftId: string
  lastDispatch: LastDispatch | null
  // The order's own expiry date, and whether it has gone by. Surfaced here so the dispatcher can see
  // (and a manager can extend) it without leaving the screen they are shipping from — an expired PO is
  // still fully workable, the date just needs moving or the order closing by hand.
  poExpiryDate: string | null; expired: boolean
  // This member PO's delivery address (parsed from the PDF, or typed at an earlier dispatch) — pre-fills
  // the dispatch screen's editable Ship To. null = the PO gave none; the dispatcher types it.
  deliveryAddress: string | null
}

// The PO's own lines for ONE member PO. Money and tax come from that member PO's raw parsed lines —
// what this customer agreed to pay — while product metadata (label, pack size) comes from the run's
// determined top-level lines, which is where the review step writes it.
export function orderedLinesForPo(draft: any, poNumber: string): Map<string, {
  qty: number; unitPrice: number | null; hsn: string | null; gstRate: number | null
  productLabel: string | null; packSizeGrams: number | null
}> {
  const determined = new Map<string, any>()
  for (const l of ((draft.get('lines') as any[]) ?? [])) {
    if (l?.clientSku) determined.set(String(l.clientSku), l)
  }
  const sp = ((draft.get('sourcePos') as any[]) ?? []).find(s => s.poNumber === poNumber)
  const raw = sp ? sp.lines : (draft.get('poNumber') === poNumber ? draft.get('lines') : [])

  const out = new Map<string, {
    qty: number; unitPrice: number | null; hsn: string | null; gstRate: number | null
    productLabel: string | null; packSizeGrams: number | null
  }>()
  for (const l of ((raw as any[]) ?? [])) {
    const sku = String(l?.clientSku ?? '')
    if (!sku) continue
    const d = determined.get(sku)
    const prev = out.get(sku)
    out.set(sku, {
      qty: (prev?.qty ?? 0) + (Number(l.qty) || 0),   // a SKU listed twice on one PO sums
      // ?? not ||: a genuine 0 price or 0% GST is a real value, not a missing one.
      unitPrice: prev?.unitPrice ?? l.unitPrice ?? null,
      hsn: prev?.hsn ?? l.hsn ?? d?.hsn ?? null,
      gstRate: prev?.gstRate ?? l.gstRate ?? d?.gstRate ?? null,
      productLabel: prev?.productLabel ?? d?.productLabel ?? l.description ?? null,
      packSizeGrams: prev?.packSizeGrams ?? d?.packSizeGrams ?? null,
    })
  }
  return out
}

// The guards, in one place so the dispatch page can grey the button out for the same reason the
// route would refuse. Returns the blocking code, or null when the dispatch is correctable.
// Each one answers "could anyone else already be holding a copy of these figures?".
export async function amendBlocker(orgId: string, challan: any): Promise<string | null> {
  // (1) A live dispatch. 'reconciled'/'discrepancy' only say the PO has a GRN, which reconciles against every dispatch
  // on it — even ones raised after that GRN — so whether a GRN covers THIS one is (2)'s question.
  if (!['dispatched', 'reconciled', 'discrepancy'].includes(challan.get('status'))) return 'amend_grn_received'
  const poNumbers = (challan.get('poNumbers') as string[]) ?? []
  if (poNumbers.length !== 1) return 'amend_not_single_po'
  const poNumber = poNumbers[0]
  const clientGstin = String(challan.get('clientGstin') ?? '')

  // (2) No GRN that could cover this dispatch: none attributed to it or citing its invoice, and none that reached us
  // after it shipped. A GRN that came in before it shipped receipted earlier dispatches only (Shobhit 2026-11-27:
  // MS001591, raised two days after the PO's one GRN, could not be corrected).
  const invoice = await Invoice.findOne({ orgId, challanId: challan._id }).select('invoiceNo').lean() as any
  if (!invoice) return 'amend_no_invoice'
  // A quantity-fit attribution of an older GRN to this later dispatch is a guess with nothing else to land on, not
  // a receipt of it, so only a match by invoice number or by hand counts.
  const grn = await GrnReceipt.findOne({ orgId, poNumber, clientGstin }).select('grns.uploadedAt grns.challanIds grns.matchedBy grns.parsedInvoiceNos').lean() as any
  const shippedAt = new Date(challan.get('dispatchedAt') ?? challan.get('createdAt')).getTime()
  const covers = (u: any) => new Date(u.uploadedAt).getTime() > shippedAt
    || (u.matchedBy !== 'qty_fit' && (u.challanIds ?? []).some((id: any) => String(id) === String(challan._id)))
    || (!!invoice.invoiceNo && (u.parsedInvoiceNos ?? []).includes(invoice.invoiceNo))
  if ((grn?.grns ?? []).some(covers)) return 'amend_grn_received'

  // (3) The receivable is untouched. A settled or cancelled entry means accounts have acted on this
  // invoice; re-running upsertReceivableForChallan would silently reopen it (it $sets status 'open').
  const ar = await AccountEntry.findOne({ orgId, 'source.kind': 'challan', 'source.id': challan._id }).select('status').lean() as any
  if (ar && ar.status !== 'open') return 'amend_ar_settled'

  // (4) It is the LAST dispatch on this PO. Correcting an earlier one would make every later
  // shipment's remaining-units arithmetic wrong at the time it was recorded.
  const newer = await Challan.exists({
    orgId, poNumbers: poNumber, _id: { $ne: challan._id },
    status: { $in: ['dispatched', 'reconciled', 'discrepancy'] },
    $or: [
      { dispatchedAt: { $gt: challan.get('dispatchedAt') ?? challan.get('createdAt') } },
      { dispatchedAt: null, createdAt: { $gt: challan.get('createdAt') } },
    ],
  })
  if (newer) return 'amend_not_latest'
  return null
}

// Newest dispatch on the PO, with its correctability already resolved.
async function lastDispatchFor(orgId: string, poNumber: string, clientGstin: string): Promise<LastDispatch | null> {
  const challan = await Challan.findOne({
    orgId, clientGstin, poNumbers: poNumber, status: { $in: ['dispatched', 'reconciled', 'discrepancy'] },
  }).sort({ dispatchedAt: -1, createdAt: -1 })
  if (!challan) return null
  const [invoice, blockedBy] = await Promise.all([
    Invoice.findOne({ orgId, challanId: challan._id }).select('invoiceNo notes shipTo').lean() as any,
    amendBlocker(orgId, challan),
  ])
  const lines = ((challan.get('lines') as any[]) ?? []).map(l => ({
    clientSku: String(l.clientSku), units: Number(l.dispatchedUnits) || 0, batchCode: l.batchCode ?? null,
  }))
  const at = challan.get('dispatchedAt') as Date | null
  return {
    challanId: String(challan._id), challanNo: challan.get('challanNo') ?? null,
    invoiceId: invoice ? String(invoice._id) : null, invoiceNo: challan.get('invoiceNo') ?? invoice?.invoiceNo ?? null,
    dispatchedAt: at ? new Date(at).toISOString() : null,
    units: lines.reduce((s, l) => s + l.units, 0),
    lines, blockedBy, notes: invoice?.notes ?? null, shipTo: invoice?.shipTo?.address ?? null,
  }
}

// Per SKU: units on GRN-receipted dispatches that those GRNs did not take in. Only uploads pinned to a
// challan (invoiceAttribution) count, against only the challans they are pinned to — an unattributed GRN
// frees nothing, and a dispatch with no GRN yet (in transit, or a late GRN) is not short. A re-ship goes
// out on a new challan no GRN covers, so it uses the headroom up and cannot free it twice; its own GRN
// coming in short frees only its own gap.
export async function grnShortBySku(orgId: string, poNumber: string, clientGstin: string): Promise<Map<string, number>> {
  const receipt = await GrnReceipt.findOne({ orgId, poNumber, clientGstin }).select('grns.challanIds grns.parsedLines').lean() as any
  const uploads = ((receipt?.grns as any[]) ?? []).filter(u => (u.challanIds ?? []).length)
  const out = new Map<string, number>()
  if (!uploads.length) return out
  const covered = new Set<string>(uploads.flatMap(u => (u.challanIds as any[]).map(String)))
  const net = new Map<string, number>()
  for (const l of await attributedDispatchLines(orgId, poNumber)) {
    if (covered.has(l.challanId)) net.set(l.clientSku, (net.get(l.clientSku) ?? 0) + l.dispatchedUnits)
  }
  for (const u of uploads) for (const l of (u.parsedLines as any[]) ?? []) {
    if (l?.clientSku) net.set(l.clientSku, (net.get(l.clientSku) ?? 0) - (Number(l.receivedQty) || 0))
  }
  for (const [sku, n] of net) if (n > 0) out.set(sku, n)
  return out
}

export async function getPoDispatchLines(orgId: string, poNumber: string, clientGstin: string): Promise<{ header: PoDispatchHeader; lines: PoDispatchLine[] }> {
  const draft = await draftForMemberPo(orgId, poNumber, clientGstin)
  if (!draft) throw new Error('po_not_found')
  const ordered = orderedLinesForPo(draft, poNumber)
  const [dispatched, receipt, lastDispatch, grnShort] = await Promise.all([
    dispatchedToPo(orgId, poNumber, clientGstin),
    // Already summed across every GRN on this PO and recomputed on each commit (services/grnReceipt),
    // so there is nothing to recalculate here.
    GrnReceipt.findOne({ orgId, poNumber, clientGstin }).select('reconciliation.lines').lean() as any,
    lastDispatchFor(orgId, poNumber, clientGstin),
    grnShortBySku(orgId, poNumber, clientGstin),
  ])
  const receivedBySku = new Map<string, number>()
  for (const l of ((receipt?.reconciliation?.lines as any[]) ?? [])) {
    if (!l?.clientSku) continue
    receivedBySku.set(l.clientSku, (receivedBySku.get(l.clientSku) ?? 0) + (Number(l.receivedUnits) || 0))
  }
  const anyGrn = ((receipt?.reconciliation?.lines as any[]) ?? []).length > 0

  const lines: PoDispatchLine[] = []
  for (const [sku, o] of ordered) {
    const dispatchedUnits = dispatched.get(sku) ?? 0
    const owed = Math.max(0, o.qty - dispatchedUnits)
    const grnShortUnits = grnShort.get(sku) ?? 0
    // Capped at the order: a re-ship replaces what didn't land, it never takes the PO past what was ordered.
    const remainingUnits = Math.max(0, Math.min(o.qty, o.qty - dispatchedUnits + grnShortUnits))
    lines.push({
      clientSku: sku, productLabel: skuName(o.productLabel, o.packSizeGrams) ?? sku,
      orderedUnits: o.qty, dispatchedUnits, remainingUnits,
      suggestedUnits: owed,
      receivedUnits: anyGrn ? (receivedBySku.get(sku) ?? 0) : null,
      grnShortUnits,
      unitSellPrice: o.unitPrice, hsn: o.hsn, gstRate: o.gstRate,
      packSizeGrams: o.packSizeGrams, coo: 'India',
    })
  }
  const expiry = draft.get('poExpiryDate') as Date | null | undefined
  return {
    header: {
      poNumber, clientGstin, clientName: (draft.get('clientName') as string) ?? null, draftId: String(draft._id),
      lastDispatch,
      poExpiryDate: expiry ? new Date(expiry).toISOString() : null,
      expired: !!expiry && new Date(expiry) < startOfTodayIST(),
      deliveryAddress: (((draft.get('sourcePos') as any[]) ?? []).find(s => s.poNumber === poNumber && s.clientGstin === clientGstin)?.deliveryAddress as string | undefined) || null,
    },
    lines,
  }
}
