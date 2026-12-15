import Challan from '../models/Challan'
import GrnReceipt from '../models/GrnReceipt'
import GrnDocument from '../models/GrnDocument'
import {
  ChallanLineLite, GrnMatchBy, aggregateDispatched, aggregateReceived, grnMatchStrategy, reconcile,
} from './grnReconcile'
import { refreshCloseoutReconForPo } from './poCloseout'
import { reconcileReceivableCreditForPo } from './accountEntries'
import type { AutoDispatch } from './grnDispatchRecognition'
import { attributedDispatchLines } from './dispatchAttribution'
import { attributeReceiptUploads, resolveMismatchFlags } from './invoiceAttribution'
import { aliasGrnSku, loadSkuAliasIndex } from './skuAliases'

const DISPATCHED_STATUSES = ['dispatched', 'reconciled', 'discrepancy'] as const

export interface GrnCommitEntry {
  uploadedBy: string; uploadedByName?: string | null; fileHash: string; fileUrl?: string | null
  parsedPoNumber?: string | null
  grnNumber?: string | null   // the client's own GRN number, as printed — what tells two same-quantity GRNs apart
  parsedInvoiceNos?: string[]
  parsedLines: { clientSku: string; batchCode?: string | null; receivedQty: number; damagedQty?: number | null; rejectedQty?: number | null }[]
  // Provenance — defaults to a human upload; the inbound-email pipeline sets 'inbound_email' + the trail.
  source?: 'upload' | 'inbound_email'
  sourceEmailFrom?: string | null
  sourceEmailId?: string | null
}

// Every dispatched line attributed to ONE PO — via `attributedDispatchLines`, so it now also recovers
// legacy multi-PO / untagged challans by the per-line jobId → job.poNumber link (a merged-job line on a
// multi-PO challan is still excluded, as it can't be split without double-counting). gstMode is the PO's
// (its challans share one).
export async function poDispatchedLines(
  orgId: string, poNumber: string, _clientGstin: string,
): Promise<{ lines: ChallanLineLite[]; gstMode: 'intra' | 'inter' }> {
  const attributed = await attributedDispatchLines(orgId, poNumber)
  let gstMode: 'intra' | 'inter' = 'inter'
  const lines: ChallanLineLite[] = attributed.map((l) => {
    gstMode = l.gstMode ?? gstMode
    return {
      clientSku: l.clientSku, batchCode: l.batchCode ?? undefined,
      dispatchedUnits: l.dispatchedUnits, unitSellPrice: l.unitSellPrice,
      gstRate: l.gstRate, po: poNumber,
    }
  })
  return { lines, gstMode }
}

// Recompute this PO's reconciliation from all its GRN uploads + all its dispatched lines, save the receipt,
// flip the PO's challans to match, and refresh a closeout snapshot if the PO is already closed.
export async function recomputeAndSave(doc: any, orgId: string, poNumber: string, clientGstin: string): Promise<void> {
  const { lines, gstMode } = await poDispatchedLines(orgId, poNumber, clientGstin)
  const matchBy: GrnMatchBy = grnMatchStrategy(clientGstin)
  const dispatched = aggregateDispatched(lines, matchBy)
  // A GRN code that's another of the client's codes for a dispatched product counts as that product (skuAliases).
  const dispatchedSkus = new Set(lines.map(l => l.clientSku))
  const aliases = await loadSkuAliasIndex(orgId, [clientGstin])
  const received = aggregateReceived(
    (doc.grns as any[]).flatMap(u => (u.parsedLines as any[]).map(p => ({
      clientSku: aliasGrnSku(aliases, clientGstin, p.clientSku, dispatchedSkus),
      batchCode: p.batchCode ?? undefined, receivedQty: p.receivedQty, po: poNumber,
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
  // Pin each upload to the challan(s) it receipts (B2B Billing). Non-fatal: attribution is reporting, and a
  // failure must never block the GRN save — the next recompute (or the backfill) retries it.
  try { await attributeReceiptUploads(doc, orgId, poNumber, clientGstin) }
  catch (e) { console.error('[grn invoice attribution]', e) }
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
  // No GRN yet: still bring a closed PO's close record up to date with the dispatch that just landed.
  if (!doc) { try { await refreshCloseoutReconForPo(orgId, poNumber, clientGstin) } catch (e) { console.error('[closeout refresh]', e) } return }
  await recomputeAndSave(doc, orgId, poNumber, clientGstin)
}

// Order-independent fingerprint of a GRN's parsed lines (SKU + received/damaged/rejected qty). Two GRNs
// with the same fingerprint carry identical numbers — the hallmark of the same document re-forwarded (each
// forward re-encodes the PDF, so the byte-level fileHash differs and would otherwise slip past dedup).
export function grnContentSig(lines: { clientSku: string; receivedQty: number; damagedQty?: number | null; rejectedQty?: number | null }[]): string {
  return (lines ?? [])
    .map(l => `${l.clientSku}:${Number(l.receivedQty) || 0}:${Number(l.damagedQty) || 0}:${Number(l.rejectedQty) || 0}`)
    .sort().join('|')
}

const normGrnNo = (n: unknown): string | null => {
  const t = typeof n === 'string' ? n.trim().toUpperCase() : n == null ? '' : String(n).trim().toUpperCase()
  return t || null
}

// Is `incoming` a re-forward of a GRN already on this receipt? Same numbers alone are NOT enough: a client
// that ships the same quantity against one long-running PO day after day (FirstClub: 149-150 units of one
// SKU, each delivery its own GRN) produces GRNs with identical lines but different GRN numbers. Dropping
// those as "duplicates" silently under-counted receipts (21 FirstClub GRNs Oct-Dec 2026). So: identical
// lines AND the same GRN number (or a number unknown on either side, where we can't tell) = duplicate.
// The number comes from the entry itself, else from B2B Billing's copy of the same file (GrnDocument,
// which keys on GRN number and predates this field on receipt entries).
export async function isDuplicateGrnContent(
  orgId: string, existing: any[], incoming: { fileHash: string; grnNumber?: string | null; parsedLines: GrnCommitEntry['parsedLines'] },
): Promise<boolean> {
  const sig = grnContentSig(incoming.parsedLines)
  const same = existing.filter(g => grnContentSig(g.parsedLines) === sig)
  if (!same.length) return false
  const hashesToLookUp = [
    ...(normGrnNo(incoming.grnNumber) ? [] : [incoming.fileHash]),
    ...same.filter(g => !normGrnNo(g.grnNumber)).map(g => g.fileHash),
  ].filter(Boolean)
  const numByHash = new Map<string, string | null>()
  if (hashesToLookUp.length) {
    const docs = await GrnDocument.find({ orgId, fileHash: { $in: hashesToLookUp } }).select('fileHash grnNumber').lean() as any[]
    for (const d of docs) if (normGrnNo(d.grnNumber)) numByHash.set(d.fileHash, normGrnNo(d.grnNumber))
  }
  const incomingNo = normGrnNo(incoming.grnNumber) ?? numByHash.get(incoming.fileHash) ?? null
  if (!incomingNo) return true
  return same.some(g => {
    const n = normGrnNo(g.grnNumber) ?? numByHash.get(g.fileHash) ?? null
    return !n || n === incomingNo
  })
}

// Append one GRN to a PO's receipt (creating it, inheriting isTest from the PO's challans) and recompute.
// allowDuplicateContent overrides the content-dedup guard (a human confirming a genuine identical reship).
export async function commitGrn(
  orgId: string, poNumber: string, clientGstin: string, entry: GrnCommitEntry, allowDuplicateContent = false,
  opts: { autoDispatch?: boolean } = {},
): Promise<{ ok: boolean; error?: string; receiptId?: string; autoDispatch?: AutoDispatch }> {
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
  // Content-dedup: a re-forward of an already-filed GRN has different bytes (new fileHash) but the SAME
  // parsed numbers. Catch that so re-forwards don't double-count damaged/rejected — unless explicitly
  // confirmed (a real second shipment that happens to match line-for-line).
  if (!allowDuplicateContent && await isDuplicateGrnContent(orgId, doc.get('grns') as any[], entry)) {
    return { ok: false, error: 'duplicate_content' }
  }
  ;(doc.get('grns') as any[]).push({
    uploadedAt: new Date(), uploadedBy: entry.uploadedBy, uploadedByName: entry.uploadedByName ?? null,
    fileHash: entry.fileHash, fileUrl: entry.fileUrl ?? null,
    parsedPoNumber: entry.parsedPoNumber ?? null, grnNumber: entry.grnNumber?.trim() || null, parsedInvoiceNos: entry.parsedInvoiceNos ?? [],
    parsedLines: entry.parsedLines,
    source: entry.source ?? 'upload',
    sourceEmailFrom: entry.sourceEmailFrom ?? null, sourceEmailId: entry.sourceEmailId ?? null,
  })
  await recomputeAndSave(doc, orgId, poNumber, clientGstin)
  // No dispatch on record for this PO → record it from the PO's order lines (see autoRecordDispatchFromGrn).
  // Loaded lazily: grnDispatchRecognition imports this module.
  // Opt-in: only a GRN actually arriving (email or the GRN upload page) does this — never a migration or backfill
  // re-filing old GRNs.
  if (!opts.autoDispatch) return { ok: true, receiptId: String(doc._id) }
  const { autoRecordDispatchFromGrn } = await import('./grnDispatchRecognition')
  const autoDispatch = await autoRecordDispatchFromGrn(orgId, poNumber, clientGstin)
  return { ok: true, receiptId: String(doc._id), autoDispatch }
}

// Remove ONE ingested GRN document (by its fileHash) from a receipt — undo an accidental/duplicate commit.
// Re-reconciles the PO afterwards; if it was the last GRN, the receipt is deleted and the PO reverts to
// plain 'dispatched' (its challans + closeout + AR credit are reset to the no-GRN state).
export async function removeGrnDoc(
  orgId: string, receiptId: string, fileHash: string,
): Promise<{ ok: boolean; error?: string; deletedReceipt?: boolean }> {
  const doc = await GrnReceipt.findOne({ _id: receiptId, orgId })
  if (!doc) return { ok: false, error: 'not_found' }
  const grns = doc.get('grns') as any[]
  const idx = grns.findIndex(g => g.fileHash === fileHash)
  if (idx < 0) return { ok: false, error: 'grn_not_found' }
  const po = doc.get('poNumber') as string, gstin = doc.get('clientGstin') as string
  grns.splice(idx, 1)
  // A removed document can't still be mis-citing an invoice.
  try { await resolveMismatchFlags(orgId, fileHash, 'system') } catch (e) { console.error('[grn remove flags]', e) }
  if (grns.length === 0) {
    await doc.deleteOne()
    await Challan.updateMany(
      { orgId, poNumbers: po, status: { $in: ['reconciled', 'discrepancy'] }, $expr: { $eq: [{ $size: '$poNumbers' }, 1] } },
      { $set: { status: 'dispatched' } },
    )
    try { await refreshCloseoutReconForPo(orgId, po, gstin) } catch (e) { console.error('[grn remove closeout]', e) }
    try { await reconcileReceivableCreditForPo(orgId, po, gstin) } catch (e) { console.error('[grn remove ar]', e) }
    return { ok: true, deletedReceipt: true }
  }
  doc.markModified('grns')
  await recomputeAndSave(doc, orgId, po, gstin)
  return { ok: true, deletedReceipt: false }
}

// Re-point ONE already-filed GRN document (by its fileHash) from its current PO to a different one —
// undoes a wrong-PO auto-file or a fat-fingered manual commit without losing the parsed document. Pulls
// the entry out of the source receipt (deleting it if that was the last GRN, same as removeGrnDoc) and
// appends it to the destination receipt (creating it if needed), re-reconciling both sides.
export async function moveGrnDoc(
  orgId: string, receiptId: string, fileHash: string, poNumber: string, clientGstin: string,
): Promise<{ ok: boolean; error?: string }> {
  poNumber = poNumber.trim(); clientGstin = clientGstin.trim()
  if (!poNumber || !clientGstin) return { ok: false, error: 'bad_request' }
  const doc = await GrnReceipt.findOne({ _id: receiptId, orgId })
  if (!doc) return { ok: false, error: 'not_found' }
  const srcPo = doc.get('poNumber') as string, srcGstin = doc.get('clientGstin') as string
  if (srcPo === poNumber && srcGstin === clientGstin) return { ok: false, error: 'same_po' }
  const grns = doc.get('grns') as any[]
  const idx = grns.findIndex(g => g.fileHash === fileHash)
  if (idx < 0) return { ok: false, error: 'grn_not_found' }
  const entry = (grns[idx] as any).toObject ? (grns[idx] as any).toObject() : { ...grns[idx] }
  // Its challan pin belonged to the old PO — re-attribute against the destination's dispatches.
  entry.challanIds = []; entry.matchedBy = null; entry.attributionNote = null

  // Content-dedup on the destination — it may already carry a re-forward of this same document.
  let dest = await GrnReceipt.findOne({ orgId, poNumber, clientGstin })
  if (dest) {
    if (await isDuplicateGrnContent(orgId, dest.get('grns') as any[], entry)) return { ok: false, error: 'duplicate_content' }
  } else {
    const anyCh = await Challan.findOne({ orgId, poNumbers: poNumber, $expr: { $eq: [{ $size: '$poNumbers' }, 1] } }).select('isTest clientName').lean() as any
    dest = new GrnReceipt({ orgId, poNumber, clientGstin, clientName: anyCh?.clientName ?? null, isTest: !!anyCh?.isTest, grns: [] })
  }

  grns.splice(idx, 1)
  if (grns.length === 0) {
    await doc.deleteOne()
    await Challan.updateMany(
      { orgId, poNumbers: srcPo, status: { $in: ['reconciled', 'discrepancy'] }, $expr: { $eq: [{ $size: '$poNumbers' }, 1] } },
      { $set: { status: 'dispatched' } },
    )
    try { await refreshCloseoutReconForPo(orgId, srcPo, srcGstin) } catch (e) { console.error('[grn move src closeout]', e) }
    try { await reconcileReceivableCreditForPo(orgId, srcPo, srcGstin) } catch (e) { console.error('[grn move src ar]', e) }
  } else {
    doc.markModified('grns')
    await recomputeAndSave(doc, orgId, srcPo, srcGstin)
  }

  ;(dest.get('grns') as any[]).push(entry)
  await recomputeAndSave(dest, orgId, poNumber, clientGstin)
  return { ok: true }
}
