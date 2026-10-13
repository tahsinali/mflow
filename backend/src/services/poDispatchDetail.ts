import GrnReceipt from '../models/GrnReceipt'
import { draftForMemberPo, dispatchedToPo } from './dispatchOps'
import { startOfTodayIST } from './poExpiry'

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
  orderedUnits: number; dispatchedUnits: number; remainingUnits: number
  // What to pre-fill: the whole outstanding balance. The operator edits it down for a part shipment.
  suggestedUnits: number
  // What the client's GRNs say they actually took in, summed across every GRN on this PO. Shown so the
  // person dispatching can see whether what went out was acknowledged — NOT a driver of what to send:
  // a GRN that is merely late would otherwise read as goods to re-ship. null = no GRN yet, which is
  // different from a GRN that reported zero.
  receivedUnits: number | null
  unitSellPrice: number | null; hsn: string | null; gstRate: number | null
  packSizeGrams: number | null; coo: string
}

export interface PoDispatchHeader {
  poNumber: string; clientGstin: string; clientName: string | null; draftId: string
  // The order's own expiry date, and whether it has gone by. Surfaced here so the dispatcher can see
  // (and a manager can extend) it without leaving the screen they are shipping from — an expired PO is
  // still fully workable, the date just needs moving or the order closing by hand.
  poExpiryDate: string | null; expired: boolean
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

export async function getPoDispatchLines(orgId: string, poNumber: string, clientGstin: string): Promise<{ header: PoDispatchHeader; lines: PoDispatchLine[] }> {
  const draft = await draftForMemberPo(orgId, poNumber, clientGstin)
  if (!draft) throw new Error('po_not_found')
  const ordered = orderedLinesForPo(draft, poNumber)
  const [dispatched, receipt] = await Promise.all([
    dispatchedToPo(orgId, poNumber, clientGstin),
    // Already summed across every GRN on this PO and recomputed on each commit (services/grnReceipt),
    // so there is nothing to recalculate here.
    GrnReceipt.findOne({ orgId, poNumber, clientGstin }).select('reconciliation.lines').lean() as any,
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
    const remainingUnits = Math.max(0, o.qty - dispatchedUnits)
    lines.push({
      clientSku: sku, productLabel: o.productLabel ?? sku,
      orderedUnits: o.qty, dispatchedUnits, remainingUnits,
      suggestedUnits: remainingUnits,
      receivedUnits: anyGrn ? (receivedBySku.get(sku) ?? 0) : null,
      unitSellPrice: o.unitPrice, hsn: o.hsn, gstRate: o.gstRate,
      packSizeGrams: o.packSizeGrams, coo: 'India',
    })
  }
  const expiry = draft.get('poExpiryDate') as Date | null | undefined
  return {
    header: {
      poNumber, clientGstin, clientName: (draft.get('clientName') as string) ?? null, draftId: String(draft._id),
      poExpiryDate: expiry ? new Date(expiry).toISOString() : null,
      expired: !!expiry && new Date(expiry) < startOfTodayIST(),
    },
    lines,
  }
}
