import { loadVoidPos } from './voidPos'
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
import { loadSkips, skipKey } from './poLineSkip'
import { splitPoOut } from './poSplit'
import { deliveryPlace } from './deliveryPlace'

// PO aggregator (Tahsin 2026-10-21): an ETL step on incoming demand. Blinkit-style clients send many small POs, each
// wanting its own day; moving them onto one or two ship days makes them manageable. A move is a hand-set target date:
// it sticks (targetMoved — the add-to-run and buffering-revision paths leave it alone) and the screens mark it.
// Moving past a PO's expiry is WARNED, never blocked — the client may be extending it in the background.

const OPEN = ['buffering', 'review', 'created'] as ('buffering' | 'review' | 'created')[]

// Every status but discarded: a completed or expired PO stays on its day, coloured by what shipped (Tahsin 2026-11-03).
const SHOWN = [...OPEN, 'completed', 'expired'] as ('buffering' | 'review' | 'created' | 'completed' | 'expired')[]

export interface AggregatorMember {
  poNumber: string; clientGstin: string; ordered: number; shipped: number; closed: boolean; closeNote: string | null
  // Still to ship (0 once closed) and its weight from each line's pack size; units with no pack size are counted apart,
  // never guessed (Tahsin 2026-11-18).
  owed: number; owedKg: number; owedUnsized: number
  // What the aggregator's Total row adds up (Tahsin 2026-11-18): the PO's full ordered quantity — completed, closed and
  // expired POs too, it is incoming demand — except a PO closed as Client cancelled or Duplicate (voided), which counts 0.
  counted: number; countedKg: number; countedUnsized: number; voided: boolean
  place: string | null       // where it delivers, as a short place name (deliveryPlace); null when no rule knows the address
}
export interface AggregatorPo {
  draftId: string; brand: string; clientGstin: string; poNumbers: string[]; status: string
  target: string; expiry: string | null; units: number
  shipped: number            // units dispatched against it (challans), each SKU capped at what was ordered
  members: AggregatorMember[]   // per PO number: ordered, shipped, closed out
  movable: boolean           // still open: only an open PO's ship day can be moved
  closed: boolean            // every PO in it is closed (run completed) — grey when not all shipped (Tahsin 2026-11-04)
  movedFrom: string | null   // the date the rules set, when it was moved by hand
}

/** The POs with a target date in [from, to] (local dates), one row per Sales Order (run), with what has shipped. */
export async function aggregatorPos(orgId: string, tz: string, from: string, to: string): Promise<AggregatorPo[]> {
  const lo = parseDispatchTarget(from), hi = new Date(parseDispatchTarget(to).getTime() + 24 * 3600_000)
  const [all, short] = await Promise.all([
    PoDraft.find({ orgId, status: { $in: SHOWN }, dispatchTargetDate: { $gte: new Date(lo.getTime() - 24 * 3600_000), $lt: hi } })
      .select('clientGstin clientName status dispatchTargetDate poExpiryDate poNumber targetMoved sourcePos.poNumber sourcePos.clientGstin sourcePos.parsedExpiryDate sourcePos.deliveryAddress sourcePos.lines.clientSku sourcePos.lines.qty lines.clientSku lines.qty lines.packSizeGrams'),
    shortNameMap(orgId),
  ])
  const day = (d: Date | null | undefined) => (d ? localDateKey(new Date(d), tz) : null)
  // Cancelled / duplicate POs are SHOWN here (marked voided) but never counted (Tahsin 2026-11-18: "rest all I want to see").
  const voids = await loadVoidPos(orgId)
  const drafts = all.filter(d => { const t = day(d.get('dispatchTargetDate') as Date); return !!t && t >= from && t <= to })
  const memberOf = new Map(drafts.map(d => [String(d._id), memberPosFromDraft(d)]))
  const keys = [...memberOf.values()].flat().map(m => ({ poNumber: m.poNumber, clientGstin: m.clientGstin }))
  const [sent, skips, closed] = await Promise.all([
    dispatchedByPo(orgId, keys),
    loadSkips(orgId, keys),
    keys.length ? PoCloseout.find({ orgId, poNumber: { $in: [...new Set(keys.map(k => k.poNumber))] } }).select('poNumber clientGstin closeNote').lean() : Promise.resolve([] as any[]),
  ])
  const noteOf = new Map((closed as any[]).map(c => [poKey(c.poNumber, c.clientGstin), (c.closeNote as string | null) ?? null]))
  return drafts.map(d => {
    const raw = d.toObject() as any
    const sourcePos = (raw.sourcePos as any[] | undefined) ?? []
    // A PO's own expiry wins over the batch's: a client's extension only moves the PO's (Tahsin 2026-11-06).
    const ownExpiries = sourcePos.map(m => day(m.parsedExpiryDate)).filter((x): x is string => !!x).sort()
    const expiries = ownExpiries.length ? ownExpiries : [day(raw.poExpiryDate)].filter((x): x is string => !!x)
    const members: AggregatorMember[] = (memberOf.get(String(d._id)) ?? []).map(m => {
      const out = sent.get(poKey(m.poNumber, m.clientGstin))
      const k = poKey(m.poNumber, m.clientGstin)
      const isClosed = noteOf.has(k) || raw.status === 'completed' || raw.status === 'expired'
      const voided = voids.has(m.poNumber, m.clientGstin)
      // Cancelled with its shipped part kept: it counts only what shipped (Tahsin 2026-11-18).
      const kept = voids.kept(m.poNumber, m.clientGstin)
      let ordered = 0, shipped = 0, owed = 0, owedKg = 0, owedUnsized = 0, countedUnits = 0, countedKg = 0, countedUnsized = 0
      for (const [sku, o] of orderedLinesForPo(d, m.poNumber)) {
        const went = Math.min(out?.get(sku) ?? 0, o.qty)
        ordered += o.qty; shipped += went
        const left = isClosed || skips.has(skipKey(m.poNumber, m.clientGstin, sku)) ? 0 : o.qty - went
        owed += left
        if (o.packSizeGrams) owedKg += (left * o.packSizeGrams) / 1000; else owedUnsized += left
        const count = voided ? 0 : kept ? Math.min(o.qty, kept.get(sku) ?? 0) : o.qty
        countedUnits += count
        if (o.packSizeGrams) countedKg += (count * o.packSizeGrams) / 1000; else countedUnsized += count
      }
      return { poNumber: m.poNumber, clientGstin: m.clientGstin, ordered, shipped, closed: noteOf.has(k), closeNote: noteOf.get(k) ?? null,
        owed, owedKg: Math.round(owedKg * 10) / 10, owedUnsized,
        counted: countedUnits, countedKg: Math.round(countedKg * 10) / 10, countedUnsized, voided,
        place: deliveryPlace(sourcePos.find(x => x.poNumber === m.poNumber)?.deliveryAddress) }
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
      closed: raw.status === 'completed',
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

export interface MoveResult { moved: number; skipped: string[]; pastExpiry: { draftId: string; poNumbers: string[]; expiry: string; to: string }[]
  split?: { poNumber: string; draftId: string }[]   // POs taken out of an old batch to move alone (undo moves their new draft)
}

/** Move Sales Orders to new ship days ({draftId, date: 'YYYY-MM-DD'}). Moving one back to the date the rules set
 *  clears its moved mark (so Undo leaves no trace). */
// A move names one PO (poNumber + clientGstin): one in an old batch is split out first, so it moves alone (Tahsin
// 2026-11-20). A move by draftId alone (undo, older page) moves the whole Sales Order.
export async function movePoTargets(orgId: string, uid: string, tz: string, moves: { draftId: string; date: string; poNumber?: string; clientGstin?: string }[], now = new Date()): Promise<MoveResult> {
  const out: MoveResult = { moved: 0, skipped: [], pastExpiry: [] }
  const day = (d: Date | null | undefined) => (d ? localDateKey(new Date(d), tz) : null)
  for (const m of moves) {
    let draft = await PoDraft.findOne({ _id: m.draftId, orgId, status: { $in: OPEN } })
    if (!draft) { out.skipped.push(m.draftId); continue }
    if (m.poNumber && m.clientGstin && ((draft.get('sourcePos') as any[]) ?? []).length > 1) {
      try { draft = await splitPoOut(orgId, m.draftId, m.poNumber, m.clientGstin, uid) }
      catch (err) { if ((err as Error).message === 'has_jobs') { out.skipped.push(m.draftId); continue } throw err }
      out.split = [...(out.split ?? []), { poNumber: m.poNumber, draftId: String(draft._id) }]
    }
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
    if (expiry && expiry < m.date) out.pastExpiry.push({ draftId: String(draft._id), poNumbers: members.map(x => x.poNumber).filter(Boolean), expiry, to: m.date })
  }
  return out
}

export interface FoundPo { poNumber: string; brand: string; target: string | null; status: string; voided: boolean }

/** Find POs by number (part of it, any case), newest first, for the aggregator's Find box (Tahsin 2026-11-18): where is
 *  it, so the page can go to its week. Cancelled / duplicate POs are found too, marked voided (they are not demand). */
export async function findPos(orgId: string, tz: string, q: string, limit = 10): Promise<FoundPo[]> {
  const text = q.trim()
  if (text.length < 3) return []
  const re = new RegExp(text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i')
  const [drafts, shortNames] = await Promise.all([
    PoDraft.find({ orgId, status: { $in: SHOWN }, $or: [{ poNumber: re }, { 'sourcePos.poNumber': re }] })
      .select('poNumber clientGstin clientName status dispatchTargetDate sourcePos.poNumber sourcePos.clientGstin').sort({ createdAt: -1 }).limit(50).lean() as Promise<any[]>,
    shortNameMap(orgId),
  ])
  const members = drafts.flatMap(d => memberPosFromDraft({ get: (k: string) => d[k] }).filter(m => re.test(m.poNumber)).map(m => ({ d, m })))
  const v = members.length ? await loadVoidPos(orgId) : null
  const seen = new Set<string>()
  const out: FoundPo[] = []
  for (const { d, m } of members) {
    const k = poKey(m.poNumber, m.clientGstin)
    if (seen.has(k)) continue
    seen.add(k)
    out.push({
      poNumber: m.poNumber, brand: shortNames.get(String(d.clientGstin)) || tidyClientName(String(d.clientName ?? d.clientGstin ?? '')),
      target: d.dispatchTargetDate ? localDateKey(new Date(d.dispatchTargetDate), tz) : null, status: String(d.status), voided: !!v?.has(m.poNumber, m.clientGstin),
    })
    if (out.length >= limit) break
  }
  return out
}
