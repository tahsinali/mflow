import crypto from 'crypto'
import Challan from '../models/Challan'
import GrnReceipt from '../models/GrnReceipt'
import ClientSkuMapping from '../models/ClientSkuMapping'
import Organization from '../models/Organization'
import { gstMode } from './gst'
import { upsertReceivableForChallan } from './accountEntries'
import { reReconcilePoGrn } from './grnReceipt'
import { draftForMemberPo, dispatchedToPo, isPoClosed } from './dispatchOps'
import { maybeCompletePoByNumber } from './poExpiry'
import { redateGrnDispatch } from './grnDispatchDate'
import { syncChallanStock } from './dispatchBackflush'

// "Record the dispatch from the GRN." A client's GRN says which items arrived and how many. When MFlow's dispatches
// for the PO don't cover that — the dispatch was never keyed in, or only part of it was — this records the
// difference: per SKU, (GRN received, across all its GRNs) − (already dispatched), and only where that is positive.
// Exactly the items and quantities in the GRN, never the order's full quantity (Tahsin 2026-10-18). So:
//   • nothing keyed in, one GRN       → the GRN's lines are dispatched;
//   • a second GRN for a later delivery → only its new quantities are added;
//   • the dispatch WAS keyed in        → nothing to record.
// Prices, GST and HSN come from the PO's order lines; a GRN item that isn't on the PO can't be priced, so it is
// left out and reported. Closed POs are handled the same as open ones — a PO closed before its GRN arrived still
// gets its dispatch, and its close record's figures follow (refreshCloseoutReconForPo). Production jobs are not
// consulted (they are being deprecated).
export type RecognizeError = 'no_grn' | 'no_order' | 'nothing_to_record' | 'busy'
export interface RecognizeResult {
  ok: boolean
  error?: RecognizeError
  challanId?: string
  lines?: { clientSku: string; units: number }[]
  dispatchedUnits?: number
  notOnPo?: string[]           // GRN items with no order line to price them from — not dispatched
  overOrder?: string[]         // GRN items received beyond what the PO ordered — dispatched only up to the order
  receivedValue?: number | null
  grnStatus?: string
}

const REF = (po: string, n: number) => `GRNDISP-${po}${n > 1 ? `-${n}` : ''}`   // marks a dispatch recorded from a GRN
const LOCK_MS = 60_000

export async function recognizeDispatchFromGrn(
  orgId: string, poNumber: string, clientGstin: string, uid: string,
  opts: { externalInvoiceNo?: string | null; dispatchedAt?: Date } = {},
): Promise<RecognizeResult> {
  // One recognition per PO at a time. Two GRNs for the same PO filed together would otherwise each read
  // "dispatched" before the other's write and both book the same units. A waiter retries rather than giving up,
  // because its GRN may hold quantities the holder didn't see.
  const token = crypto.randomUUID()
  let gr: any = null
  for (let i = 0; i < 20 && !gr; i++) {
    gr = await GrnReceipt.findOneAndUpdate(
      { orgId, poNumber, clientGstin, $or: [{ dispatchLockAt: null }, { dispatchLockAt: { $lt: new Date(Date.now() - LOCK_MS) } }] },
      { $set: { dispatchLockAt: new Date(), dispatchLockBy: token } }, { returnDocument: 'after' },
    ).lean()
    if (!gr) {
      if (!(await GrnReceipt.exists({ orgId, poNumber, clientGstin }))) return { ok: false, error: 'no_grn' }
      await new Promise(r => setTimeout(r, 250))
    }
  }
  if (!gr) return { ok: false, error: 'busy' }
  try {
    return await recordShortfall(orgId, poNumber, clientGstin, uid, gr, opts)
  } finally {
    // Only if still ours: a run that outlived LOCK_MS may have been taken over, and must not free the new holder.
    await GrnReceipt.updateOne({ _id: gr._id, dispatchLockBy: token }, { $set: { dispatchLockAt: null, dispatchLockBy: null } })
  }
}

async function recordShortfall(
  orgId: string, poNumber: string, clientGstin: string, uid: string, gr: any,
  opts: { externalInvoiceNo?: string | null; dispatchedAt?: Date },
): Promise<RecognizeResult> {
  // What the client says arrived, per SKU, over every GRN on the PO (receivedQty is the total received, damaged
  // and rejected included — all of it left our door).
  const received = new Map<string, number>()
  for (const g of (gr.grns as any[]) ?? []) for (const l of (g.parsedLines as any[]) ?? []) {
    const q = Number(l.receivedQty) || 0
    if (q > 0) received.set(l.clientSku, (received.get(l.clientSku) ?? 0) + q)
  }
  if (!received.size) return { ok: false, error: 'no_grn' }

  const draft = await draftForMemberPo(orgId, poNumber, clientGstin)
  if (!draft) return { ok: false, error: 'no_order' }
  const sp = ((draft.get('sourcePos') as any[]) ?? []).find(s => s.poNumber === poNumber)
  const orderLines = ((sp ? sp.lines : (draft.get('poNumber') === poNumber ? draft.get('lines') : [])) as any[]) ?? []
  const orderBySku = new Map(orderLines.map(l => [l.clientSku, l]))

  const sent = await dispatchedToPo(orgId, poNumber, clientGstin)
  const due: { sku: string; units: number }[] = []
  const notOnPo: string[] = []
  const overOrder: string[] = []
  for (const [sku, q] of received) {
    const gap = q - (sent.get(sku) ?? 0)
    if (gap <= 0) continue
    if (!orderBySku.has(sku)) { notOnPo.push(sku); continue }
    // Never past what the PO still owes — the same ceiling the dispatch screen enforces. A GRN that reads more
    // than was ordered (a misparse, or a document that isn't what it claims) can't book revenue beyond the order.
    const owed = (Number(orderBySku.get(sku).qty) || 0) - (sent.get(sku) ?? 0)
    const units = Math.min(gap, owed)
    if (units < gap) overOrder.push(sku)
    if (units > 0) due.push({ sku, units })
  }
  if (!due.length) return { ok: false, error: 'nothing_to_record', notOnPo, overOrder }

  // Net pack weight per SKU (order lines rarely carry it) → dispatchedWeightKg, so MIS can cost the lines. The
  // product name comes from the same mapping (else the order line), so screens show a name, not the SKU code.
  const masters = await ClientSkuMapping.find({ orgId, clientGstin, clientSku: { $in: due.map(d => d.sku) } }).select('clientSku packSizeGrams productLabel').lean()
  const grams = new Map((masters as any[]).map(m => [m.clientSku, Number(m.packSizeGrams) || 0]))
  const labels = new Map((masters as any[]).map(m => [m.clientSku, m.productLabel as string | undefined]))
  const draftLabels = new Map(((draft.get('lines') as any[]) ?? []).map(l => [l.clientSku, l.productLabel as string | undefined]))
  const lines = due.map(({ sku, units }) => {
    const o = orderBySku.get(sku)
    const g = grams.get(sku) || 0
    return {
      jobId: null, clientSku: sku, productLabel: labels.get(sku) || draftLabels.get(sku) || o.productLabel || o.description || undefined, dispatchedUnits: units,
      dispatchedWeightKg: g ? (units * g) / 1000 : undefined,
      unitSellPrice: Number(o.unitPrice) || 0, gstRate: Number(o.gstRate) || 0, hsn: o.hsn, packSizeGrams: g || undefined,
    }
  })

  const org = await Organization.findOne({ slug: orgId }).select('company.gstin').lean() as any
  const mode = gstMode(clientGstin, org?.company?.gstin)
  // When the GRN came in: the closest real event to the shipment that MFlow has (not the order's target date).
  const latestGrnAt = ((gr.grns as any[]) ?? []).map(g => g.uploadedAt).filter(Boolean).sort((a: Date, b: Date) => +new Date(b) - +new Date(a))[0]
  const dispatchedAt = opts.dispatchedAt ?? (latestGrnAt ? new Date(latestGrnAt) : new Date())
  const n = (await Challan.countDocuments({ orgId, poNumbers: poNumber, challanNo: { $regex: `^GRNDISP-` } })) + 1
  const ref = REF(poNumber, n)
  const externalInvoiceNo = (typeof opts.externalInvoiceNo === 'string' && opts.externalInvoiceNo.trim()) ? opts.externalInvoiceNo.trim() : ref

  // Job-less challan: ChallanLine.jobId is `required` on the Mongoose schema, so this is written through the raw
  // collection. Every downstream reader is job-less-safe: attribution keys off the single-PO tag, AR/MIS off the
  // line pricing, and dispatchedForPo off the tag.
  const doc = {
    orgId, clientGstin, clientName: (draft.get('clientName') as string) ?? null,
    poNumbers: [poNumber], challanNo: ref, externalInvoiceNo,
    gstMode: mode, status: 'dispatched', lines,
    dispatchedBy: uid, dispatchedAt, createdBy: uid, isTest: !!gr.isTest,
    createdAt: dispatchedAt, updatedAt: new Date(),
  }
  const ins = await Challan.collection.insertOne(doc as any)
  try { await upsertReceivableForChallan(orgId, { ...doc, _id: ins.insertedId }) } catch (e) { console.error('[grn-dispatch ar]', e) }
  // Dated by the invoice it ships under (sheet row, else the GRN's printed invoice date), not the GRN's arrival.
  if (!opts.dispatchedAt) {
    const latest = ((gr.grns as any[]) ?? []).filter(g => g.uploadedAt).sort((a, b) => +new Date(b.uploadedAt) - +new Date(a.uploadedAt))[0]
    try { await redateGrnDispatch(orgId, ins.insertedId, latest?.fileHash ?? null) } catch (e) { console.error('[grn-dispatch date]', e) }
  }
  try { await syncChallanStock(orgId, ins.insertedId) } catch (e) { console.error('[dispatch backflush] non-fatal:', e) }
  // Re-reconciles the GRN against the new dispatch and, for a closed PO, refreshes its close record's figures.
  await reReconcilePoGrn(orgId, poNumber, clientGstin)

  const after = await GrnReceipt.findOne({ orgId, poNumber, clientGstin }).select('status reconciliation.totalReceivedValue').lean() as any
  return {
    ok: true, challanId: String(ins.insertedId),
    lines: due.map(d => ({ clientSku: d.sku, units: d.units })),
    dispatchedUnits: due.reduce((s, d) => s + d.units, 0),
    notOnPo, overOrder,
    receivedValue: after?.reconciliation?.totalReceivedValue ?? null,
    grnStatus: after?.status,
  }
}

// The same, unasked, every time a GRN arrives (commitGrn with autoDispatch): Tahsin was clicking "record dispatch
// from GRN" PO by PO. An open PO that this ships in full then closes by the ordinary fully-shipped rule. Never
// throws: filing the GRN must not fail because of this.
export interface AutoDispatch { recorded: boolean; reason?: RecognizeError; lines?: { clientSku: string; units: number }[]; notOnPo?: string[]; overOrder?: string[]; closed?: boolean }
export async function autoRecordDispatchFromGrn(orgId: string, poNumber: string, clientGstin: string): Promise<AutoDispatch> {
  try {
    const r = await recognizeDispatchFromGrn(orgId, poNumber, clientGstin, 'system')
    if (!r.ok) return { recorded: false, reason: r.error, notOnPo: r.notOnPo, overOrder: r.overOrder }
    const wasClosed = await isPoClosed(orgId, poNumber, clientGstin)
    let closed = false
    if (!wasClosed) try { closed = await maybeCompletePoByNumber(orgId, poNumber, clientGstin) } catch (e) { console.error('[grn auto-dispatch close]', e) }
    return { recorded: true, lines: r.lines, notOnPo: r.notOnPo, overOrder: r.overOrder, closed }
  } catch (e) {
    console.error('[grn auto-dispatch]', poNumber, e)
    return { recorded: false }
  }
}
