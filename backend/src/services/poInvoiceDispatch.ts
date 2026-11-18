import { Types } from 'mongoose'
import Challan from '../models/Challan'
import PoDraft from '../models/PoDraft'
import Organization from '../models/Organization'
import { assignChallanNo } from './challanNumber'
import { gstMode } from './gst'
import { upsertReceivableForChallan, reconcileReceivableCreditForPo } from './accountEntries'
import { maybeCompletePoByNumber, isFullyShipped } from './poExpiry'
import { issueInvoice, buildInvoiceSnapshot } from './invoiceIssue'
import { reReconcilePoGrn } from './grnReceipt'
import { getPoDispatchLines, amendBlocker } from './poDispatchDetail'
import { invoiceTotals } from './invoicePdf'
import Invoice from '../models/Invoice'
import AccountEntry from '../models/AccountEntry'
import PoCloseout from '../models/PoCloseout'
import { draftForMemberPo, dispatchedToPo, orderedForPoBySku, isPoClosed } from './dispatchOps'
import { memberPosFromDraft, refreshCloseoutReconForPo } from './poCloseout'
import { syncChallanStock } from './dispatchBackflush'

// Create Invoice -> Dispatch, for one PO. Lifted out of routes/challans.ts so the single-PO and the
// multi-PO surfaces run the SAME code: a batch dispatch is N of these, not a second implementation
// that can drift from the first.
//
// Split deliberately into a VALIDATE half and a COMMIT half. Nothing in validate() writes, and
// everything that can reject a dispatch — the PO being closed, a quantity above what's still owed, a
// SKU with no price/HSN/rate — lives there. That split is what lets a batch check every PO before it
// writes the first one: an MS invoice number consumed by an attempt that then errored is a gap in a
// GST-filed series and cannot be quietly reused.

export class DispatchError extends Error {
  constructor(public code: string, public detail: Record<string, unknown> = {}) { super(code) }
}

export interface WantedLine { clientSku: string; units: number; batchCode?: string }

// Fold the caller's entries into one row per SKU — the same SKU twice in a payload is a client-side
// mistake, not two shipments.
export function foldLines(inLines: unknown[]): Map<string, { units: number; batchCode: string }> {
  const wanted = new Map<string, { units: number; batchCode: string }>()
  for (const raw of inLines) {
    const l = raw as Record<string, unknown>
    const sku = String(l?.clientSku ?? '')
    const units = Number(l?.units) || 0
    if (!sku || units <= 0) continue
    const prev = wanted.get(sku)
    wanted.set(sku, {
      units: (prev?.units ?? 0) + units,
      batchCode: (typeof l?.batchCode === 'string' ? l.batchCode.trim() : '') || prev?.batchCode || '',
    })
  }
  return wanted
}

export interface PreparedDispatch {
  poNumber: string
  clientGstin: string
  clientName: string | null
  challanLines: Record<string, unknown>[]
  units: number
}

// Read-only. Throws DispatchError on anything that would reject the dispatch; writes nothing.
export async function preparePoDispatch(
  orgId: string, poNumber: string, clientGstin: string, inLines: unknown[],
): Promise<PreparedDispatch> {
  // A closed PO takes no manual dispatch — reopen it first (Open POs → Recently closed). A GRN arriving still records its dispatch (grnDispatchRecognition), which doesn't come through here.
  if (await isPoClosed(orgId, poNumber, clientGstin)) throw new DispatchError('po_closed', { poNumber })
  const { header, lines } = await getPoDispatchLines(orgId, poNumber, clientGstin)
  const bySku = new Map(lines.map(l => [l.clientSku, l]))

  const wanted = foldLines(inLines)
  if (!wanted.size) throw new DispatchError('nothing_to_dispatch', { poNumber })

  const challanLines: Record<string, unknown>[] = []
  for (const [sku, w] of wanted) {
    const line = bySku.get(sku)
    if (!line) throw new DispatchError('sku_not_on_po', { poNumber, clientSku: sku })
    // Never ship more than the PO ordered.
    if (w.units > line.remainingUnits + 1e-6) {
      throw new DispatchError('exceeds_remaining', { poNumber, clientSku: sku, remainingUnits: line.remainingUnits, entered: w.units })
    }
    // A tax invoice cannot be raised without a taxable value, an HSN or a rate.
    if (line.unitSellPrice == null || line.gstRate == null || !line.hsn) {
      throw new DispatchError('pricing_missing', { poNumber, skus: [sku] })
    }
    challanLines.push({
      clientSku: sku, productLabel: line.productLabel, batchCode: w.batchCode || null,
      packSizeGrams: line.packSizeGrams, dispatchedUnits: w.units,
      dispatchedWeightKg: line.packSizeGrams ? (w.units * line.packSizeGrams) / 1000 : undefined,
      unitSellPrice: line.unitSellPrice, hsn: line.hsn, gstRate: line.gstRate, coo: line.coo,
    })
  }
  return {
    poNumber, clientGstin, clientName: header.clientName,
    challanLines, units: challanLines.reduce((s, l) => s + (l.dispatchedUnits as number), 0),
  }
}

export interface CommittedDispatch {
  poNumber: string
  invoiceId: string
  invoiceNo: string
  challanId: string
  challanNo: string | null
  invoiceTotal: number
  units: number
}

// Writes. Only call with a PreparedDispatch that validate() already returned.
export async function commitPoDispatch(
  orgId: string, prepared: PreparedDispatch,
  opts: { uid: string; orgGstin: string | null; dispatchedAt: Date; ewayBillNo?: string; notes?: string; shipTo?: string },
): Promise<CommittedDispatch> {
  const mode = gstMode(prepared.clientGstin, opts.orgGstin ?? undefined)
  const challan = await Challan.create({
    orgId, clientGstin: prepared.clientGstin, clientName: prepared.clientName,
    poNumbers: [prepared.poNumber], challanNo: await assignChallanNo(orgId),
    lines: prepared.challanLines, createdBy: opts.uid,
    gstMode: mode, status: 'dispatched', dispatchedBy: opts.uid, dispatchedAt: opts.dispatchedAt,
  })

  // The number is drawn here, once everything that could reject the dispatch has passed.
  const invoice = await issueInvoice({
    orgId, challanId: challan._id as Types.ObjectId, poNumber: prepared.poNumber,
    clientGstin: prepared.clientGstin, clientName: prepared.clientName,
    gstMode: mode, issuedBy: opts.uid, issuedAt: opts.dispatchedAt, notes: opts.notes, shipTo: opts.shipTo,
    lines: prepared.challanLines as any,
  })
  // A Ship To typed for a PO whose PDF gave none (an older PO, or a missed parse) is kept on the PO, so
  // the next partial shipment on it starts pre-filled. A parsed address is never overwritten — a
  // one-off different drop goes on this invoice only.
  if (opts.shipTo?.trim()) {
    await PoDraft.updateOne(
      { orgId, sourcePos: { $elemMatch: { poNumber: prepared.poNumber, clientGstin: prepared.clientGstin, deliveryAddress: { $in: [null, ''] } } } },
      { $set: { 'sourcePos.$.deliveryAddress': opts.shipTo.trim() } },
    ).catch(e => console.error('[dispatch] saving ship-to on the PO failed (invoice is fine):', e))
  }
  // The invoice number IS this consignment's accounting reference — it is what reconciles the
  // receivable and what the client's GRN cites back at us.
  challan.set({
    invoiceNo: invoice.get('invoiceNo'), externalInvoiceNo: invoice.get('invoiceNo'),
    invoiceNoSource: 'dispatch', invoiceNoSetBy: opts.uid,
    ...(opts.ewayBillNo ? { ewayBillNo: opts.ewayBillNo } : {}),
  })
  await challan.save()

  const { poNumber, clientGstin } = prepared
  try { await syncChallanStock(orgId, challan._id) } catch (e) { console.error('[dispatch backflush] non-fatal:', e) }
  try { await upsertReceivableForChallan(orgId, challan.toObject()) } catch (e) { console.error('[ar gen] non-fatal:', e) }
  try { await reReconcilePoGrn(orgId, poNumber, clientGstin) } catch (e) { console.error('[grn re-reconcile] non-fatal:', e) }
  try { await maybeCompletePoByNumber(orgId, poNumber, clientGstin) } catch (e) { console.error('[maybeCompletePo] non-fatal:', e) }
  try { await reconcileReceivableCreditForPo(orgId, poNumber, clientGstin) } catch (e) { console.error('[ar credit] non-fatal:', e) }

  return {
    poNumber, invoiceId: String(invoice._id), invoiceNo: invoice.get('invoiceNo'),
    challanId: String(challan._id), challanNo: challan.get('challanNo') ?? null,
    invoiceTotal: Number(invoice.get('invoiceTotal')) || 0, units: prepared.units,
  }
}

// Optional back-dated dispatch: records keyed in late. Same shape the older /finalize route has
// always used, factored out so the two can't drift — accept a date, reject a clearly future one
// (tolerating today's date whatever the caller's timezone), else default to now. A bare YYYY-MM-DD
// parses as midnight UTC, which is 05:30 the same morning in IST, so it lands inside the intended
// IST day for every downstream day-bucket.
export function parseDispatchedAt(raw: unknown): Date {
  if (raw == null || raw === '') return new Date()
  const d = new Date(raw as string)
  if (isNaN(d.getTime())) throw new DispatchError('bad_dispatch_date')
  if (d.getTime() > Date.now() + 24 * 60 * 60 * 1000) throw new DispatchError('future_dispatch_date')
  return d
}

export async function orgGstinOf(orgId: string): Promise<string | null> {
  const org = await Organization.findOne({ slug: orgId }).select('company.gstin').lean() as any
  return org?.company?.gstin ?? null
}

// ── Correcting a dispatch that was keyed in wrong ────────────────────────────────────────────────
//
// A typing error caught minutes later — 120 units where 12 were meant. The correction is made IN
// PLACE, keeping the SAME MS invoice number: the number is a legal identity, the counter only ever
// goes up, and burning a number per typo would litter the GST series. The invoice snapshot is
// rewritten rather than re-issued (Tahsin 2026-10-14), which is a deliberate exception to the
// snapshot-immutability rule in models/Invoice.ts — bought by the guards below, which permit it only
// while the document provably cannot have been acted on by anyone else.
//
// The moment ANY of those is false, correcting in place would mean two different documents sharing
// one number, so it is refused and the fix becomes a credit note through the CA.
//
// Everything downstream recomputes itself from the challan, so there is nothing to unwind by hand:
// dispatchedToPo() reads live from dispatched challans, upsertReceivableForChallan() is keyed on the
// challan and recomputes the amount from its lines, and reReconcilePoGrn() is a full rebuild. The one
// thing that is NOT self-correcting is PO completion — maybeCompletePoByNumber only ever closes, never
// reopens — so a correction that drops the PO back below its ordered quantity un-completes it here.

export interface AmendableContext {
  challan: any
  invoice: any
  poNumber: string
  clientGstin: string
}

// Read-only. Throws DispatchError naming exactly which guard refused.
export async function prepareAmend(orgId: string, challanId: string, inLines: unknown[]): Promise<{
  ctx: AmendableContext; challanLines: Record<string, unknown>[]; units: number
}> {
  const challan = await Challan.findOne({ _id: challanId, orgId })
  if (!challan) throw new DispatchError('challan_not_found')

  const blocked = await amendBlocker(orgId, challan)
  if (blocked) {
    const ar = blocked === 'amend_ar_settled'
      ? await AccountEntry.findOne({ orgId, 'source.kind': 'challan', 'source.id': challan._id }).select('status').lean() as any
      : null
    throw new DispatchError(blocked, ar ? { arStatus: ar.status } : {})
  }
  const poNumber = ((challan.get('poNumbers') as string[]) ?? [])[0]
  const clientGstin = String(challan.get('clientGstin') ?? '')
  const invoice = await Invoice.findOne({ orgId, challanId: challan._id })
  if (!invoice) throw new DispatchError('amend_no_invoice')

  // (5) Re-cap against the order with THIS challan's own units taken back out, or correcting 12 up
  // to 20 would read as 32 against the PO and trip the cap it is already inside.
  const { lines } = await getPoDispatchLines(orgId, poNumber, clientGstin)
  const bySku = new Map(lines.map(l => [l.clientSku, l]))
  const ownUnits = new Map<string, number>()
  for (const l of ((challan.get('lines') as any[]) ?? [])) {
    ownUnits.set(String(l.clientSku), (ownUnits.get(String(l.clientSku)) ?? 0) + (Number(l.dispatchedUnits) || 0))
  }

  const wanted = foldLines(inLines)
  if (!wanted.size) throw new DispatchError('nothing_to_dispatch', { poNumber })

  const challanLines: Record<string, unknown>[] = []
  for (const [sku, w] of wanted) {
    const line = bySku.get(sku)
    if (!line) throw new DispatchError('sku_not_on_po', { poNumber, clientSku: sku })
    const headroom = line.remainingUnits + (ownUnits.get(sku) ?? 0)
    if (w.units > headroom + 1e-6) {
      throw new DispatchError('exceeds_remaining', { poNumber, clientSku: sku, remainingUnits: headroom, entered: w.units })
    }
    if (line.unitSellPrice == null || line.gstRate == null || !line.hsn) {
      throw new DispatchError('pricing_missing', { poNumber, skus: [sku] })
    }
    challanLines.push({
      clientSku: sku, productLabel: line.productLabel, batchCode: w.batchCode || null,
      packSizeGrams: line.packSizeGrams, dispatchedUnits: w.units,
      dispatchedWeightKg: line.packSizeGrams ? (w.units * line.packSizeGrams) / 1000 : undefined,
      unitSellPrice: line.unitSellPrice, hsn: line.hsn, gstRate: line.gstRate, coo: line.coo,
    })
  }
  return {
    ctx: { challan, invoice, poNumber, clientGstin }, challanLines,
    units: challanLines.reduce((s, l) => s + (l.dispatchedUnits as number), 0),
  }
}

export async function commitAmend(
  orgId: string, prepared: { ctx: AmendableContext; challanLines: Record<string, unknown>[]; units: number },
  // notes / shipTo: undefined keeps what the invoice already says; a string replaces it (blank Notes
  // clears them; blank Ship To falls back to the PO's address).
  opts: { uid: string; dispatchedAt?: Date; ewayBillNo?: string; notes?: string; shipTo?: string },
): Promise<CommittedDispatch> {
  const { ctx, challanLines, units } = prepared
  const { challan, invoice, poNumber, clientGstin } = ctx
  // A correction keeps the original dispatch time: the form sends back a date only, which would otherwise snap the
  // stamp to midnight (MS001440, 10 Nov). Only a different day replaces it; the correction itself is amendedAt.
  const original = challan.get('dispatchedAt') as Date | undefined
  const istDay = (d: Date) => new Date(d.getTime() + 5.5 * 3600 * 1000).toISOString().slice(0, 10)
  const dispatchedAt = opts.dispatchedAt && !(original && istDay(opts.dispatchedAt) === istDay(original)) ? opts.dispatchedAt : original ?? new Date()

  challan.set({
    lines: challanLines, dispatchedAt,
    amendedAt: new Date(), amendedBy: opts.uid,
    ...(opts.ewayBillNo !== undefined ? { ewayBillNo: opts.ewayBillNo || undefined } : {}),
  })
  await challan.save()

  // Rebuild the document from the corrected lines, keeping its number and identity. Rebuilt rather
  // than patched so a corrected invoice is byte-identical to one raised correctly first time.
  const snap = await buildInvoiceSnapshot({
    orgId, challanId: challan._id, poNumber, clientGstin,
    clientName: challan.get('clientName') ?? null, gstMode: challan.get('gstMode'),
    issuedBy: opts.uid, issuedAt: dispatchedAt, lines: challanLines as any,
    notes: opts.notes !== undefined ? opts.notes : (invoice.get('notes') as string | null),
    shipTo: opts.shipTo !== undefined ? opts.shipTo : ((invoice.get('shipTo') as any)?.address ?? null),
  })
  const t = invoiceTotals(snap.lines, snap.gstMode)
  invoice.set({
    invoiceDate: snap.invoiceDate, seller: snap.seller, buyer: snap.buyer, shipTo: snap.shipTo, notes: snap.notes ?? undefined,
    stateName: snap.stateName, cityName: snap.cityName, placeOfSupply: snap.placeOfSupply,
    showUpc: snap.showUpc, gstMode: snap.gstMode, lines: snap.lines,
    taxableTotal: t.taxableTotal, taxTotal: t.taxTotal, invoiceTotal: t.invoiceTotal,
    amendedAt: new Date(), amendedBy: opts.uid,
  })
  await invoice.save()

  // PO completion is the one thing that does not self-correct: it only ever closes. If this
  // correction has taken the PO back below what was ordered, un-complete it before the recomputes
  // run, or the order silently stays closed owing units nobody is tracking.
  try { await uncompletePoIfShort(orgId, poNumber, clientGstin) } catch (e) { console.error('[uncomplete] non-fatal:', e) }

  try { await syncChallanStock(orgId, challan._id) } catch (e) { console.error('[dispatch backflush] non-fatal:', e) }
  try { await upsertReceivableForChallan(orgId, challan.toObject()) } catch (e) { console.error('[ar gen] non-fatal:', e) }
  try { await reReconcilePoGrn(orgId, poNumber, clientGstin) } catch (e) { console.error('[grn re-reconcile] non-fatal:', e) }
  try { await maybeCompletePoByNumber(orgId, poNumber, clientGstin) } catch (e) { console.error('[maybeCompletePo] non-fatal:', e) }
  try { await reconcileReceivableCreditForPo(orgId, poNumber, clientGstin) } catch (e) { console.error('[ar credit] non-fatal:', e) }

  return {
    poNumber, invoiceId: String(invoice._id), invoiceNo: invoice.get('invoiceNo'),
    challanId: String(challan._id), challanNo: challan.get('challanNo') ?? null,
    invoiceTotal: Number(invoice.get('invoiceTotal')) || 0, units,
  }
}

// Reverse of the fully-shipped close: a correction that takes THIS PO back below what was ordered reopens it, and
// its run goes back to the status it had before it closed. Only a close MFlow made itself ("Fully shipped") is
// undone — a PO a person closed stays closed; a correction just updates its figures.
async function uncompletePoIfShort(orgId: string, poNumber: string, clientGstin: string): Promise<void> {
  const snap = await PoCloseout.findOne({ orgId, poNumber, clientGstin }).select('closedBy').lean() as any
  if (!snap) return
  if (snap.closedBy !== 'system') { await refreshCloseoutReconForPo(orgId, poNumber, clientGstin); return }
  const po = await draftForMemberPo(orgId, poNumber, clientGstin)
  if (!po || (await isFullyShipped(orgId, po, poNumber, clientGstin))) return
  await PoCloseout.deleteOne({ orgId, poNumber, clientGstin })
  if (po.get('status') === 'completed') {
    await PoDraft.updateOne({ _id: po._id }, { $set: { status: (po.get('statusBeforeClose') as string) || 'review' }, $unset: { statusBeforeClose: 1 } })
  }
}
