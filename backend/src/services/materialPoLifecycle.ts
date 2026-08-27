import { Response } from 'express'
import MaterialPO from '../models/MaterialPO'
import { hasRole } from '../middleware/auth'
import { notifyPoEvent } from './email'
import GrainLot from '../models/GrainLot'
import FinishedGoodsLot from '../models/FinishedGoodsLot'
import { upsertPayableCommittedForPo, markPayableDueForPo, cancelEntryForSource, refreshPayableAmountForPo } from './accountEntries'
import { parsePhotoUrls, MAX_PHOTOS } from './photos'

// Kind-agnostic PO lifecycle shared by all four goods types (packing, raw, intermediate, whitelabel)
// so the approval / submit / reject / history rules can never drift between them. Line resolution
// (which material collection a line points to) stays in each route file — this module only moves
// POs through their status machine, which is identical everywhere.

// Only the plant manager may approve material/vendor POs. A submit by an approver approves
// immediately; a submit by anyone else (e.g. inventory manager, supervisor) parks the PO in
// pending_approval for the plant manager. Inventory managers still raise POs and receive goods —
// they just no longer approve.
export const PO_APPROVER_ROLES = ['plant_manager']

export const PENDING_APPROVAL_MESSAGE =
  'Your request has been submitted for approval. Please contact the plant manager if you have any questions.'

// A PO is "open" (live work) until it is fully received or closed. Open POs always show in history
// regardless of the date window so in-progress orders never fall out of view.
const OPEN_STATUSES = ['draft', 'pending_approval', 'approved', 'sent', 'partially_received']

export function isApprover(res: Response): boolean {
  return PO_APPROVER_ROLES.some(r => hasRole(res, r))
}

// Settle the resting state of a just-created adhoc PO by the creator's role. A non-approver creating
// a PO IS raising it for approval — park it straight in pending_approval and email approvers now, so
// the notification never depends on a separate "Submit for approval" click the raiser may skip (which
// is exactly how an approval request could reach 'approved' with nobody ever notified). An approver's
// create stays a 'draft' they can stage, edit and approve at will. Returns the resting status so the
// route can tell the client whether it was submitted or left as a draft.
export async function restCreatedPo(res: Response, po: { _id: unknown; set: (k: string, v: unknown) => void; save: () => Promise<unknown> }): Promise<'draft' | 'pending_approval'> {
  if (isApprover(res)) return 'draft'
  po.set('status', 'pending_approval')
  await po.save()
  void notifyPoEvent(res.locals.orgId, String(po._id), 'raised_for_approval')
  return 'pending_approval'
}

// Parse client-supplied PO lines into the stored shape: { materialId, qtyOrdered, estUnitCost? }.
// Shared by every kind's adhoc-create + patch so the estimated cost is captured uniformly.
export function parsePoLines(raw: unknown): { materialId: string; qtyOrdered: number; estUnitCost?: number; gstRate?: number }[] {
  const arr = Array.isArray(raw) ? raw : []
  return arr
    .map((l: any) => {
      const est = Number(l?.estUnitCost)
      const gst = Number(l?.gstRate)
      return {
        materialId: String(l?.materialId ?? ''),
        qtyOrdered: Math.max(0, Number(l?.qtyOrdered) || 0),
        ...(l?.estUnitCost != null && Number.isFinite(est) && est >= 0 ? { estUnitCost: est } : {}),
        ...(l?.gstRate != null && Number.isFinite(gst) && gst >= 0 && gst <= 100 ? { gstRate: gst } : {}),
      }
    })
    .filter(l => l.materialId && l.qtyOrdered > 0)
}

// Every line must carry a good-faith estimated cost before a PO can be approved (an approver can't
// approve without knowing the price). Applied on both submit-by-approver and approve.
export function allLinesPriced(po: { get(k: string): unknown }): boolean {
  const lines = (po.get('lines') as { estUnitCost?: number }[]) ?? []
  return lines.length > 0 && lines.every(l => Number(l.estUnitCost) > 0)
}

// A goods receipt REQUIRES at least one receipt photo (a picture of the physical receipt/challan,
// captured on the floor and uploaded to Firebase Storage). Accepts `receiptPhotos: string[]` and/or a
// single `receiptPhoto`. Only https URLs are kept (Firebase download URLs); capped to MAX_PHOTOS.
// Shared by every kind's /receive route so the rule can never drift.
export function parseReceiptPhotos(body: any): string[] {
  return parsePhotoUrls(body?.receiptPhotos ?? body?.receiptPhoto, MAX_PHOTOS)
}

// Build the receipts[] subdocs to push onto a PO for one receive event (stamped with the receiver).
export function receiptPhotoEntries(res: Response, urls: string[]) {
  const at = new Date()
  return urls.map(photoUrl => ({
    photoUrl, receivedBy: res.locals.uid, receivedByName: res.locals.displayName || '', receivedAt: at,
  }))
}

// List POs of one kind, newest first. `from`/`to` are ISO datetime strings (computed client-side in
// the user's local IST from the chosen preset). When a window is given it filters on createdAt but
// unions in every still-open PO so live work is never hidden by a narrow range.
export async function listPosByKind(res: Response, kind: string, from?: string, to?: string) {
  const orgId = res.locals.orgId
  const query: Record<string, unknown> = { orgId, kind }
  const range: Record<string, Date> = {}
  const fromD = from ? new Date(from) : null
  const toD = to ? new Date(to) : null
  if (fromD && !isNaN(fromD.getTime())) range.$gte = fromD
  if (toD && !isNaN(toD.getTime())) range.$lte = toD
  if (Object.keys(range).length) {
    query.$or = [{ status: { $in: OPEN_STATUSES } }, { createdAt: range }]
  }
  return MaterialPO.find(query).sort({ createdAt: -1 }).populate('vendorId', 'name').lean()
}

// Prior price data: the most recent price each material was ordered at, for this kind. Prefers the
// actual cost captured at receipt (unitCost) over the raise estimate (estUnitCost), so the PO cart can
// pre-fill from what was really last paid — no manual price-master upkeep. Walks recent POs newest
// first and keeps the first valid price seen per material. Returns { materialId: { cost, gst } }.
export async function lastLinePrices(orgId: string, kind: string): Promise<Record<string, { cost: number; gst: number }>> {
  const query: Record<string, unknown> = { orgId, kind }
  const pos = await MaterialPO.find(query).sort({ createdAt: -1 }).limit(300).select('lines').lean()
  const out: Record<string, { cost: number; gst: number }> = {}
  for (const po of pos as any[]) {
    for (const l of (po.lines ?? [])) {
      const id = String(l.materialId)
      if (out[id]) continue
      const cost = Number(l.unitCost ?? l.estUnitCost)
      if (Number.isFinite(cost) && cost > 0) out[id] = { cost, gst: Number(l.gstRate) || 0 }
    }
  }
  return out
}

// ---- Price correction on a frozen PO ----------------------------------------------------------
// Every edit path shuts at approval, which is a problem for exactly one field. A wrong QUANTITY is
// caught on the floor when the goods arrive; a wrong PRICE is usually only caught when the ₹ lands on
// the Payables page — long after PATCH stopped accepting edits. Until this existed there was no way
// back at all: the payable is a snapshot of the line price, the line price was read-only from approval
// on, and nothing recomputed either. These statuses keep the price correctable to the very end.
const PRICE_CORRECTABLE = ['approved', 'sent', 'partially_received', 'closed']

export interface PriceCorrection { index: number; unitCost: number }

export type CorrectPricesResult =
  | { ok: true; amount: number }
  | { error: 'not_found' | 'not_correctable' | 'invalid_value' }

// HTTP status per failure code, so every kind's route maps them identically.
export const PRICE_CORRECT_CODE: Record<string, number> = { not_found: 404, invalid_value: 400, not_correctable: 409 }

// Parse a price-correction payload — [{ index, unitCost }] — against the PO's own line count. Anything
// out of range, non-numeric or repeated is dropped; the first entry for a line wins. A price must be
// > 0: zero is never a real purchase price and would silently wipe out what we owe the vendor.
export function parsePriceCorrections(raw: unknown, lineCount: number): PriceCorrection[] {
  const out: PriceCorrection[] = []
  const seen = new Set<number>()
  for (const p of Array.isArray(raw) ? raw : []) {
    const index = Number((p as any)?.index)
    const unitCost = Number((p as any)?.unitCost)
    if (!Number.isInteger(index) || index < 0 || index >= lineCount || seen.has(index)) continue
    if (!Number.isFinite(unitCost) || unitCost <= 0) continue
    seen.add(index)
    out.push({ index, unitCost })
  }
  return out
}

// Restate the cost stamped on the lots a corrected line minted, so stock valuation follows the
// corrected price instead of carrying the typo forward. Raw/intermediate receipts mint GrainLots and
// whitelabel receipts mint FinishedGoodsLots; each receive route writes a receipt's `lines[]` and
// `lotIds[]` in the same order, so position k in one maps to position k in the other. Reversed
// receipts are skipped (their lots are already deleted). Packing/consumable receipts book fungible
// ledger rows that carry no per-unit cost — there is nothing to restate.
async function restateLotCosts(orgId: string, po: any, kind: string, byIndex: Map<number, number>): Promise<void> {
  const Lot: any = kind === 'raw' || kind === 'intermediate' ? GrainLot
    : kind === 'whitelabel' ? FinishedGoodsLot : null
  if (!Lot) return
  for (const receipt of (po.get('receipts') as any[]) ?? []) {
    if (receipt.reversedAt) continue
    const rLines = (receipt.lines as any[]) ?? []
    const lotIds = (receipt.lotIds as any[]) ?? []
    for (let k = 0; k < rLines.length; k++) {
      const unitCost = byIndex.get(Number(rLines[k]?.index))
      if (unitCost == null) continue
      rLines[k].unitCost = unitCost                          // keep the receipt's own record honest too
      if (lotIds[k]) await Lot.updateOne({ _id: lotIds[k], orgId }, { $set: { unitCost } })
    }
  }
}

// Correct the ₹/unit on a PO that is already past editing. Deliberately the narrowest possible door:
// it rewrites line prices, restates the cost stamped on the lots those lines minted, and restates the
// payable's AMOUNT — and nothing else. No status change, no reopening a closed PO, no un-settling a
// payable that has already been paid, and quantities are untouched (those are corrected by reversing
// the receipt). The route gates this to approvers: it restates what the business owes.
export async function correctPoPrices(res: Response, kind: string, id: string | string[], rawPrices: unknown): Promise<CorrectPricesResult> {
  const orgId = res.locals.orgId
  const filter: Record<string, unknown> = { _id: id, orgId, kind }
  const po = await MaterialPO.findOne(filter)
  if (!po) return { error: 'not_found' }
  if (!PRICE_CORRECTABLE.includes(String(po.get('status')))) return { error: 'not_correctable' }
  const lines = po.get('lines') as any[]
  const prices = parsePriceCorrections(rawPrices, lines.length)
  if (prices.length === 0) return { error: 'invalid_value' }
  for (const p of prices) lines[p.index].unitCost = p.unitCost
  await restateLotCosts(orgId, po, kind, new Map(prices.map(p => [p.index, p.unitCost])))
  await po.save()
  return { ok: true, amount: await refreshPayableAmountForPo(orgId, po) }
}

// The approval stamp written whenever a PO transitions to approved.
function approvalStamp(res: Response) {
  return { status: 'approved', approvedBy: res.locals.uid, approvedByName: res.locals.displayName || '', approvedAt: new Date() }
}

// The receipt stamp written on every goods receipt (records the latest receiver). Shared by all four
// PO-kind receive routes.
export function receiptStamp(res: Response) {
  return { receivedBy: res.locals.uid, receivedByName: res.locals.displayName || '', receivedAt: new Date() }
}

// The close-out stamp written by a receive route when applyReceipt has just taken the PO to 'closed'
// (every line fully received). closeReason 'fully_received' distinguishes it from a manual short-close.
export function autoCloseStamp(res: Response) {
  return { closeReason: 'fully_received', closedBy: res.locals.uid, closedByName: res.locals.displayName || '', closedAt: new Date() }
}

// Short-close: a stock manager decides the balance of a receivable PO will not arrive (vendor won't
// ship the rest, or nothing arrived at all) and closes it out. Atomic conditional update so it can
// never race a concurrent receive: only an approved/sent/partially_received PO is claimed. Finalises
// the payable at the value ACTUALLY received (0 received ⇒ cancel the committed payable — nothing owed).
export async function closePoShort(res: Response, kind: string, id: string | string[]) {
  const orgId = res.locals.orgId
  const filter: Record<string, unknown> = {
    _id: id, orgId, kind, status: { $in: ['approved', 'sent', 'partially_received'] },
  }
  const po = await MaterialPO.findOneAndUpdate(filter, {
    $set: {
      status: 'closed', closeReason: 'short_closed',
      closedBy: res.locals.uid, closedByName: res.locals.displayName || '', closedAt: new Date(),
    },
  }, { new: true })
  if (!po) return { error: 'not_closable' as const }
  const anyReceived = (po.get('lines') as { qtyReceived?: number }[]).some(l => (l.qtyReceived ?? 0) > 0)
  if (anyReceived) void markPayableDueForPo(orgId, po).catch(e => console.error('[ap due short-close]', e))
  else void cancelEntryForSource(orgId, 'material_po', po._id).catch(() => {})
  return { ok: true as const, received: anyReceived }
}

// Submit a draft. Approver ⇒ straight to approved (stamps the approval trail). Non-approver ⇒
// pending_approval, and the route relays PENDING_APPROVAL_MESSAGE. Returns a discriminated result.
export async function submitPoByKind(res: Response, kind: string, id: string | string[]) {
  const orgId = res.locals.orgId
  if (isApprover(res)) {
    // An approver's submit IS an approval — enforce the price gate.
    const filter: Record<string, unknown> = { _id: id, orgId, kind, status: { $in: ['draft', 'pending_approval'] } }
    const po = await MaterialPO.findOne(filter)
    if (!po) return { error: 'not_submittable' as const }
    if (!allLinesPriced(po)) return { error: 'price_required' as const }
    po.set(approvalStamp(res))
    await po.save()
    void notifyPoEvent(orgId, String(po._id), 'approved')   // an approver's submit IS the approval
    void upsertPayableCommittedForPo(orgId, po).catch(e => console.error('[ap gen]', e))
    return { status: 'approved' as const }
  }
  const filter: Record<string, unknown> = { _id: id, orgId, kind, status: 'draft' }
  const r = await MaterialPO.findOneAndUpdate(filter, { status: 'pending_approval' })
  if (!r) return { error: 'not_submittable' as const }
  void notifyPoEvent(orgId, String(r._id), 'raised_for_approval')
  return { status: 'pending_approval' as const, message: PENDING_APPROVAL_MESSAGE }
}

// Approve a draft/pending PO. The route gates this to approvers; here we enforce the price gate.
export async function approvePoByKind(res: Response, kind: string, id: string | string[]) {
  const filter: Record<string, unknown> = { _id: id, orgId: res.locals.orgId, kind, status: { $in: ['draft', 'pending_approval'] } }
  const po = await MaterialPO.findOne(filter)
  if (!po) return { error: 'not_approvable' as const }
  if (!allLinesPriced(po)) return { error: 'price_required' as const }
  po.set(approvalStamp(res))
  await po.save()
  void notifyPoEvent(res.locals.orgId, String(po._id), 'approved')
  void upsertPayableCommittedForPo(res.locals.orgId, po).catch(e => console.error('[ap gen]', e))
  return { ok: true as const }
}

// Reject = hard delete. An approver may delete any draft/pending PO; the creator may delete their
// own PO only while it is still an un-submitted draft. Approved-or-later POs are never deletable.
export async function rejectPoByKind(res: Response, kind: string, id: string | string[]) {
  const orgId = res.locals.orgId
  const filter: Record<string, unknown> = { _id: id, orgId, kind }
  const po = await MaterialPO.findOne(filter)
  if (!po) return { error: 'not_found' as const }
  const status = po.get('status') as string
  if (status !== 'draft' && status !== 'pending_approval') return { error: 'not_deletable' as const }
  const owner = po.get('createdBy') === res.locals.uid && status === 'draft'
  if (!isApprover(res) && !owner) return { error: 'forbidden' as const }
  // Notify BEFORE deleting (reject is a hard delete) so the email can still read the PO. Awaited
  // because notifyPoEvent re-fetches by id; it never throws and no-ops without an API key.
  await notifyPoEvent(orgId, String(po._id), 'rejected', res.locals.displayName || '')
  void cancelEntryForSource(orgId, 'material_po', po._id).catch(() => {})
  await MaterialPO.deleteOne(filter)
  return { ok: true as const }
}
