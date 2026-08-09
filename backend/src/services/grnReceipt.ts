import Challan from '../models/Challan'
import GrnReceipt from '../models/GrnReceipt'
import {
  ChallanLineLite, GrnMatchBy, aggregateDispatched, aggregateReceived, grnMatchStrategy, reconcile,
} from './grnReconcile'
import { refreshCloseoutReconForPo } from './poCloseout'
import { reconcileReceivableCreditForPo } from './accountEntries'

const DISPATCHED_STATUSES = ['dispatched', 'reconciled', 'discrepancy'] as const

export interface GrnCommitEntry {
  uploadedBy: string; uploadedByName?: string | null; fileHash: string; fileUrl?: string | null
  parsedPoNumber?: string | null
  parsedLines: { clientSku: string; batchCode?: string | null; receivedQty: number; damagedQty?: number | null; rejectedQty?: number | null }[]
  // Provenance — defaults to a human upload; the inbound-email pipeline sets 'inbound_email' + the trail.
  source?: 'upload' | 'inbound_email'
  sourceEmailFrom?: string | null
  sourceEmailId?: string | null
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
  // AR: net the receivable down to the GRN-acknowledged value (books/updates the PO's credit note if
  // it's closed; no-op while still open). Non-fatal — a failure here must not block the GRN save.
  try { await reconcileReceivableCreditForPo(orgId, poNumber, clientGstin) }
  catch (e) { console.error('[grn ar credit]', e) }
}

// Re-run a PO's GRN reconciliation IF a GRN already exists for it — a no-op otherwise. Call this after a
// dispatch is recorded for the PO: a GRN can be auto-filed from the client's email HOURS before our team
// keys in the matching dispatch, and reconcile() at commit time then had nothing to compare against (it
// tied 0-against-0 and froze as "reconciled"). recomputeAndSave rebuilds the reconciliation from the now
// present dispatched lines, flips the PO's challans, refreshes any closeout snapshot, and re-nets the AR
// credit — so the late dispatch retroactively corrects the early GRN.
export async function reReconcilePoGrn(orgId: string, poNumber: string, clientGstin: string): Promise<void> {
  const doc = await GrnReceipt.findOne({ orgId, poNumber, clientGstin })
  if (!doc) return
  await recomputeAndSave(doc, orgId, poNumber, clientGstin)
}

// Append one GRN to a PO's receipt (creating it, inheriting isTest from the PO's challans) and recompute.
export async function commitGrn(
  orgId: string, poNumber: string, clientGstin: string, entry: GrnCommitEntry,
): Promise<{ ok: boolean; error?: string }> {
  // Org-wide dedup: reject if this exact file was already committed to ANY PO, not just this one — the
  // resolve preview flags it too, this is the authoritative server-side guard (also covers a mis-picked PO).
  const priorHash = await GrnReceipt.findOne({ orgId, 'grns.fileHash': entry.fileHash }).select('_id').lean()
  if (priorHash) return { ok: false, error: 'duplicate_grn' }
  let doc = await GrnReceipt.findOne({ orgId, poNumber, clientGstin })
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
    source: entry.source ?? 'upload',
    sourceEmailFrom: entry.sourceEmailFrom ?? null, sourceEmailId: entry.sourceEmailId ?? null,
  })
  await recomputeAndSave(doc, orgId, poNumber, clientGstin)
  return { ok: true }
}
