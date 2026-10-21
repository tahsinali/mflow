import PoDraft from '../models/PoDraft'
import ProductionJob from '../models/ProductionJob'
import { parseDispatchTarget, isRush } from './poDates'
import { localDateKey } from './attendance'
import { shortNameMap } from './clientShortNames'
import { tidyClientName } from './plannerDemand'
import { rescheduleJobTasks } from './taskEngine'

// PO aggregator (Tahsin 2026-10-21): an ETL step on incoming demand. Blinkit-style clients send many small POs, each
// wanting its own day; moving them onto one or two ship days makes them manageable. A move is a hand-set target date:
// it sticks (targetMoved — the add-to-run and buffering-revision paths leave it alone) and the screens mark it.
// Moving past a PO's expiry is WARNED, never blocked — the client may be extending it in the background.

const OPEN = ['buffering', 'review', 'created'] as ('buffering' | 'review' | 'created')[]

export interface AggregatorPo {
  draftId: string; brand: string; clientGstin: string; poNumbers: string[]; status: string
  target: string; expiry: string | null; units: number
  movedFrom: string | null   // the date the rules set, when it was moved by hand
}

/** The open POs with a target date in [from, to] (local dates), one row per Sales Order (run). */
export async function aggregatorPos(orgId: string, tz: string, from: string, to: string): Promise<AggregatorPo[]> {
  const lo = parseDispatchTarget(from), hi = new Date(parseDispatchTarget(to).getTime() + 24 * 3600_000)
  const [drafts, short] = await Promise.all([
    PoDraft.find({ orgId, status: { $in: OPEN }, dispatchTargetDate: { $gte: new Date(lo.getTime() - 24 * 3600_000), $lt: hi } })
      .select('clientGstin clientName status dispatchTargetDate poExpiryDate poNumber targetMoved sourcePos.poNumber sourcePos.parsedExpiryDate sourcePos.lines.qty lines.qty').lean() as Promise<any[]>,
    shortNameMap(orgId),
  ])
  const day = (d: Date | null | undefined) => (d ? localDateKey(new Date(d), tz) : null)
  return drafts.map(d => {
    const members = (d.sourcePos as any[] | undefined) ?? []
    const expiries = [day(d.poExpiryDate), ...members.map(m => day(m.parsedExpiryDate))].filter((x): x is string => !!x).sort()
    const units = members.length
      ? members.reduce((a, m) => a + ((m.lines as any[]) ?? []).reduce((s, l) => s + (l.qty ?? 0), 0), 0)
      : ((d.lines as any[]) ?? []).reduce((s, l) => s + (l.qty ?? 0), 0)
    return {
      draftId: String(d._id), clientGstin: String(d.clientGstin ?? ''),
      brand: short.get(String(d.clientGstin ?? '')) || tidyClientName(String(d.clientName ?? '')) || String(d.clientGstin ?? ''),
      poNumbers: members.map(m => m.poNumber).filter(Boolean).length ? members.map(m => m.poNumber).filter(Boolean) : [d.poNumber].filter(Boolean),
      status: d.status, target: day(d.dispatchTargetDate)!, expiry: expiries[0] ?? null, units,
      movedFrom: d.targetMoved?.from ? day(d.targetMoved.from) : null,
    }
  }).filter(p => p.target >= from && p.target <= to)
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
