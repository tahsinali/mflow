import { Response } from 'express'
import MaterialPO from '../models/MaterialPO'
import { hasRole } from '../middleware/auth'

// Kind-agnostic PO lifecycle shared by all four goods types (packing, raw, intermediate, whitelabel)
// so the approval / submit / reject / history rules can never drift between them. Line resolution
// (which material collection a line points to) stays in each route file — this module only moves
// POs through their status machine, which is identical everywhere.

// Plant + inventory managers are the only approvers. A submit by an approver approves immediately;
// a submit by anyone else (e.g. supervisor) parks the PO in pending_approval.
export const PO_APPROVER_ROLES = ['plant_manager', 'inventory_manager']

export const PENDING_APPROVAL_MESSAGE =
  'Your request has been submitted for approval. Please contact inventory manager if you have any questions.'

// A PO is "open" (live work) until it is fully received or closed. Open POs always show in history
// regardless of the date window so in-progress orders never fall out of view.
const OPEN_STATUSES = ['draft', 'pending_approval', 'approved', 'sent', 'partially_received']

export function isApprover(res: Response): boolean {
  return PO_APPROVER_ROLES.some(r => hasRole(res, r))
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

// The approval stamp written whenever a PO transitions to approved.
function approvalStamp(res: Response) {
  return { status: 'approved', approvedBy: res.locals.uid, approvedByName: res.locals.displayName || '', approvedAt: new Date() }
}

// The receipt stamp written on every goods receipt (records the latest receiver). Shared by all four
// PO-kind receive routes.
export function receiptStamp(res: Response) {
  return { receivedBy: res.locals.uid, receivedByName: res.locals.displayName || '', receivedAt: new Date() }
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
    return { status: 'approved' as const }
  }
  const filter: Record<string, unknown> = { _id: id, orgId, kind, status: 'draft' }
  const r = await MaterialPO.findOneAndUpdate(filter, { status: 'pending_approval' })
  return r
    ? { status: 'pending_approval' as const, message: PENDING_APPROVAL_MESSAGE }
    : { error: 'not_submittable' as const }
}

// Approve a draft/pending PO. The route gates this to approvers; here we enforce the price gate.
export async function approvePoByKind(res: Response, kind: string, id: string | string[]) {
  const filter: Record<string, unknown> = { _id: id, orgId: res.locals.orgId, kind, status: { $in: ['draft', 'pending_approval'] } }
  const po = await MaterialPO.findOne(filter)
  if (!po) return { error: 'not_approvable' as const }
  if (!allLinesPriced(po)) return { error: 'price_required' as const }
  po.set(approvalStamp(res))
  await po.save()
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
  await MaterialPO.deleteOne(filter)
  return { ok: true as const }
}
