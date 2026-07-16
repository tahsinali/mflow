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

// Persist staleness onto Task.fidelity and emit one proactive flag per newly-stale task.
// Idempotent: a task already flagged wentStale is not re-emitted; a task that resumed
// (no longer stale) has fidelity.clearedAt stamped.
// Risk-escalation (per-PO behind/at_risk flags) is deferred to a future sweep iteration.
export async function sweepWatchTower(orgId: string, now: Date = new Date()): Promise<{ newlyStale: number; cleared: number; escalated: number; idleFlagged: number; dispatchFlagged: number }> {
  const payload = await buildWatchTower(orgId, now)
  const staleKeys = new Set(payload.stale.map(s => `${s.jobId}:${s.taskType}`))

  let newlyStale = 0, cleared = 0, escalated = 0

  // 1. Mark newly-stale tasks (fidelity, for the board) + emit one OPEN flag per still-stale task.
  //    The flag is guarded by an existing-open check (not the wentStale fidelity flag) so it can
  //    re-raise if the task goes stale again after a prior recovery auto-resolved it.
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
    }
    const existingStale = await SystemFlag.findOne({ orgId, type: 'watchtower_stale', status: 'open', 'payload.jobId': s.jobId, 'payload.taskType': s.taskType })
    if (!existingStale) {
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

  // 2. Clear tasks that were stale but have since resumed or completed (fidelity, for the board).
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

  // 2b. Auto-resolve open stale-task flags whose task is no longer stale (resumed or completed) —
  //     so a recovered task stops nagging the Andon board without a manual click.
  const openStale = await SystemFlag.find({ orgId, type: 'watchtower_stale', status: 'open' }).select('payload')
  for (const f of openStale) {
    const p = (f.get('payload') ?? {}) as { jobId?: string; taskType?: string }
    if (p.jobId && !staleKeys.has(`${p.jobId}:${p.taskType}`)) {
      await SystemFlag.findByIdAndUpdate(f._id, { $set: { status: 'resolved', resolvedBy: 'system', resolvedAt: now } })
    }
  }

  // 3. Idle "noise": a job whose frontier is sitting unpicked. One open flag per job; resolve on recovery.
  let idleFlagged = 0
  const idleJobs = payload.threats.filter(t => t.attentionState === 'idle')
  const idleJobIds = new Set(idleJobs.map(t => t.jobId))
  for (const t of idleJobs) {
    const existing = await SystemFlag.findOne({ orgId, type: 'idle_job', status: 'open', 'payload.jobId': t.jobId })
    if (existing) continue
    await emitFlag({
      orgId, type: 'idle_job', severity: 'warning', source: 'watchtower',
      audience: ['plant_manager', 'ops_manager'],
      message: `${t.poNumber ?? 'Job'} — ${t.sitting?.taskType ?? 'next step'} unpicked ${t.sitting?.minutes ?? 0}m (no one started it)`,
      payload: { jobId: t.jobId, taskType: t.sitting?.taskType ?? null, minutes: t.sitting?.minutes ?? 0 },
      createdBy: 'system',
    })
    idleFlagged++
  }
  // Resolve open idle flags for jobs that are no longer idle.
  const openIdle = await SystemFlag.find({ orgId, type: 'idle_job', status: 'open' }).select('payload')
  for (const f of openIdle) {
    const jid = (f.get('payload') as { jobId?: string })?.jobId
    if (jid && !idleJobIds.has(jid)) {
      await SystemFlag.findByIdAndUpdate(f._id, { $set: { status: 'resolved', resolvedBy: 'system', resolvedAt: now } })
    }
  }

  const dispatchFlagged = await sweepDispatchOverdue(orgId, now)
  return { newlyStale, cleared, escalated, idleFlagged, dispatchFlagged }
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
export async function sweepAllOrgs(now: Date = new Date()): Promise<{ orgs: number; newlyStale: number; cleared: number; escalated: number; idleFlagged: number; dispatchFlagged: number }> {
  const orgs = await Organization.find().select('slug').lean()
  let totalNewlyStale = 0, totalCleared = 0, totalEscalated = 0, totalIdle = 0, totalDispatch = 0
  for (const org of orgs) {
    const result = await sweepWatchTower(org.slug as string, now)
    totalNewlyStale += result.newlyStale
    totalCleared += result.cleared
    totalEscalated += result.escalated
    totalIdle += result.idleFlagged
    totalDispatch += result.dispatchFlagged
  }
  return { orgs: orgs.length, newlyStale: totalNewlyStale, cleared: totalCleared, escalated: totalEscalated, idleFlagged: totalIdle, dispatchFlagged: totalDispatch }
}
