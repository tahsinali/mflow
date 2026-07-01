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
  }).select('poNumber clientName deliveryDeadline grainVariety status productionMode outsourced')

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

// Persist staleness onto Task.fidelity and emit one proactive flag per newly-stale task.
// Idempotent: a task already flagged wentStale is not re-emitted; a task that resumed
// (no longer stale) has fidelity.clearedAt stamped.
// Risk-escalation (per-PO behind/at_risk flags) is deferred to a future sweep iteration.
export async function sweepWatchTower(orgId: string, now: Date = new Date()): Promise<{ newlyStale: number; cleared: number; escalated: number }> {
  const payload = await buildWatchTower(orgId, now)
  const staleKeys = new Set(payload.stale.map(s => `${s.jobId}:${s.taskType}`))

  let newlyStale = 0, cleared = 0, escalated = 0

  // 1. Mark newly-stale tasks + emit a flag for each (idempotent via wentStale guard).
  for (const s of payload.stale) {
    const task = await Task.findOne({ orgId, jobId: s.jobId, taskType: s.taskType, status: 'in_progress' })
    if (!task) continue
    const fid = (task.get('fidelity') ?? {}) as { wentStale?: boolean; firstStaleAt?: Date; clearedAt?: Date }
    if (!fid.wentStale) {
      await Task.findByIdAndUpdate(task._id, {
        $set: { 'fidelity.wentStale': true, 'fidelity.firstStaleAt': now },
        $unset: { 'fidelity.clearedAt': '' },
      })
      newlyStale++
      await emitFlag({
        orgId,
        type: 'watchtower_stale',
        severity: 'warning',
        audience: ['plant_manager', 'ops_manager'],
        source: 'watchtower',
        message: `${s.poNumber ?? 'Job'} — ${s.taskType} quiet ${s.quietMinutes}m (${s.owner ?? 'unassigned'})`,
        payload: { jobId: s.jobId, taskType: s.taskType, quietMinutes: s.quietMinutes },
        createdBy: 'system',
      })
      escalated++
    }
  }

  // 2. Clear tasks that were stale but have since resumed or completed.
  const previouslyStale = await Task.find({ orgId, 'fidelity.wentStale': true })
    .select('jobId taskType fidelity')
  for (const t of previouslyStale) {
    const key = `${String(t.get('jobId'))}:${t.get('taskType')}`
    const fid = (t.get('fidelity') ?? {}) as { wentStale?: boolean; clearedAt?: Date }
    if (!staleKeys.has(key) && !fid.clearedAt) {
      await Task.findByIdAndUpdate(t._id, { $set: { 'fidelity.clearedAt': now } })
      cleared++
    }
  }

  return { newlyStale, cleared, escalated }
}

// Sweep every organisation — used by Cloud Scheduler via the cron path on POST /sweep.
// Mirrors the sweepExpiredPos(orgId?) "sweep all when none given" pattern.
export async function sweepAllOrgs(now: Date = new Date()): Promise<{ orgs: number; newlyStale: number; cleared: number; escalated: number }> {
  const orgs = await Organization.find().select('slug').lean()
  let totalNewlyStale = 0, totalCleared = 0, totalEscalated = 0
  for (const org of orgs) {
    const result = await sweepWatchTower(org.slug as string, now)
    totalNewlyStale += result.newlyStale
    totalCleared += result.cleared
    totalEscalated += result.escalated
  }
  return { orgs: orgs.length, newlyStale: totalNewlyStale, cleared: totalCleared, escalated: totalEscalated }
}
