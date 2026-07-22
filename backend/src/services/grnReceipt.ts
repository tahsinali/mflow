import Challan from '../models/Challan'
import GrnReceipt from '../models/GrnReceipt'
import {
  ChallanLineLite, GrnMatchBy, aggregateDispatched, aggregateReceived, grnMatchStrategy, reconcile,
} from './grnReconcile'
import { refreshCloseoutReconForPo } from './poCloseout'

const DISPATCHED_STATUSES = ['dispatched', 'reconciled', 'discrepancy'] as const

export interface GrnCommitEntry {
  uploadedBy: string; uploadedByName?: string | null; fileHash: string; fileUrl?: string | null
  parsedPoNumber?: string | null
  parsedLines: { clientSku: string; batchCode?: string | null; receivedQty: number; damagedQty?: number | null; rejectedQty?: number | null }[]
}

// Every dispatched line of ONE PO, unioned across its single-PO challans. Legacy multi-PO challans (Phase C
// debris) are skipped so they can't credit units to this PO. gstMode is the PO's (its challans share one).
export async function poDispatchedLines(
  orgId: string, poNumber: string, _clientGstin: string,
): Promise<{ lines: ChallanLineLite[]; gstMode: 'intra' | 'inter' }> {
  const challans = await Challan.find({ orgId, poNumbers: poNumber, status: { $in: DISPATCHED_STATUSES } }).lean()
  const lines: ChallanLineLite[] = []
  let gstMode: 'intra' | 'inter' = 'inter'
  for (const c of challans as any[]) {
    if ((c.poNumbers as string[] | undefined)?.length !== 1) continue
    gstMode = (c.gstMode as 'intra' | 'inter') ?? gstMode
    for (const l of (c.lines as any[]) ?? []) {
      lines.push({
        clientSku: l.clientSku, batchCode: l.batchCode ?? undefined,
        dispatchedUnits: Number(l.dispatchedUnits) || 0, unitSellPrice: Number(l.unitSellPrice) || 0,
        gstRate: Number(l.gstRate) || 0, po: poNumber,
      })
    }
  }
  return { lines, gstMode }
}

// Recompute this PO's reconciliation from all its GRN uploads + all its dispatched lines, save the receipt,
// flip the PO's challans to match, and refresh a closeout snapshot if the PO is already closed.
export async function recomputeAndSave(doc: any, orgId: string, poNumber: string, clientGstin: string): Promise<void> {
  const { lines, gstMode } = await poDispatchedLines(orgId, poNumber, clientGstin)
  const matchBy: GrnMatchBy = grnMatchStrategy(clientGstin)
  const dispatched = aggregateDispatched(lines, matchBy)
  const received = aggregateReceived(
    (doc.grns as any[]).flatMap(u => (u.parsedLines as any[]).map(p => ({
      clientSku: p.clientSku, batchCode: p.batchCode ?? undefined, receivedQty: p.receivedQty, po: poNumber,
    }))),
    matchBy,
  )
  const recon = reconcile(dispatched, received, gstMode, matchBy)
  const reconLines = recon.lines.map(l => ({
    clientSku: dispatched[(l as any).challanLineIndex]?.clientSku ?? '',
    dispatchedUnits: l.dispatchedUnits, receivedUnits: l.receivedUnits, qtyStatus: l.qtyStatus,
    invoicedValue: l.invoicedValue, receivedValue: l.receivedValue, valueVariance: l.valueVariance,
  }))
  doc.set({
    reconciliation: { ...recon, lines: reconLines },
    status: recon.hasDiscrepancy ? 'discrepancy' : 'reconciled',
  })
  doc.markModified('grns'); doc.markModified('reconciliation')
  await doc.save()
  await Challan.updateMany(
    { orgId, poNumbers: poNumber, status: { $in: DISPATCHED_STATUSES }, $expr: { $eq: [{ $size: '$poNumbers' }, 1] } },
    { $set: { status: recon.hasDiscrepancy ? 'discrepancy' : 'reconciled' } },
  )
  try { await refreshCloseoutReconForPo(orgId, poNumber, clientGstin) }
  catch (e) { console.error('[grn closeout refresh]', e) }
}

// Append one GRN to a PO's receipt (creating it, inheriting isTest from the PO's challans) and recompute.
export async function commitGrn(
  orgId: string, poNumber: string, clientGstin: string, entry: GrnCommitEntry,
): Promise<{ ok: boolean; error?: string }> {
  let doc = await GrnReceipt.findOne({ orgId, poNumber, clientGstin })
  if (doc && (doc.get('grns') as any[]).some(g => g.fileHash === entry.fileHash)) {
    return { ok: false, error: 'duplicate_grn' }
  }
  if (!doc) {
    const anyCh = await Challan.findOne({ orgId, poNumbers: poNumber, $expr: { $eq: [{ $size: '$poNumbers' }, 1] } }).select('isTest clientName').lean() as any
    doc = new GrnReceipt({
      orgId, poNumber, clientGstin,
      clientName: anyCh?.clientName ?? null, isTest: !!anyCh?.isTest, grns: [],
    })
  }
  ;(doc.get('grns') as any[]).push({
    uploadedAt: new Date(), uploadedBy: entry.uploadedBy, uploadedByName: entry.uploadedByName ?? null,
    fileHash: entry.fileHash, fileUrl: entry.fileUrl ?? null,
    parsedPoNumber: entry.parsedPoNumber ?? null, parsedLines: entry.parsedLines,
  })
  await recomputeAndSave(doc, orgId, poNumber, clientGstin)
  return { ok: true }
}
