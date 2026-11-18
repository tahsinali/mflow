import { withoutVoid } from './voidPos'
import PoDraft from '../models/PoDraft'
import ProductionJob from '../models/ProductionJob'
import Task from '../models/Task'
import PackTally from '../models/PackTally'
import MillRun from '../models/MillRun'
import SubLot from '../models/SubLot'
import ClientSkuMapping from '../models/ClientSkuMapping'
import { soCode } from './productionProgress'
import { classifyTask, classifyPoRisk, type RiskLevel, type TaskLite } from './poMonitor'

// The Tracer (renamed from "Sales Order Progress") drills SO → PO → Job → Task. It reuses the same
// SO = PoDraft model the monitor uses, adds the Daily-Review soCode label + dispatch date, and — the
// point of the view — surfaces per-task progress: how many units have been batch-coded/filled/etc.
// so far, and how many kg milled/sieved, computed live from PackTally / MillRun / SubLot (the same
// sources the floor task card and completion rollups use), so an in-progress task shows "241/510".

// Completed runs are kept only while recent, so the SO picker doesn't grow without bound as history
// piles up. Active (`created`) runs are naturally limited by WIP; completed ones accumulate forever.
const COMPLETED_WINDOW_DAYS = 30

// pack stage taskType → past-tense verb for the per-task detail line.
const PACK_VERB: Record<string, string> = {
  packer_code_all_pouches: 'batch-coded',
  packer_apply_labels: 'labelled',
  packer_fill_pouches: 'filled',
  packer_seal_pouches: 'sealed',
  packer_box_and_carton: 'packed',
}

export interface TracerTask {
  taskType: string
  sequence: number
  status: string            // locked | ready | in_progress | done | blocked | expired
  dueDate: string | null
  assignedToName: string | null
  flag: 'overdue' | 'at_risk' | 'on_track'
  detail: string | null     // e.g. "241 / 510 units batch-coded", "820 kg milled"
}
export interface TracerJob {
  jobId: string
  shortId: string | null
  skuLabel: string | null
  variety: string | null
  product: string | null
  packSizeGrams: number | null
  status: string            // job status (incl qc_hold)
  holdReason: string | null
  targetUnits: number | null
  packedUnits: number | null
  shortfallUnits: number | null
  hasRemainder: boolean
  isMakeup: boolean
  poNumbers: string[]       // member POs this job serves (from sourceAllocations)
  tasks: TracerTask[]
}
export interface TracerSO {
  _id: string
  soCode: string
  clientName: string
  dispatchTargetDate: string | null
  status: string            // PoDraft status
  poNumbers: string[]
  riskLevel: RiskLevel
  jobs: TracerJob[]
}

const num = (v: unknown): number => { const x = Number(v); return Number.isFinite(x) ? x : 0 }
const jobPos = (nums: (string | null | undefined)[]) => [...new Set(nums.filter(Boolean) as string[])]

// Per-task progress line. Pack stages read the live tallied units (Σ PackTally.count), milling/sieving
// the live kg (Σ MillRun.hopperLoads.kg / Σ SubLot.kg) — the same aggregations the floor uses. Returns
// null for pull-based steps (QC, inspection, dispatch) and for pack steps with nothing tallied yet.
function taskDetail(
  taskType: string, status: string, job: any,
  tallies: Map<string, number>, milledKg: number, sievedKg: number,
): string | null {
  const verb = PACK_VERB[taskType]
  if (verb) {
    const done = tallies.get(taskType) ?? 0
    if (done <= 0 && status !== 'done') return null
    const target = job.get('targetUnits') as number | null
    const base = target != null
      ? `${done.toLocaleString('en-IN')} / ${target.toLocaleString('en-IN')} units ${verb}`
      : `${done.toLocaleString('en-IN')} units ${verb}`
    if (taskType === 'packer_box_and_carton') {
      const c = num(job.get('cartonCount'))
      if (c > 0) return `${base} · ${c.toLocaleString('en-IN')} carton${c === 1 ? '' : 's'}`
    }
    return base
  }
  if (taskType === 'miller_milling') {
    const kg = milledKg > 0 ? milledKg : num(job.get('milledTotalKg'))
    return kg > 0 ? `${Math.round(kg).toLocaleString('en-IN')} kg milled` : null
  }
  if (taskType === 'siever_sieve_run') {
    return sievedKg > 0 ? `${Math.round(sievedKg).toLocaleString('en-IN')} kg sieved` : null
  }
  return null
}

export async function buildTracerRows(orgId: string, now: Date = new Date()): Promise<TracerSO[]> {
  // Active runs + RECENT completed history — enough to trace an order end-to-end without the picker
  // growing forever. Review/discarded/expired drafts have no live production worth tracing; completed
  // runs are kept only if dispatched within the last COMPLETED_WINDOW_DAYS (older history drops off).
  const completedCutoff = new Date(now.getTime() - COMPLETED_WINDOW_DAYS * 86_400_000)
  const sos = await PoDraft.find({
    orgId,
    $or: [
      { status: 'created' },
      { status: 'completed', dispatchTargetDate: { $gte: completedCutoff } },
    ],
  }).then(r => withoutVoid(orgId, r))

  // One pass to collect every job across every SO, so the per-task aggregations are 3 batched queries
  // (PackTally / MillRun / SubLot) rather than N×jobs round-trips.
  const allJobIds = [...new Set(sos.flatMap(so => ((so.get('createdJobIds') as any[]) ?? []).map(String)))]
  const jobs = allJobIds.length
    ? await ProductionJob.find({ _id: { $in: allJobIds } })
        .select('grainVariety status shortId targetUnits packedUnits shortfallUnits cartonCount milledTotalKg ' +
          'remainderJobId parentJobId dispatchState clientSku product packSizeGrams poNumber sourceAllocations holdReason')
    : []
  const jobById = new Map<string, any>(jobs.map(j => [String(j._id), j]))
  const jobObjIds = jobs.map(j => j._id)

  // SKU short labels (e.g. "NOICE Sharbati"), preferred over the bare grain variety.
  const skus = [...new Set(jobs.map(j => j.get('clientSku') as string).filter(Boolean))]
  const skuMaps = skus.length
    ? await ClientSkuMapping.find({ orgId, clientSku: { $in: skus } }).select('clientSku shortLabel')
    : []
  const labelBySku = new Map<string, string>()
  for (const m of skuMaps) { const s = m.get('shortLabel'); if (s) labelBySku.set(m.get('clientSku') as string, s as string) }

  // Tasks for every job in one query, grouped by job.
  const tasks = jobObjIds.length
    ? await Task.find({ orgId, jobId: { $in: jobObjIds } })
        .select('jobId taskType status sequence dueDate assignedToName')
    : []
  const tasksByJob = new Map<string, any[]>()
  for (const t of tasks) {
    const k = String(t.get('jobId'))
    ;(tasksByJob.get(k) ?? tasksByJob.set(k, []).get(k)!).push(t)
  }

  // Live progress aggregations (all keyed by job).
  const packAgg = jobObjIds.length
    ? await PackTally.aggregate<{ _id: { jobId: any; taskType: string }; units: number }>([
        { $match: { orgId, jobId: { $in: jobObjIds } } },
        { $group: { _id: { jobId: '$jobId', taskType: '$taskType' }, units: { $sum: '$count' } } },
      ])
    : []
  const talliesByJob = new Map<string, Map<string, number>>()
  for (const r of packAgg) {
    const k = String(r._id.jobId)
    const m = talliesByJob.get(k) ?? talliesByJob.set(k, new Map()).get(k)!
    m.set(r._id.taskType, num(r.units))
  }
  const millAgg = jobObjIds.length
    ? await MillRun.aggregate<{ _id: any; kg: number }>([
        { $match: { orgId, jobId: { $in: jobObjIds } } },
        { $unwind: '$hopperLoads' },
        { $group: { _id: '$jobId', kg: { $sum: '$hopperLoads.kg' } } },
      ])
    : []
  const milledByJob = new Map<string, number>(millAgg.map(r => [String(r._id), num(r.kg)]))
  const sieveAgg = jobObjIds.length
    ? await SubLot.aggregate<{ _id: any; kg: number }>([
        { $match: { orgId, jobId: { $in: jobObjIds } } },
        { $group: { _id: '$jobId', kg: { $sum: '$kg' } } },
      ])
    : []
  const sievedByJob = new Map<string, number>(sieveAgg.map(r => [String(r._id), num(r.kg)]))

  const rows: TracerSO[] = []
  for (const so of sos) {
    const jobIds = ((so.get('createdJobIds') as any[]) ?? []).map(String)
    const soJobs = jobIds.map(id => jobById.get(id)).filter(Boolean)
    // Skip a dead run: a created SO whose jobs were ALL cancelled isn't live production (matches monitor).
    if (jobIds.length > 0 && soJobs.length > 0 && soJobs.every(j => j.get('status') === 'cancelled')) continue

    // SO-level PO numbers: the run's member POs (sourcePos), else the single primary number.
    const sourcePos = (so.get('sourcePos') as any[]) ?? []
    const soPoNumbers = sourcePos.length
      ? jobPos(sourcePos.map(sp => sp?.poNumber))
      : jobPos([so.get('poNumber')])

    const allTasks: TaskLite[] = []
    const jobsOut: TracerJob[] = soJobs.map(job => {
      const jid = String(job._id)
      const jt = (tasksByJob.get(jid) ?? []).sort(
        (a, b) => (num(a.get('sequence'))) - (num(b.get('sequence'))),
      )
      const tallies = talliesByJob.get(jid) ?? new Map<string, number>()
      const milledKg = milledByJob.get(jid) ?? 0
      const sievedKg = sievedByJob.get(jid) ?? 0
      const allocPos = jobPos(((job.get('sourceAllocations') as any[]) ?? []).map(a => a?.poNumber))
      for (const t of jt) allTasks.push({ status: t.get('status'), dueDate: t.get('dueDate') })
      return {
        jobId: jid,
        shortId: (job.get('shortId') as string | null) ?? null,
        skuLabel: labelBySku.get(job.get('clientSku') as string) ?? (job.get('product') as string | null) ?? null,
        variety: (job.get('grainVariety') as string | null) ?? null,
        product: (job.get('product') as string | null) ?? null,
        packSizeGrams: (job.get('packSizeGrams') as number | null) ?? null,
        status: job.get('status'),
        holdReason: (job.get('holdReason') as string | null) ?? null,
        targetUnits: (job.get('targetUnits') as number | null) ?? null,
        packedUnits: (job.get('packedUnits') as number | null) ?? null,
        shortfallUnits: (job.get('shortfallUnits') as number | null) ?? null,
        hasRemainder: !!job.get('remainderJobId'),
        isMakeup: !!job.get('parentJobId'),
        poNumbers: allocPos.length ? allocPos : (job.get('poNumber') ? [job.get('poNumber') as string] : soPoNumbers),
        tasks: jt.map(t => ({
          taskType: t.get('taskType'),
          sequence: num(t.get('sequence')),
          status: t.get('status'),
          dueDate: (t.get('dueDate') as Date) ? new Date(t.get('dueDate')).toISOString() : null,
          assignedToName: (t.get('assignedToName') as string | null) ?? null,
          flag: classifyTask({ status: t.get('status'), dueDate: t.get('dueDate') }, now),
          detail: taskDetail(t.get('taskType'), t.get('status'), job, tallies, milledKg, sievedKg),
        })),
      }
    })

    const dd = (so.get('dispatchTargetDate') as Date | null) ?? null
    rows.push({
      _id: String(so._id),
      soCode: soCode((so.get('clientName') as string) ?? '', dd ?? now),
      clientName: (so.get('clientName') as string | null) ?? '',
      dispatchTargetDate: dd ? dd.toISOString() : null,
      status: so.get('status'),
      poNumbers: soPoNumbers,
      riskLevel: classifyPoRisk(allTasks, now, {
        dispatchTargetDate: dd,
        jobs: soJobs.map(j => ({
          status: j.get('status'), packedUnits: j.get('packedUnits'), shortfallUnits: j.get('shortfallUnits'),
          remainderJobId: j.get('remainderJobId'), dispatchState: j.get('dispatchState'),
        })),
      }),
      jobs: jobsOut,
    })
  }

  // Soonest dispatch first, then most-at-risk — mirrors the monitor's scan order. Undated last.
  const order: Record<RiskLevel, number> = { behind: 0, at_risk: 1, on_track: 2 }
  return rows.sort((x, y) => {
    const dx = x.dispatchTargetDate ? new Date(x.dispatchTargetDate).getTime() : Infinity
    const dy = y.dispatchTargetDate ? new Date(y.dispatchTargetDate).getTime() : Infinity
    if (dx !== dy) return dx - dy
    return order[x.riskLevel] - order[y.riskLevel]
  })
}
