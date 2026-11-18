import { withoutVoid } from './voidPos'
import PoDraft from '../models/PoDraft'
import PoCloseout from '../models/PoCloseout'
import User from '../models/User'
import { dispatchedByPo, poKey, closeMemberPo, draftForMemberPo, isPoClosed } from './dispatchOps'
import { memberPosFromDraft } from './poCloseout'
import { orderedLinesForPo } from './poDispatchDetail'
import { localDateKey } from './attendance'
import { shortNameMap } from './clientShortNames'
import { tidyClientName, OPEN_SO_STATUSES } from './plannerDemand'
import { reconcileReceivableCreditForPo } from './accountEntries'
import { DeleteRefused, deleteShipped, isVoidReason, shippedCheck, type ShippedCheck } from './cancelShipped'

// Every open client PO, one row per member PO, with where it stands and whether the Task Planner counts it
// (Tahsin 2026-10-18: POs are closed by a person on the Dispatcher's Open POs view, not by date rules — and he
// must be able to see exactly which POs make up the planned units/kg, and find a stray one left open).
//
// `planner` mirrors plannerDemand.openDemand's rule exactly — run open, has a target, units left, and target
// today or later OR past target while the run's expiry is today or later. Change one, change the other.
export type PlannerState = 'due' | 'late_open' | 'late_expired' | 'undated' | 'shipped'
export interface OpenPoLine { clientSku: string; label: string | null; remainingUnits: number; remainingKg: number | null }
export interface OpenPoRow {
  draftId: string; poNumber: string; clientGstin: string; client: string; runLabel: string; runStatus: string
  receivedOn: string; target: string | null; expiry: string | null; poExpiry: string | null
  orderedUnits: number; shippedUnits: number; remainingUnits: number; remainingKg: number; unsizedUnits: number
  daysLate: number | null; planner: PlannerState; counted: boolean; lines: OpenPoLine[]
  // The client's PO PDF (kept 30 days): what "Open PO" opens (Tahsin 2026-11-18). Removed = past the 30 days.
  poFileUrl: string | null; poFileRemoved: boolean
}

const DAY = 24 * 60 * 60 * 1000
const daysBetween = (from: string, to: string) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY)

export function plannerStateOf(remainingUnits: number, target: string | null, expiry: string | null, today: string): PlannerState {
  if (remainingUnits <= 0) return 'shipped'
  if (!target) return 'undated'
  if (target >= today) return 'due'
  return expiry && expiry >= today ? 'late_open' : 'late_expired'
}

const FIELDS = 'poNumber clientGstin clientName dispatchTargetDate poExpiryDate createdAt status sourcePos.poNumber sourcePos.clientGstin sourcePos.parsedExpiryDate sourcePos.fileUrl sourcePos.fileRemovedAt ' +
  'sourcePos.lines.clientSku sourcePos.lines.qty sourcePos.lines.unitPrice sourcePos.lines.gstRate sourcePos.lines.hsn sourcePos.lines.description ' +
  'lines.clientSku lines.qty lines.unitPrice lines.gstRate lines.hsn lines.description lines.productLabel lines.packSizeGrams'

export async function openPoBook(orgId: string, tz: string, now: Date = new Date()): Promise<{ today: string; rows: OpenPoRow[] }> {
  const today = localDateKey(now, tz)
  const drafts = await withoutVoid(orgId, await PoDraft.find({ orgId, status: { $in: [...OPEN_SO_STATUSES] } }).select(FIELDS))
  let members = drafts.flatMap(d => memberPosFromDraft(d).map(m => ({ draft: d, poNumber: m.poNumber, clientGstin: m.clientGstin })))
  if (!members.length) return { today, rows: [] }
  const closed = new Set((await PoCloseout.find({ orgId, poNumber: { $in: [...new Set(members.map(m => m.poNumber))] } }).select('poNumber clientGstin').lean() as any[])
    .map(c => poKey(c.poNumber, c.clientGstin)))
  members = members.filter(m => !closed.has(poKey(m.poNumber, m.clientGstin)))
  const [sent, shortNames] = await Promise.all([dispatchedByPo(orgId, members.map(m => ({ poNumber: m.poNumber, clientGstin: m.clientGstin }))), shortNameMap(orgId)])

  const rows = members.map(({ draft: d, poNumber, clientGstin }) => {
    const runGstin = String(d.get('clientGstin') ?? clientGstin)
    const due = d.get('dispatchTargetDate') as Date | null
    const exp = d.get('poExpiryDate') as Date | null
    const member = ((d.get('sourcePos') as any[]) ?? []).find(s => s.poNumber === poNumber)
    const target = due ? localDateKey(new Date(due), tz) : null
    const expiry = exp ? localDateKey(new Date(exp), tz) : null
    const shipped = sent.get(poKey(poNumber, clientGstin))
    let orderedUnits = 0, shippedUnits = 0, remainingKg = 0, unsizedUnits = 0
    const lines: OpenPoLine[] = []
    for (const [sku, o] of orderedLinesForPo(d, poNumber)) {
      const out = Math.min(shipped?.get(sku) ?? 0, o.qty)   // same cap as the planner: an over-shipment is not credit
      const left = o.qty - out
      orderedUnits += o.qty; shippedUnits += out
      const kg = o.packSizeGrams ? (left * o.packSizeGrams) / 1000 : null
      if (kg == null) unsizedUnits += left; else remainingKg += kg
      if (left > 0) lines.push({ clientSku: sku, label: o.productLabel, remainingUnits: left, remainingKg: kg == null ? null : Math.round(kg * 10) / 10 })
    }
    const remainingUnits = orderedUnits - shippedUnits
    const planner = plannerStateOf(remainingUnits, target, expiry, today)
    return {
      draftId: String(d._id), poNumber, clientGstin,
      client: shortNames.get(runGstin) || tidyClientName(String(d.get('clientName') ?? '')) || runGstin,
      runLabel: String(d.get('poNumber') ?? poNumber), runStatus: String(d.get('status')),
      receivedOn: localDateKey(new Date(d.get('createdAt') as Date), tz), target, expiry,
      poExpiry: member?.parsedExpiryDate ? localDateKey(new Date(member.parsedExpiryDate), tz) : null,
      orderedUnits, shippedUnits, remainingUnits, remainingKg: Math.round(remainingKg * 10) / 10, unsizedUnits,
      daysLate: target && target < today ? daysBetween(target, today) : null,
      // Marked Will not fulfill in the planner's PO aggregator: openDemand leaves it out, so it is not counted.
      planner, counted: (planner === 'due' || planner === 'late_open'), lines,
      poFileUrl: member?.fileUrl ?? null, poFileRemoved: !!member?.fileRemovedAt,
    }
  })
  return { today, rows: rows.sort((a, b) => (a.target ?? '9999').localeCompare(b.target ?? '9999') || a.poNumber.localeCompare(b.poNumber)) }
}

export interface ClosedPoRow {
  poNumber: string; clientGstin: string; client: string; closedAt: string; note: string | null; closedBy: string | null
  orderedUnits: number; shippedUnits: number; draftId: string | null
}

// POs closed in the last `days`, newest first — where a close made by mistake (by hand or by the old expiry rule) is undone.
export async function recentlyClosedPos(orgId: string, days = 30, now: Date = new Date()): Promise<ClosedPoRow[]> {
  const rows = await PoCloseout.find({ orgId, closedAt: { $gte: new Date(now.getTime() - days * DAY) } })
    .select('poNumber clientGstin clientName closedAt closeNote closedBy orderedUnits dispatchedUnits sourceRunDraftId').sort({ closedAt: -1 }).limit(500).lean() as any[]
  const uids = [...new Set(rows.map(r => r.closedBy).filter((u: string | undefined) => u && u !== 'system'))]
  const [names, shortNames] = await Promise.all([
    uids.length ? User.find({ firebaseUid: { $in: uids } }).select('firebaseUid displayName').lean() : Promise.resolve([]),
    shortNameMap(orgId),
  ])
  const nameOf = new Map((names as any[]).map(u => [u.firebaseUid as string, u.displayName as string]))
  return rows.map(r => ({
    poNumber: r.poNumber, clientGstin: r.clientGstin,
    client: shortNames.get(r.clientGstin) || tidyClientName(r.clientName ?? '') || r.clientGstin,
    closedAt: new Date(r.closedAt).toISOString(), note: r.closeNote ?? null,
    closedBy: r.closedBy === 'system' ? 'MFlow (automatic)' : (r.closedBy ? nameOf.get(r.closedBy) ?? null : null),
    orderedUnits: r.orderedUnits ?? 0, shippedUnits: r.dispatchedUnits ?? 0,
    draftId: r.sourceRunDraftId ? String(r.sourceRunDraftId) : null,
  }))
}


// Close several member POs with one reason — the per-PO primitive (closeMemberPo) in a loop, each one on its own.
// Client cancelled / Duplicate on a PO that has shipped some of it needs the person's choice (services/cancelShipped):
// without `shipped` it is skipped as has_shipments, with what went out and whether Delete is allowed; 'keep' closes it
// (the PO then counts only what shipped); 'delete' voids its dispatches first.
export type CloseSkip =
  | { poNumber: string; clientGstin: string; reason: 'already_closed' | 'not_found' }
  | { poNumber: string; clientGstin: string; reason: 'has_shipments' | 'delete_not_allowed'; check: ShippedCheck }
export async function closePos(orgId: string, uid: string, pos: { poNumber: string; clientGstin: string }[], note: string, now: Date = new Date(),
  opts: { shipped?: 'keep' | 'delete' } = {}) {
  const closed: string[] = [], skipped: CloseSkip[] = []
  const voiding = isVoidReason(note)
  for (const p of pos) {
    if (await isPoClosed(orgId, p.poNumber, p.clientGstin)) { skipped.push({ ...p, reason: 'already_closed' }); continue }
    const draft = await draftForMemberPo(orgId, p.poNumber, p.clientGstin)
    if (!draft) { skipped.push({ ...p, reason: 'not_found' }); continue }
    if (voiding) {
      const check = await shippedCheck(orgId, p.poNumber, p.clientGstin, 'Asia/Kolkata', now)
      if (check.shippedUnits > 0) {
        if (!opts.shipped) { skipped.push({ ...p, reason: 'has_shipments', check }); continue }
        if (opts.shipped === 'delete') {
          if (!check.deleteAllowed) { skipped.push({ ...p, reason: 'delete_not_allowed', check }); continue }
          try { await deleteShipped(orgId, uid, p.poNumber, p.clientGstin, note, 'Asia/Kolkata', now) }
          catch (e) {
            if (e instanceof DeleteRefused) { skipped.push({ ...p, reason: 'delete_not_allowed', check: e.check }); continue }
            throw e
          }
        }
      }
    }
    await closeMemberPo(orgId, String(draft._id), p.poNumber, p.clientGstin, uid, now, note)
    try { await reconcileReceivableCreditForPo(orgId, p.poNumber, p.clientGstin) } catch (e) { console.error('[ar credit] non-fatal:', e) }
    closed.push(p.poNumber)
  }
  return { closed, skipped }
}

// Undo a close: the PO is open again, and its run back to the status it had before it closed (review if unknown).
export async function reopenMemberPo(orgId: string, poNumber: string, clientGstin: string): Promise<'ok' | 'not_closed' | 'not_found'> {
  if (!(await isPoClosed(orgId, poNumber, clientGstin))) return 'not_closed'
  const draft = await draftForMemberPo(orgId, poNumber, clientGstin)
  if (!draft) return 'not_found'
  await PoCloseout.deleteOne({ orgId, poNumber, clientGstin })
  if (['completed', 'expired'].includes(String(draft.get('status')))) {
    await PoDraft.updateOne({ _id: draft._id }, { $set: { status: (draft.get('statusBeforeClose') as string) || 'review' }, $unset: { expiredAt: 1, statusBeforeClose: 1 } })
  }
  try { await reconcileReceivableCreditForPo(orgId, poNumber, clientGstin) } catch (e) { console.error('[ar credit] non-fatal:', e) }
  return 'ok'
}
