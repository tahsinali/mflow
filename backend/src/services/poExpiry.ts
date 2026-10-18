import { Types } from 'mongoose'
import PoDraft from '../models/PoDraft'
import { subLotKg } from "./subLotKg"
import ProductionJob from '../models/ProductionJob'
import Task from '../models/Task'
import SubLot from '../models/SubLot'
import PackTally from '../models/PackTally'
import ProductConfig from '../models/ProductConfig'
import PoCloseout from '../models/PoCloseout'
import { writeCloseoutsForRun, memberPosFromDraft } from './poCloseout'
import { orderedForPoBySku, dispatchedToPo, draftForMemberPo, closeMemberPo } from './dispatchOps'
import { reconcileReceivableCreditForPo } from './accountEntries'

// 00:00 IST (UTC+5:30) for the IST day containing `now`, as a UTC Date.
export function startOfTodayIST(now: Date = new Date()): Date {
  const OFF = 5.5 * 60 * 60 * 1000
  const ist = new Date(now.getTime() + OFF)
  return new Date(Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate()) - OFF)
}

// 00:00 IST on the 1st of the IST month containing `now`, as a UTC Date (for month-to-date ranges).
export function startOfMonthIST(now: Date = new Date()): Date {
  const OFF = 5.5 * 60 * 60 * 1000
  const ist = new Date(now.getTime() + OFF)
  return new Date(Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), 1) - OFF)
}

// 00:00 IST on the most recent Sunday (start of the current IST week), as a UTC Date. Matches the
// weekly short-id reset, so "this week" means the same window everywhere.
export function startOfWeekIST(now: Date = new Date()): Date {
  const OFF = 5.5 * 60 * 60 * 1000
  const ist = new Date(now.getTime() + OFF)
  return new Date(Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate() - ist.getUTCDay()) - OFF)
}

// Expiry does NOT close a PO. It reports which open POs are past their date — they show as EXPIRED
// in the Sales Order list from the same date — and a person decides what to do about each one:
// extend the date, or close it by hand.
//
// Closing a lapsed PO is a commercial judgement, not a deduction: it freezes a close-out snapshot
// recording the undelivered balance as a gap, which is the business giving up on that balance. The
// date it would fire on is not trustworthy enough to make that call unattended — 98 of the 102
// expired POs here arrived by inbound email, where poExpiryDate is auto-set from an LLM's read of
// the PDF with nobody confirming it (the model calls the parsed value "untrusted" for that reason).
//
// Contrast maybeCompletePo, which DOES close automatically: "every ordered unit was delivered" is
// arithmetic with no judgement in it. This isn't.
export async function sweepExpiredPos(orgId?: string, now: Date = new Date()): Promise<{ expiredPoIds: string[] }> {
  const filter: Record<string, unknown> = {
    status: { $in: ['review', 'created'] },
    poExpiryDate: { $lt: startOfTodayIST(now) },
  }
  if (orgId) filter.orgId = orgId
  const pastDue = await PoDraft.find(filter).select('_id').lean()
  return { expiredPoIds: pastDue.map(p => String(p._id)) }
}

export async function reopenPo(
  orgId: string, poId: string, newExpiryDate: Date, byUid: string, now: Date = new Date(),
): Promise<any> {
  const po = await PoDraft.findOne({ _id: poId, orgId })
  if (!po) throw new Error('not_found')
  if (!['expired', 'completed'].includes(po.get('status') as string)) throw new Error('not_expired')
  if (!(newExpiryDate instanceof Date) || isNaN(newExpiryDate.getTime()) || newExpiryDate < startOfTodayIST(now)) {
    throw new Error('invalid_expiry_date')
  }

  const jobIds = (po.get('createdJobIds') as any[]) ?? []
  const jobs = jobIds.length ? await ProductionJob.find({ _id: { $in: jobIds }, status: 'expired' }) : []
  for (const job of jobs) {
    const prior = job.get('statusBeforeExpiry') as string | undefined
    if (prior) { job.set('status', prior); job.set('statusBeforeExpiry', undefined); await job.save() }
    const tasks = await Task.find({ jobId: job._id, status: 'expired' })
    for (const t of tasks) {
      const tp = t.get('statusBeforeExpiry') as string | undefined
      if (tp) { t.set('status', tp); t.set('statusBeforeExpiry', undefined); await t.save() }
    }
  }
  po.set('poExpiryDate', newExpiryDate)
  po.set('expiredAt', undefined)
  po.set('status', jobIds.length ? 'created' : 'review')
  await po.save()
  // A reopened PO is no longer closed — clear any stale close-out snapshot for its member PO(s).
  await PoCloseout.deleteMany({ orgId, poNumber: { $in: memberPosFromDraft(po).map(m => m.poNumber) } })
  return po
}

// A PO closes when every ITEM on it has been delivered in full — ordered units vs dispatched units,
// per SKU, on every member PO. That is the whole rule; the other way to close one is a manager doing
// it by hand (closeMemberPo).
//
// Jobs are deliberately NOT consulted. This used to close a PO once all its non-cancelled jobs read
// `status: 'dispatched'`, but a job earns that status from refreshJobDispatchState when it ships what
// it PACKED (`total >= packed`) — not what was ordered. So a job that packed 24 of 428 and shipped all
// 24 was "dispatched", and the PO closed itself. That auto-closed 43 live POs short of their ordered
// quantity (PO-117424: ordered 6900, delivered 5054, a ₹118k gap) with nobody deciding to accept the
// short. Measuring delivery against the order directly also drops the cancelled/superseded filtering
// and the makeup bookkeeping — none of which the order cares about.
export async function maybeCompletePo(orgId: string, jobId: string): Promise<void> {
  const po = await PoDraft.findOne({ orgId, createdJobIds: jobId, status: 'created' })
  if (!po) return
  return completeIfDelivered(orgId, po)
}

// Same rule, reached by PO number instead of by job. This is the entry point dispatch uses: a dispatch
// is recorded against the ORDER and its challan lines usually carry no job at all, so there is no job
// to look the PO up by. (Found in dev, not by the suite: the job-keyed entry above meant a job-free
// dispatch delivered every unit and the PO still sat open, because nothing could call it.)
export async function maybeCompletePoByNumber(orgId: string, poNumber: string, clientGstin: string): Promise<void> {
  const po = await draftForMemberPo(orgId, poNumber, clientGstin)
  if (!po || po.get('status') !== 'created') return
  return completeIfDelivered(orgId, po)
}

async function completeIfDelivered(orgId: string, po: any): Promise<void> {

  for (const m of memberPosFromDraft(po)) {
    const ordered = orderedForPoBySku(po, m.poNumber)
    // No ordered lines = nothing to measure fulfilment against (a manual-create draft whose lines
    // haven't been entered yet). Never auto-close those; they close by hand.
    if (!ordered.size) return
    const delivered = await dispatchedToPo(orgId, m.poNumber, m.clientGstin)
    for (const [sku, qty] of ordered) {
      if ((delivered.get(sku) ?? 0) < qty) return   // this item still owes units — PO stays open
    }
  }

  po.set('status', 'completed')
  await po.save()
  try {
    await writeCloseoutsForRun(orgId, String(po._id), 'all_dispatched')
    for (const m of memberPosFromDraft(po)) {
      try { await reconcileReceivableCreditForPo(orgId, m.poNumber, m.clientGstin) } catch (e) { console.error('[ar credit] non-fatal:', e) }
    }
  } catch (e) { console.error('[closeout snapshot write - complete]', e) }
}

type LeftBehindSummary = {
  producedKg: number; strandedPackedUnits: number;
  jobs: Array<{ jobId: string; variety: string | null; statusBeforeExpiry: string | null; haltedTaskCount: number }>
}

const groupBy = <T,>(rows: T[], keyOf: (r: T) => string): Map<string, T[]> => {
  const m = new Map<string, T[]>()
  for (const r of rows) { const k = keyOf(r); const arr = m.get(k); if (arr) arr.push(r); else m.set(k, [r]) }
  return m
}

// Read-only: reusable produced kg (now in the variety pool) + stranded packed units + per-job halt summary,
// for a batch of expired POs at once. Every lookup (jobs/subLots/packTallies/expired-task counts) is a
// single $in query across ALL POs' jobs, not one round-trip per PO per job (the /expired board can list
// hundreds of POs, so per-PO queries meant hundreds of round-trips on every load).
export async function summarizeLeftBehindBatch(orgId: string, pos: any[]): Promise<Map<string, LeftBehindSummary>> {
  const jobIdsByPo = new Map<string, string[]>()
  const allJobIds: string[] = []
  for (const po of pos) {
    const jobIds = ((po.get('createdJobIds') as any[]) ?? []).map(String)
    jobIdsByPo.set(String(po._id), jobIds)
    allJobIds.push(...jobIds)
  }
  const uniqueJobIds = [...new Set(allJobIds)]
  const [jobs, kgConfigs, subs, fills, haltedRows] = await Promise.all([
    ProductionJob.find({ _id: { $in: uniqueJobIds } }),
    ProductConfig.find({ orgId }).select('productKey kgPerDrum'),
    SubLot.find({ jobId: { $in: uniqueJobIds } }).select('jobId drumCount kg'),
    // W4: stranded WIP units come from the fill tally (in-flight jobs) or the merged Pack card
    // tally (new-graph jobs) — prefer fill when present so a mid-transition job isn't double-counted.
    PackTally.find({ jobId: { $in: uniqueJobIds }, taskType: { $in: ['packer_fill_pouches', 'packer_box_and_carton'] } }).select('jobId taskType count'),
    Task.aggregate([
      { $match: { jobId: { $in: uniqueJobIds.map(id => new Types.ObjectId(id)) }, status: 'expired' } },
      { $group: { _id: '$jobId', count: { $sum: 1 } } },
    ]),
  ])
  const kgPerDrum = new Map(kgConfigs.map(c => [c.get('productKey') as string, c.get('kgPerDrum') as number]))
  const jobById = new Map(jobs.map(j => [String(j._id), j]))
  const subsByJob = groupBy(subs, sl => String(sl.get('jobId')))
  const fillsByJob = groupBy(fills, f => String(f.get('jobId')))
  const haltedByJob = new Map(haltedRows.map((r: any) => [String(r._id), r.count as number]))

  const result = new Map<string, LeftBehindSummary>()
  for (const po of pos) {
    const poId = String(po._id)
    let producedKg = 0, strandedPackedUnits = 0
    const jobSummaries: LeftBehindSummary['jobs'] = []
    for (const jid of jobIdsByPo.get(poId) ?? []) {
      const job = jobById.get(jid)
      if (!job) continue
      const variety = (job.get('grainVariety') as string | null) ?? null
      const perDrum = variety ? (kgPerDrum.get(variety) ?? 0) : 0
      const subRows = subsByJob.get(jid) ?? []
      producedKg += subRows.reduce((s, sl) => s + subLotKg(sl.get('kg'), sl.get('drumCount'), perDrum), 0)
      const fillsForJob = fillsByJob.get(jid) ?? []
      const fillRows = fillsForJob.filter(f => (f.get('taskType') as string) === 'packer_fill_pouches')
      const packedRows = fillRows.length ? fillRows : fillsForJob.filter(f => (f.get('taskType') as string) === 'packer_box_and_carton')
      strandedPackedUnits += packedRows.reduce((s, f) => s + (f.get('count') as number), 0)
      jobSummaries.push({
        jobId: jid, variety,
        statusBeforeExpiry: (job.get('statusBeforeExpiry') as string | null) ?? null,
        haltedTaskCount: haltedByJob.get(jid) ?? 0,
      })
    }
    result.set(poId, { producedKg: Math.round(producedKg), strandedPackedUnits, jobs: jobSummaries })
  }
  return result
}


// Close a PO when it lapses (Tahsin 2026-10-18): a PO closes when it is 100% shipped (maybeCompletePo), when someone
// closes it by hand, or here — 2 days after its own expiry date (the slack lets a dispatch entered a day late still
// go on it). Safeguards:
//   - no expiry date: 7 days after our target date instead;
//   - an expiry that cannot be right (before the PO arrived, or over 30 days after it — most are read off emailed
//     PDFs by a model, unconfirmed) is NOT acted on: it is returned as `suspect` for a person to check;
//   - a completed job (made, not dispatched) is left alone; only jobs never finished are cancelled;
//   - extending the expiry (reopenPo) reopens it;
//   - a multi-PO run lapses on its LATEST PO expiry (runExpiry), not the first.
export const EXPIRY_GRACE_DAYS = 2
export const NO_EXPIRY_DAYS = 7
const DAY = 24 * 60 * 60 * 1000
const istDay = (d: Date) => new Date(d.getTime() + 5.5 * 60 * 60 * 1000).toISOString().slice(0, 10)
const addDay = (k: string, n: number) => new Date(Date.parse(`${k}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10)

// The date a run lapses on: the LATEST expiry among its POs (Tahsin 2026-10-18), never earlier than the
// run's own poExpiryDate (a date a person set or extended). A multi-PO run keeps the first PO's expiry as
// its poExpiryDate, and a client extending one of its POs (Hyperpure re-sends) only moves that member's
// date — so reading poExpiryDate alone closed a run while the client still held some of its POs open.
export function runExpiry(d: any): Date | null {
  const get = (k: string) => (typeof d.get === 'function' ? d.get(k) : d[k])
  const dates = [get('poExpiryDate'), ...((get('sourcePos') as any[]) ?? []).map(m => m?.parsedExpiryDate)]
    .filter(Boolean).map((x: any) => new Date(x))
  return dates.length ? new Date(Math.max(...dates.map(x => x.getTime()))) : null
}

// Open POs whose expiry cannot be right (before the PO was entered, or over 30 days after): never closed
// automatically — listed on Incoming demand for a person to fix the date or close them.
export interface PoDateCheck { draftId: string; client: string; poNumbers: string[]; entered: string; target: string | null; expiry: string }
export async function poDatesToCheck(orgId: string): Promise<PoDateCheck[]> {
  const drafts = await PoDraft.find({ orgId, status: { $in: ['review', 'created'] }, $or: [{ poExpiryDate: { $ne: null } }, { 'sourcePos.parsedExpiryDate': { $ne: null } }] })
    .select('clientName createdAt poExpiryDate dispatchTargetDate poNumber sourcePos.poNumber sourcePos.parsedExpiryDate').lean() as any[]
  return drafts.map(d => ({ d, rec: istDay(d.createdAt), exp: istDay(runExpiry(d)!) }))
    .filter(x => x.exp < x.rec || x.exp > addDay(x.rec, 30))
    .map(({ d, rec, exp }) => ({ draftId: String(d._id), client: d.clientName ?? '', poNumbers: d.sourcePos?.length ? d.sourcePos.map((s: any) => s.poNumber) : [d.poNumber].filter(Boolean),
      entered: rec, target: d.dispatchTargetDate ? istDay(d.dispatchTargetDate) : null, expiry: exp }))
    .sort((a, b) => a.entered.localeCompare(b.entered))
}

export async function closeLapsedPos(orgId?: string, now: Date = new Date()): Promise<{ closed: { draftId: string; poNumber: string }[]; suspect: string[] }> {
  const today = istDay(now)
  const drafts = await PoDraft.find({ ...(orgId ? { orgId } : {}), status: { $in: ['review', 'created'] } })
  const closed: { draftId: string; poNumber: string }[] = [], suspect: string[] = []
  for (const d of drafts) {
    const received = istDay(d.get('createdAt') as Date)
    const lapse = runExpiry(d)
    const exp = lapse ? istDay(lapse) : null
    const target = d.get('dispatchTargetDate') ? istDay(d.get('dispatchTargetDate') as Date) : null
    let closeAfter: string | null
    if (exp) {
      if (exp < received || exp > addDay(received, 30)) { suspect.push(String(d._id)); continue }
      closeAfter = addDay(exp, EXPIRY_GRACE_DAYS)
    } else closeAfter = target ? addDay(target, NO_EXPIRY_DAYS) : null
    if (!closeAfter || today <= closeAfter) continue
    const org = String(d.get('orgId'))
    for (const m of memberPosFromDraft(d)) {
      if (await PoCloseout.exists({ orgId: org, poNumber: m.poNumber, clientGstin: m.clientGstin })) continue
      await closeMemberPo(org, String(d._id), m.poNumber, m.clientGstin, 'system', now,
        exp ? `Closed automatically: PO expired ${exp}` : `Closed automatically: no expiry date, ${NO_EXPIRY_DAYS} days past target ${target}`, { keepCompletedJobs: true })
      try { await reconcileReceivableCreditForPo(org, m.poNumber, m.clientGstin) } catch (e) { console.error('[po lapse] ar credit', e) }
      closed.push({ draftId: String(d._id), poNumber: m.poNumber })
    }
  }
  if (closed.length || suspect.length) console.log(`[po lapse] closed ${closed.length} PO(s); ${suspect.length} with an expiry to check`)
  return { closed, suspect }
}
