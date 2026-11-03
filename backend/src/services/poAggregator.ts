import PoDraft from '../models/PoDraft'
import ProductionJob from '../models/ProductionJob'
import { parseDispatchTarget, isRush } from './poDates'
import { localDateKey } from './attendance'
import { shortNameMap } from './clientShortNames'
import { tidyClientName } from './plannerDemand'
import { rescheduleJobTasks } from './taskEngine'
import PoCloseout from '../models/PoCloseout'
import { dispatchedByPo, poKey } from './dispatchOps'
import { memberPosFromDraft } from './poCloseout'
import { orderedLinesForPo } from './poDispatchDetail'

// PO aggregator (Tahsin 2026-10-21): an ETL step on incoming demand. Blinkit-style clients send many small POs, each
// wanting its own day; moving them onto one or two ship days makes them manageable. A move is a hand-set target date:
// it sticks (targetMoved — the add-to-run and buffering-revision paths leave it alone) and the screens mark it.
// Moving past a PO's expiry is WARNED, never blocked — the client may be extending it in the background.

const OPEN = ['buffering', 'review', 'created'] as ('buffering' | 'review' | 'created')[]

// Every status but discarded: a completed or expired PO stays on its day, coloured by what shipped (Tahsin 2026-11-03).
const SHOWN = [...OPEN, 'completed', 'expired'] as ('buffering' | 'review' | 'created' | 'completed' | 'expired')[]

export interface AggregatorMember { poNumber: string; ordered: number; shipped: number; closed: boolean }
export interface AggregatorPo {
  draftId: string; brand: string; clientGstin: string; poNumbers: string[]; status: string
  target: string; expiry: string | null; units: number
  shipped: number            // units dispatched against it (challans), each SKU capped at what was ordered
  members: AggregatorMember[]   // per PO number: ordered, shipped, closed out
  movable: boolean           // still open: only an open PO's ship day can be moved
  wontFulfill: boolean       // marked Will not fulfill: grey in the planner, never planned
  movedFrom: string | null   // the date the rules set, when it was moved by hand
}

/** The POs with a target date in [from, to] (local dates), one row per Sales Order (run), with what has shipped. */
export async function aggregatorPos(orgId: string, tz: string, from: string, to: string): Promise<AggregatorPo[]> {
  const lo = parseDispatchTarget(from), hi = new Date(parseDispatchTarget(to).getTime() + 24 * 3600_000)
  const [all, short] = await Promise.all([
    PoDraft.find({ orgId, status: { $in: SHOWN }, dispatchTargetDate: { $gte: new Date(lo.getTime() - 24 * 3600_000), $lt: hi } })
      .select('wontFulfill clientGstin clientName status dispatchTargetDate poExpiryDate poNumber targetMoved sourcePos.poNumber sourcePos.clientGstin sourcePos.parsedExpiryDate sourcePos.lines.clientSku sourcePos.lines.qty lines.clientSku lines.qty'),
    shortNameMap(orgId),
  ])
  const day = (d: Date | null | undefined) => (d ? localDateKey(new Date(d), tz) : null)
  const drafts = all.filter(d => { const t = day(d.get('dispatchTargetDate') as Date); return !!t && t >= from && t <= to })
  const memberOf = new Map(drafts.map(d => [String(d._id), memberPosFromDraft(d)]))
  const keys = [...memberOf.values()].flat().map(m => ({ poNumber: m.poNumber, clientGstin: m.clientGstin }))
  const [sent, closed] = await Promise.all([
    dispatchedByPo(orgId, keys),
    keys.length ? PoCloseout.find({ orgId, poNumber: { $in: [...new Set(keys.map(k => k.poNumber))] } }).select('poNumber clientGstin').lean() : Promise.resolve([] as any[]),
  ])
  const closedKeys = new Set((closed as any[]).map(c => poKey(c.poNumber, c.clientGstin)))
  return drafts.map(d => {
    const raw = d.toObject() as any
    const sourcePos = (raw.sourcePos as any[] | undefined) ?? []
    const expiries = [day(raw.poExpiryDate), ...sourcePos.map(m => day(m.parsedExpiryDate))].filter((x): x is string => !!x).sort()
    const members: AggregatorMember[] = (memberOf.get(String(d._id)) ?? []).map(m => {
      const out = sent.get(poKey(m.poNumber, m.clientGstin))
      let ordered = 0, shipped = 0
      for (const [sku, o] of orderedLinesForPo(d, m.poNumber)) { ordered += o.qty; shipped += Math.min(out?.get(sku) ?? 0, o.qty) }
      return { poNumber: m.poNumber, ordered, shipped, closed: closedKeys.has(poKey(m.poNumber, m.clientGstin)) }
    })
    const units = sourcePos.length
      ? sourcePos.reduce((a, m) => a + ((m.lines as any[]) ?? []).reduce((s, l) => s + (l.qty ?? 0), 0), 0)
      : ((raw.lines as any[]) ?? []).reduce((s, l) => s + (l.qty ?? 0), 0)
    return {
      draftId: String(d._id), clientGstin: String(raw.clientGstin ?? ''),
      brand: short.get(String(raw.clientGstin ?? '')) || tidyClientName(String(raw.clientName ?? '')) || String(raw.clientGstin ?? ''),
      poNumbers: sourcePos.map(m => m.poNumber).filter(Boolean).length ? sourcePos.map(m => m.poNumber).filter(Boolean) : [raw.poNumber].filter(Boolean),
      status: raw.status, target: day(raw.dispatchTargetDate)!, expiry: expiries[0] ?? null, units,
      shipped: members.reduce((a, m) => a + m.shipped, 0), members,
      movable: (OPEN as string[]).includes(raw.status),
      wontFulfill: !!raw.wontFulfill,
      movedFrom: raw.targetMoved?.from ? day(raw.targetMoved.from) : null,
    }
  })
}

/** A changed target date reaches the run's live jobs: their deadline, priority and task schedule (as the PO screen's
 *  date edit does). Finished / cancelled jobs are left be. */
export async function propagateDispatchDate(orgId: string, draft: any): Promise<void> {
  if (draft.get('status') !== 'created') return
  const deadline = draft.get('dispatchTargetDate') as Date
  const rush = draft.get('rush') === true
  for (const jid of ((draft.get('createdJobIds') as any[]) ?? []).filter(Boolean)) {
    const job = await ProductionJob.findOne({ _id: jid, orgId })
    if (!job || ['dispatched', 'cancelled', 'completed'].includes(job.get('status') as string)) continue
    job.set('deliveryDeadline', deadline)
    job.set('priority', rush ? 'urgent' : 'normal')
    await job.save()
    try { await rescheduleJobTasks(String(job._id), orgId) } catch (e) { console.error('[po aggregator] reschedule non-fatal:', e) }
  }
}

export interface MoveResult { moved: number; skipped: string[]; pastExpiry: { draftId: string; poNumbers: string[]; expiry: string; to: string }[] }

/** Move Sales Orders to new ship days ({draftId, date: 'YYYY-MM-DD'}). Moving one back to the date the rules set
 *  clears its moved mark (so Undo leaves no trace). */
export async function movePoTargets(orgId: string, uid: string, tz: string, moves: { draftId: string; date: string }[], now = new Date()): Promise<MoveResult> {
  const out: MoveResult = { moved: 0, skipped: [], pastExpiry: [] }
  const day = (d: Date | null | undefined) => (d ? localDateKey(new Date(d), tz) : null)
  for (const m of moves) {
    const draft = await PoDraft.findOne({ _id: m.draftId, orgId, status: { $in: OPEN } })
    if (!draft) { out.skipped.push(m.draftId); continue }
    const old = draft.get('dispatchTargetDate') as Date | null
    if (day(old) === m.date) continue
    const ruleDate = (draft.get('targetMoved')?.from as Date | undefined) ?? old
    const next = parseDispatchTarget(m.date)
    draft.set('dispatchTargetDate', next)
    draft.set('rush', isRush(next, now))
    draft.set('targetMoved', ruleDate && day(ruleDate) === m.date ? undefined : { from: ruleDate, at: now, by: uid })
    await draft.save()
    await propagateDispatchDate(orgId, draft)
    out.moved++
    const members = ((draft.get('sourcePos') as any[]) ?? [])
    const expiry = [day(draft.get('poExpiryDate') as Date), ...members.map(x => day(x.parsedExpiryDate))].filter((x): x is string => !!x).sort()[0]
    if (expiry && expiry < m.date) out.pastExpiry.push({ draftId: m.draftId, poNumbers: members.map(x => x.poNumber).filter(Boolean), expiry, to: m.date })
  }
  return out
}

/** Mark Sales Orders "Will not fulfill" (on) or clear the mark. Open ones only: a completed or expired order is past
 *  planning anyway. Returns how many changed. */
export async function setWontFulfill(orgId: string, uid: string, draftIds: string[], on: boolean, now = new Date()): Promise<number> {
  const r = await PoDraft.updateMany({ orgId, _id: { $in: draftIds }, status: { $in: OPEN } },
    on ? { $set: { wontFulfill: { at: now, by: uid } } } : { $unset: { wontFulfill: 1 } })
  return r.modifiedCount
}
