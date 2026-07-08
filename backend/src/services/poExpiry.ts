import PoDraft from '../models/PoDraft'
import { subLotKg } from "./subLotKg"
import ProductionJob from '../models/ProductionJob'
import Task from '../models/Task'
import SubLot from '../models/SubLot'
import PackTally from '../models/PackTally'
import ProductConfig from '../models/ProductConfig'
import PoCloseout from '../models/PoCloseout'
import { writeCloseoutsForRun, memberPosFromDraft } from './poCloseout'

const HALTABLE_JOB = ['pending', 'in_progress', 'qc_hold']
const HALTABLE_TASK = ['locked', 'ready', 'in_progress', 'blocked']
const UNFINISHED_JOB = ['pending', 'in_progress', 'qc_hold']

// 00:00 IST (UTC+5:30) for the IST day containing `now`, as a UTC Date.
export function startOfTodayIST(now: Date = new Date()): Date {
  const OFF = 5.5 * 60 * 60 * 1000
  const ist = new Date(now.getTime() + OFF)
  return new Date(Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate()) - OFF)
}

export async function sweepExpiredPos(orgId?: string, now: Date = new Date()): Promise<{ expiredPoIds: string[] }> {
  const filter: Record<string, unknown> = {
    status: { $in: ['review', 'created'] },
    poExpiryDate: { $lt: startOfTodayIST(now) },
  }
  if (orgId) filter.orgId = orgId
  const candidates = await PoDraft.find(filter)

  const expiredPoIds: string[] = []
  for (const po of candidates) {
    const jobIds = (po.get('createdJobIds') as any[]) ?? []
    const jobs = jobIds.length ? await ProductionJob.find({ _id: { $in: jobIds } }) : []
    if (jobs.length > 0 && !jobs.some(j => UNFINISHED_JOB.includes(j.get('status') as string))) continue

    for (const job of jobs) {
      if (HALTABLE_JOB.includes(job.get('status') as string)) {
        job.set('statusBeforeExpiry', job.get('status'))
        job.set('status', 'expired')
        await job.save()
        // Mongoose 9.7 requires updatePipeline:true to accept an aggregation-pipeline update
        await Task.updateMany(
          { jobId: job._id, status: { $in: HALTABLE_TASK } } as any,
          [{ $set: { statusBeforeExpiry: '$status', status: 'expired' } }] as any,
          { updatePipeline: true },
        )
      }
    }
    const upd = await PoDraft.updateOne(
      { _id: po._id, status: { $in: ['review', 'created'] } },
      { $set: { status: 'expired', expiredAt: now } },
    )
    if (upd.modifiedCount) {
      expiredPoIds.push(String(po._id))
      try {
        await writeCloseoutsForRun(po.get('orgId') as string, String(po._id), 'expired', now)
      } catch (e) { console.error('[closeout snapshot write - sweep]', e) }
    }
  }
  return { expiredPoIds }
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

// When all non-cancelled jobs of a (created) PO are dispatched, flip it to completed + snapshot.
export async function maybeCompletePo(orgId: string, jobId: string): Promise<void> {
  const po = await PoDraft.findOne({ orgId, createdJobIds: jobId, status: 'created' })
  if (!po) return
  const jobs = await ProductionJob.find({ _id: { $in: po.get('createdJobIds') as any[] } }).select('status')
  const active = jobs.filter(j => j.get('status') !== 'cancelled')
  if (active.length > 0 && active.every(j => j.get('status') === 'dispatched')) {
    po.set('status', 'completed')
    await po.save()
    try {
      await writeCloseoutsForRun(orgId, String(po._id), 'all_dispatched')
    } catch (e) { console.error('[closeout snapshot write - complete]', e) }
  }
}

// Read-only: reusable produced kg (now in the variety pool) + stranded packed units + per-job halt summary.
export async function summarizeLeftBehind(orgId: string, po: any): Promise<{
  producedKg: number; strandedPackedUnits: number;
  jobs: Array<{ jobId: string; variety: string | null; statusBeforeExpiry: string | null; haltedTaskCount: number }>
}> {
  const jobIds = (po.get('createdJobIds') as any[]) ?? []
  const [jobs, kgConfigs] = await Promise.all([
    ProductionJob.find({ _id: { $in: jobIds } }),
    ProductConfig.find({ orgId }).select('productKey kgPerDrum'),
  ])
  const kgPerDrum = new Map(kgConfigs.map(c => [c.get('productKey') as string, c.get('kgPerDrum') as number]))
  let producedKg = 0, strandedPackedUnits = 0
  const jobSummaries = []
  for (const job of jobs) {
    const variety = (job.get('grainVariety') as string | null) ?? null
    const [subs, fills, haltedTaskCount] = await Promise.all([
      SubLot.find({ jobId: job._id }).select('drumCount kg'),
      // W4: stranded WIP units come from the fill tally (in-flight jobs) or the merged Pack card
      // tally (new-graph jobs) — prefer fill when present so a mid-transition job isn't double-counted.
      PackTally.find({ jobId: job._id, taskType: { $in: ['packer_fill_pouches', 'packer_box_and_carton'] } }).select('taskType count'),
      Task.countDocuments({ jobId: job._id, status: 'expired' }),
    ])
    const perDrum = variety ? (kgPerDrum.get(variety) ?? 0) : 0
    producedKg += subs.reduce((s, sl) => s + subLotKg(sl.get('kg'), sl.get('drumCount'), perDrum), 0)
    const fillRows = fills.filter(f => (f.get('taskType') as string) === 'packer_fill_pouches')
    const packedRows = fillRows.length ? fillRows : fills.filter(f => (f.get('taskType') as string) === 'packer_box_and_carton')
    strandedPackedUnits += packedRows.reduce((s, f) => s + (f.get('count') as number), 0)
    jobSummaries.push({
      jobId: String(job._id), variety,
      statusBeforeExpiry: (job.get('statusBeforeExpiry') as string | null) ?? null,
      haltedTaskCount,
    })
  }
  return { producedKg: Math.round(producedKg), strandedPackedUnits, jobs: jobSummaries }
}
