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
import { orderedForPoBySku, dispatchedToPo } from './dispatchOps'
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

// A PO closes on its own expiry date. Past that date it is no longer a live order: it moves to
// `expired` and gets its close-out snapshot, which freezes what was ordered against what actually
// shipped (the snapshot records the gap rather than pretending the order was met). The /po/expired
// board is where those get reopened with a new date or written off.
//
// A PO with NO expiry date is never touched — nothing says when it lapsed, so it stays open until
// someone closes it by hand. (MongoDB brackets comparisons by type, so `$lt: <Date>` matches only real
// dates; a null or missing poExpiryDate cannot satisfy it.)
//
// Jobs and tasks are deliberately left alone. Expiry is a statement about the ORDER, and closing one
// is not a reason to go reach into production.
export async function sweepExpiredPos(orgId?: string, now: Date = new Date()): Promise<{ expiredPoIds: string[] }> {
  const filter: Record<string, unknown> = {
    status: { $in: ['review', 'created'] },
    poExpiryDate: { $lt: startOfTodayIST(now) },
  }
  if (orgId) filter.orgId = orgId
  const pastDue = await PoDraft.find(filter).select('_id orgId')

  const expired: string[] = []
  for (const po of pastDue) {
    const org = String(po.get('orgId'))
    try {
      // Snapshot first: if this throws, the PO stays open rather than closing with no record of what
      // it was owed.
      await writeCloseoutsForRun(org, String(po._id), 'expired', now)
      po.set({ status: 'expired', expiredAt: now })
      await po.save()
      expired.push(String(po._id))
    } catch (e) { console.error('[po expiry close]', String(po._id), e) }
  }
  return { expiredPoIds: expired }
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
