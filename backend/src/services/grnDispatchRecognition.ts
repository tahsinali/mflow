import Challan from '../models/Challan'
import ProductionJob from '../models/ProductionJob'
import GrnReceipt from '../models/GrnReceipt'
import ClientSkuMapping from '../models/ClientSkuMapping'
import Organization from '../models/Organization'
import { gstMode } from './gst'
import { upsertReceivableForChallan } from './accountEntries'
import { reReconcilePoGrn } from './grnReceipt'
import { attributedDispatchLines } from './dispatchAttribution'
import { draftForMemberPo, isPoClosed } from './dispatchOps'
import { maybeCompletePoByNumber } from './poExpiry'

// "Recognise a forgotten dispatch from its GRN." When a client's GRN comes back but our team never keyed
// in the matching dispatch, the PO's reconciliation shows received ₹0 (reconcile() has no dispatched line
// to credit against). A GRN back is PROOF the goods shipped — so this records the missing dispatch from
// the PO's OWN order lines, books the receivable, re-reconciles the (already-filed) GRN, and closes the PO.
//
// It does NOT close the PO. One PO is commonly delivered over several GRNs, so a GRN coming back says
// a delivery happened, not that the order is finished. Closure is the fulfilment rule's job
// (maybeCompletePoByNumber): every item delivered, or a manager closing it by hand.
//
// Dispatched qty = the PO's ORDERED qty (our best record of what shipped); reconcile then still surfaces a
// genuine short/over delivery against the GRN as a discrepancy rather than silently forcing a match.
// CAVEAT for multi-GRN: booking the full ordered qty off the FIRST GRN overstates what has shipped and
// leaves nothing for the later ones to add. See the note on the `already_dispatched` guard below.
export type RecognizeError = 'no_grn' | 'already_dispatched' | 'po_closed' | 'no_order' | 'already_recognised' | 'has_production_job'
export interface RecognizeResult {
  ok: boolean
  error?: RecognizeError
  challanId?: string
  dispatchedUnits?: number
  dispatchedValue?: number
  receivedValue?: number | null
  grnStatus?: string
}

const REF = (po: string) => `GRNDISP-${po}`   // marks a dispatch recognised from a GRN (vs a keyed invoice)

export async function recognizeDispatchFromGrn(
  orgId: string, poNumber: string, clientGstin: string, uid: string,
  opts: { externalInvoiceNo?: string | null; dispatchedAt?: Date } = {},
): Promise<RecognizeResult> {
  // 1. A GRN with received units MUST exist — that's the proof the goods shipped. No GRN ⇒ nothing to
  //    recognise (never fabricate a dispatch for a PO that hasn't been received).
  const gr = await GrnReceipt.findOne({ orgId, poNumber, clientGstin }).select('grns isTest').lean() as any
  const recv = gr ? ((gr.grns as any[]) ?? []).flatMap(g => (g.parsedLines as any[]) ?? []).reduce((s, l) => s + (Number(l.receivedQty) || 0), 0) : 0
  if (!gr || recv <= 0) return { ok: false, error: 'no_grn' }

  // 2. A dispatch must NOT already be recorded (idempotency + never double-dispatch).
  const attributed = await attributedDispatchLines(orgId, poNumber)
  if (attributed.reduce((s, l) => s + l.dispatchedUnits, 0) > 0) return { ok: false, error: 'already_dispatched' }
  // challanNo too: the GRN-attribution write-back can replace the GRNDISP-* externalInvoiceNo with the real
  // invoice number, but challanNo keeps the REF — so the recognised challan is still found.
  if (await Challan.exists({ orgId, $or: [{ externalInvoiceNo: REF(poNumber) }, { challanNo: REF(poNumber) }] })) return { ok: false, error: 'already_recognised' }
  if (await isPoClosed(orgId, poNumber, clientGstin)) return { ok: false, error: 'po_closed' }

  // 2b. A GRN-recognised dispatch is JOB-LESS by design — correct ONLY when no production job stands behind
  //     the shipment. If a real job for this PO was actually packed but just never dispatched, a job-less
  //     line would orphan it at "packed" AND leave its finished-goods lot un-deducted (phantom FG). Refuse
  //     and route the manager to normal dispatch (/dispatch/new), which dispatches that job and deducts FG.
  const packedJob = await ProductionJob.exists({
    orgId, status: 'completed', packedUnits: { $gt: 0 }, dispatchState: { $ne: 'dispatched' },
    $or: [{ poNumber }, { 'sourceAllocations.poNumber': poNumber }],
  })
  if (packedJob) return { ok: false, error: 'has_production_job' }

  // 3. The PO's own order lines say what to dispatch (qty + ex-GST price + HSN).
  const draft = await draftForMemberPo(orgId, poNumber, clientGstin)
  if (!draft) return { ok: false, error: 'no_order' }
  const sp = ((draft.get('sourcePos') as any[]) ?? []).find(s => s.poNumber === poNumber)
  const orderLines = (sp ? sp.lines : (draft.get('poNumber') === poNumber ? draft.get('lines') : [])) as any[]
  if (!orderLines?.length) return { ok: false, error: 'no_order' }

  // Net pack weight per SKU (order lines rarely carry it) → dispatchedWeightKg, so MIS can cost the lines.
  const skus = orderLines.map(l => l.clientSku)
  const masters = await ClientSkuMapping.find({ orgId, clientGstin, clientSku: { $in: skus } }).select('clientSku packSizeGrams').lean()
  const grams = new Map((masters as any[]).map(m => [m.clientSku, Number(m.packSizeGrams) || 0]))

  const lines = orderLines.map(l => {
    const units = Number(l.qty) || 0
    const g = grams.get(l.clientSku) || 0
    return {
      jobId: null,                                   // no production job behind a late-recorded shipment
      clientSku: l.clientSku,
      dispatchedUnits: units,
      dispatchedWeightKg: g ? (units * g) / 1000 : undefined,
      unitSellPrice: Number(l.unitPrice) || 0,
      gstRate: Number(l.gstRate) || 0,
      hsn: l.hsn,
      packSizeGrams: g || undefined,
    }
  })

  const org = await Organization.findOne({ slug: orgId }).select('company.gstin').lean() as any
  const mode = gstMode(clientGstin, org?.company?.gstin)
  const dispatchedAt = opts.dispatchedAt ?? (draft.get('dispatchTargetDate') as Date) ?? (draft.get('createdAt') as Date) ?? new Date()
  const externalInvoiceNo = (typeof opts.externalInvoiceNo === 'string' && opts.externalInvoiceNo.trim()) ? opts.externalInvoiceNo.trim() : REF(poNumber)

  // Job-less challan: ChallanLine.jobId is `required` on the Mongoose schema (a real invariant for the
  // normal job-driven flow), so this deliberate exception is written through the raw collection. Every
  // downstream reader is job-less-safe: attribution keys off the single-PO tag, AR/MIS off the line
  // pricing, and dispatchedForPo off the tag — the same path the manual backfill proved out.
  const doc = {
    orgId, clientGstin, clientName: (draft.get('clientName') as string) ?? null,
    poNumbers: [poNumber], challanNo: externalInvoiceNo, externalInvoiceNo, grnDispatchRef: REF(poNumber),
    gstMode: mode, status: 'dispatched', lines,
    dispatchedBy: uid, dispatchedAt, createdBy: uid, isTest: !!gr.isTest,
    createdAt: dispatchedAt, updatedAt: new Date(),
  }
  // The unique {orgId, grnDispatchRef} index makes this the race-proof guard: a concurrent second recognition for
  // the same PO fails here, before any receivable is booked.
  await Challan.createIndexes()
  let ins
  try { ins = await Challan.collection.insertOne(doc as any) }
  catch (e: any) { if (e?.code === 11000) return { ok: false, error: 'already_recognised' }; throw e }
  const challanId = ins.insertedId

  try { await upsertReceivableForChallan(orgId, { ...doc, _id: challanId }) } catch (e) { console.error('[grn-dispatch ar]', e) }
  await reReconcilePoGrn(orgId, poNumber, clientGstin)              // flips the filed GRN from ₹0 to real received value
  // Deliberately does NOT close the PO. A GRN coming back is not evidence the order is finished — we
  // ship against one PO over several deliveries and 23 of our POs are receipted by more than one GRN
  // (one by six). Closing here sealed the PO on the FIRST of them, cancelling its remaining open jobs.
  // Closure belongs to the fulfilment rule (maybeCompletePoByNumber): every item delivered, or a manager
  // closing it by hand.
  //
  // The close was also doing duty as a double-dispatch seal, because a job-less line used to be
  // invisible to the dispatch caps. It no longer is — dispatchedToPo attributes a job-less line by the
  // challan's own PO tag — so the ordinary remaining-units cap already prevents double-counting.

  const after = await GrnReceipt.findOne({ orgId, poNumber, clientGstin }).select('status reconciliation.totalReceivedValue').lean() as any
  return {
    ok: true,
    challanId: String(challanId),
    dispatchedUnits: lines.reduce((s, l) => s + l.dispatchedUnits, 0),
    dispatchedValue: Number(after?.reconciliation?.totalReceivedValue) || 0,
    receivedValue: after?.reconciliation?.totalReceivedValue ?? null,
    grnStatus: after?.status,
  }
}

// The same, unasked, every time a GRN is filed (commitGrn): a GRN back for a PO with NO dispatch on record means
// the dispatch was never keyed in (Tahsin 2026-10-18: "save me from repetitive action" — he was clicking
// "record dispatch from GRN" PO by PO). Every guard above still applies — a PO that already has any dispatch,
// is closed, or has a packed-but-undispatched production job is left alone. If the recorded dispatch ships the
// whole order, the PO then closes by the ordinary fully-shipped rule. Never throws: filing the GRN must not fail
// because of this.
export interface AutoDispatch { recorded: boolean; reason?: RecognizeError; units?: number; closed?: boolean }
export async function autoRecordDispatchFromGrn(orgId: string, poNumber: string, clientGstin: string): Promise<AutoDispatch> {
  try {
    const r = await recognizeDispatchFromGrn(orgId, poNumber, clientGstin, 'system')
    if (!r.ok) return { recorded: false, reason: r.error }
    let closed = false
    try { closed = await maybeCompletePoByNumber(orgId, poNumber, clientGstin) } catch (e) { console.error('[grn auto-dispatch close]', e) }
    return { recorded: true, units: r.dispatchedUnits, closed }
  } catch (e) {
    console.error('[grn auto-dispatch]', poNumber, e)
    return { recorded: false }
  }
}
