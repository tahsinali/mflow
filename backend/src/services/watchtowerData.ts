// backend/src/services/watchtowerData.ts
import Task from '../models/Task'
import ProductionJob from '../models/ProductionJob'
import Organization from '../models/Organization'
import { workflowFor, ProductionMode, TaskTemplate } from '../workflows/flour'
import {
  assessJob, constraintStage, staleTasks,
  type JobInput, type TaskInput, type JobAssessment, type ConstraintInfo, type StaleTask, type AttentionState,
} from './watchtower'
import { emitFlag } from './flags'
import SystemFlag from '../models/SystemFlag'
import { startOfIstDay } from './fgValueReport'

export interface WatchTowerPayload {
  threats: JobAssessment[]
  constraint: ConstraintInfo | null
  stale: StaleTask[]
  generatedAt: string
}

// Open jobs the manager still has to deliver. Terminal states are excluded.
const OPEN_JOB_STATUSES = ['pending', 'in_progress', 'qc_hold'] as const

function stageMap(mode: ProductionMode): Map<string, string> {
  const tpl: TaskTemplate[] = workflowFor(mode)
  return new Map(tpl.map(t => [t.taskType, t.stage]))
}

export async function buildWatchTower(orgId: string, now: Date = new Date()): Promise<WatchTowerPayload> {
  const jobs = await ProductionJob.find({
    orgId,
    status: { $in: OPEN_JOB_STATUSES },
    millingOnly: { $ne: true },
  }).select('poNumber clientName deliveryDeadline grainVariety packSizeGrams status productionMode outsourced')

  const jobInputs: JobInput[] = []
  for (const job of jobs) {
    if (!job.deliveryDeadline) continue
    const mode: ProductionMode =
      (job.productionMode as ProductionMode) ?? (job.outsourced ? 'outsourced' : 'in_house')
    const sm = stageMap(mode)
    const ts = await Task.find({ jobId: job._id })
      .select('taskType status roleRequired assignedToName dueDate readyAt startedAt completedAt expectedMinutes')
    const tasks: TaskInput[] = ts.map(t => ({
      taskType: t.taskType,
      stage: sm.get(t.taskType) ?? 'packing',
      status: t.status,
      roleRequired: t.roleRequired,
      assignedToName: t.assignedToName ?? null,
      dueDate: t.dueDate ?? null,
      readyAt: t.readyAt ?? null,
      startedAt: t.startedAt ?? null,
      completedAt: t.completedAt ?? null,
      expectedMinutes: t.expectedMinutes ?? null,
    }))
    jobInputs.push({
      jobId: String(job._id),
      poNumber: job.poNumber ?? null,
      clientName: job.clientName ?? null,
      deliveryDeadline: job.deliveryDeadline,
      grainVariety: job.grainVariety ?? null,
      packSizeGrams: (job.get('packSizeGrams') as number | undefined) ?? null,
      status: job.status,
      tasks,
    })
  }

  const attnRank: Record<AttentionState, number> = { slow: 0, idle: 1, ok: 2 }
  const threats = jobInputs
    .map(j => assessJob(j, now))
    .sort((x, y) => attnRank[x.attentionState] - attnRank[y.attentionState] || (y.sitting?.minutes ?? 0) - (x.sitting?.minutes ?? 0))

  return {
    threats,
    constraint: constraintStage(jobInputs, now),
    stale: staleTasks(jobInputs, now),
    generatedAt: now.toISOString(),
  }
}

// Proactive sweep. Currently the only board flag it raises is dispatch_overdue (a job due today
// that's past the 1 PM IST cutoff without a challan). The old watchtower_stale / idle_job flags were
// removed — they were board noise; the Watch Tower dashboard still surfaces stale tasks and idle jobs
// live (buildWatchTower's `stale` + `threats`) for a manager who chooses to look.
export async function sweepWatchTower(orgId: string, now: Date = new Date()): Promise<{ dispatchFlagged: number }> {
  const dispatchFlagged = await sweepDispatchOverdue(orgId, now)
  return { dispatchFlagged }
}

// Nice-to-have: a job whose dispatch day is TODAY (IST), it's past 1:00 PM IST, and the challan isn't
// done (dispatchState !== 'dispatched') → one manager flag per job. Idempotent via an open-flag guard.
export async function sweepDispatchOverdue(orgId: string, now: Date): Promise<number> {
  // Auto-resolve any open dispatch-overdue flag whose job has since dispatched (or vanished) — runs
  // BEFORE the 1 PM cutoff so a morning dispatch clears yesterday/today's flag right away.
  const openDispatch = await SystemFlag.find({ orgId, type: 'dispatch_overdue', status: 'open' }).select('payload')
  for (const f of openDispatch) {
    const jid = (f.get('payload') as { jobId?: string })?.jobId
    if (!jid) continue
    const job = await ProductionJob.findOne({ _id: jid, orgId }).select('dispatchState')
    if (!job || job.get('dispatchState') === 'dispatched') {
      await SystemFlag.findByIdAndUpdate(f._id, { $set: { status: 'resolved', resolvedBy: 'system', resolvedAt: now } })
    }
  }

  const startToday = startOfIstDay(now).getTime()
  const onePmIst = startToday + 13 * 60 * 60 * 1000
  if (now.getTime() < onePmIst) return 0 // not past the cutoff yet

  const jobs = await ProductionJob.find({
    orgId,
    dispatchState: { $ne: 'dispatched' },
    status: { $in: ['pending', 'in_progress', 'qc_hold', 'completed'] },
    deliveryDeadline: { $ne: null },
    millingOnly: { $ne: true },
  }).select('shortId poNumber deliveryDeadline')

  let flagged = 0
  for (const j of jobs) {
    const dl = j.get('deliveryDeadline') as Date
    if (startOfIstDay(dl).getTime() !== startToday) continue // not due today
    const jobId = String(j._id)
    const existing = await SystemFlag.findOne({ orgId, type: 'dispatch_overdue', status: 'open', 'payload.jobId': jobId })
    if (existing) continue
    await emitFlag({
      orgId, type: 'dispatch_overdue', severity: 'warning', source: 'watchtower',
      audience: ['plant_manager', 'ops_manager'],
      message: `${j.get('poNumber') ?? j.get('shortId') ?? 'Job'} — not dispatched by 1:00 PM (challan pending)`,
      payload: { jobId, shortId: j.get('shortId') ?? null },
      createdBy: 'system',
    })
    flagged++
  }
  return flagged
}

// Sweep every organisation — used by Cloud Scheduler via the cron path on POST /sweep.
// Mirrors the sweepExpiredPos(orgId?) "sweep all when none given" pattern.
export async function sweepAllOrgs(now: Date = new Date()): Promise<{ orgs: number; dispatchFlagged: number }> {
  const orgs = await Organization.find().select('slug').lean()
  let totalDispatch = 0
  for (const org of orgs) {
    const result = await sweepWatchTower(org.slug as string, now)
    totalDispatch += result.dispatchFlagged
  }
  return { orgs: orgs.length, dispatchFlagged: totalDispatch }
}
