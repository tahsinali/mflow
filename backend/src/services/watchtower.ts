// backend/src/services/watchtower.ts
import crypto from 'crypto'

export type RiskLevel = 'on_track' | 'at_risk' | 'behind'

export interface TaskInput {
  taskType: string
  stage: string // 'milling'|'sieving'|'packing'|'dispatch'|'inbound'
  status: string
  roleRequired: string
  assignedToName?: string | null
  dueDate?: Date | null
  readyAt?: Date | null
  startedAt?: Date | null
  completedAt?: Date | null
  expectedMinutes?: number | null
}

export interface JobInput {
  jobId: string
  poNumber?: string | null
  clientName?: string | null
  deliveryDeadline: Date
  grainVariety?: string | null
  status: string
  tasks: TaskInput[]
}

export interface JobAssessment {
  jobId: string
  poNumber: string | null
  clientName: string | null
  deliveryDeadline: Date
  variety: string | null
  riskLevel: RiskLevel
  bufferHours: number
  currentStage: string | null
  bleeding: { taskType: string; status: string; owner: string | null; reason: string } | null
}

export interface ConstraintInfo {
  stage: string
  waiting: number              // ready + in_progress count across jobs
  oldestReadyMinutes: number   // age of the oldest ready task in that stage
}

export interface StaleTask {
  jobId: string
  poNumber: string | null
  taskType: string
  stage: string
  owner: string | null
  quietMinutes: number
}

// Tunables (see plan Global Constraints / spec §10).
export const SAFETY_THRESHOLD_HOURS = 4   // ½ working day (8h) → at-risk band
export const OVERRUN_TOLERANCE = 1.5      // in_progress past 1.5× expected = overrunning
export const PICKUP_THRESHOLD_MIN = 30    // ready longer than this = aging
export const STALE_FACTOR = 2             // in_progress past 2× expected w/ no update = stale
export const WORKING_DAY_HOURS = 8

// Sieving runs PARALLEL to milling (startsAfter), so it is not on the critical path.
const CRITICAL_PATH_STAGES = new Set(['inbound', 'milling', 'packing', 'dispatch'])
const WAITING_STATUSES = new Set(['ready', 'in_progress'])

const mins = (from: Date, to: Date) => (to.getTime() - from.getTime()) / 60_000

// Sum of expected minutes for not-done critical-path tasks (remaining work on the spine).
export function projectedRemainingMinutes(job: JobInput): number {
  return job.tasks
    .filter(t => t.status !== 'done' && CRITICAL_PATH_STAGES.has(t.stage))
    .reduce((sum, t) => sum + (t.expectedMinutes ?? 60), 0)
}

// Buffer = wall-clock hours to deadline − projected remaining work hours.
export function bufferHours(job: JobInput, now: Date): number {
  const toDeadline = mins(now, job.deliveryDeadline) / 60
  const remaining = projectedRemainingMinutes(job) / 60
  return toDeadline - remaining
}

export function classifyJobRisk(job: JobInput, now: Date): RiskLevel {
  const b = bufferHours(job, now)
  if (b < 0) return 'behind'
  if (b < SAFETY_THRESHOLD_HOURS) return 'at_risk'
  return 'on_track'
}

function isOverrun(t: TaskInput, now: Date): boolean {
  if (t.status !== 'in_progress' || !t.startedAt) return false
  return mins(t.startedAt, now) > (t.expectedMinutes ?? 60) * OVERRUN_TOLERANCE
}
function isAgingReady(t: TaskInput, now: Date): boolean {
  if (t.status !== 'ready' || !t.readyAt) return false
  return mins(t.readyAt, now) > PICKUP_THRESHOLD_MIN
}
function isOverdue(t: TaskInput, now: Date): boolean {
  return t.status !== 'done' && !!t.dueDate && new Date(t.dueDate).getTime() < now.getTime()
}

// The single remaining task most responsible for bleeding buffer, by priority:
// overdue → overrunning in_progress → aging ready.
export function bleedingTask(job: JobInput, now: Date): TaskInput | null {
  const remaining = job.tasks.filter(t => t.status !== 'done')
  return (
    remaining.find(t => isOverdue(t, now)) ??
    remaining.find(t => isOverrun(t, now)) ??
    remaining.find(t => isAgingReady(t, now)) ??
    null
  )
}

function currentStage(job: JobInput): string | null {
  const active = job.tasks.find(t => t.status === 'in_progress') ?? job.tasks.find(t => t.status === 'ready')
  return active?.stage ?? null
}

function bleedReason(t: TaskInput, now: Date): string {
  if (isOverdue(t, now)) return 'overdue'
  if (isOverrun(t, now)) return `running ${Math.round(mins(t.startedAt!, now))}m (expected ${t.expectedMinutes ?? 60}m)`
  if (isAgingReady(t, now)) return `ready ${Math.round(mins(t.readyAt!, now))}m, unstarted`
  return 'on critical path'
}

export function assessJob(job: JobInput, now: Date): JobAssessment {
  const bleed = bleedingTask(job, now)
  return {
    jobId: job.jobId,
    poNumber: job.poNumber ?? null,
    clientName: job.clientName ?? null,
    deliveryDeadline: job.deliveryDeadline,
    variety: job.grainVariety ?? null,
    riskLevel: classifyJobRisk(job, now),
    bufferHours: Math.round(bufferHours(job, now) * 10) / 10,
    currentStage: currentStage(job),
    bleeding: bleed
      ? { taskType: bleed.taskType, status: bleed.status, owner: bleed.assignedToName ?? null, reason: bleedReason(bleed, now) }
      : null,
  }
}

// The constraint = stage with the most waiting work across all jobs; ties broken by oldest ready age.
export function constraintStage(jobs: JobInput[], now: Date): ConstraintInfo | null {
  const byStage = new Map<string, { waiting: number; oldestReadyMinutes: number }>()
  for (const job of jobs) {
    for (const t of job.tasks) {
      if (!WAITING_STATUSES.has(t.status)) continue
      const cur = byStage.get(t.stage) ?? { waiting: 0, oldestReadyMinutes: 0 }
      cur.waiting += 1
      if (t.status === 'ready' && t.readyAt) cur.oldestReadyMinutes = Math.max(cur.oldestReadyMinutes, mins(t.readyAt, now))
      byStage.set(t.stage, cur)
    }
  }
  let best: ConstraintInfo | null = null
  for (const [stage, v] of byStage) {
    const cand: ConstraintInfo = { stage, waiting: v.waiting, oldestReadyMinutes: Math.round(v.oldestReadyMinutes) }
    if (!best || cand.waiting > best.waiting || (cand.waiting === best.waiting && cand.oldestReadyMinutes > best.oldestReadyMinutes)) {
      best = cand
    }
  }
  return best
}

// Tasks whose data has gone quiet: in_progress past expectedMinutes × STALE_FACTOR since startedAt.
// startedAt is used as the proxy for last activity because TaskInput carries no per-update timestamp yet.
export function staleTasks(jobs: JobInput[], now: Date): StaleTask[] {
  const out: StaleTask[] = []
  for (const job of jobs) {
    for (const t of job.tasks) {
      if (t.status !== 'in_progress' || !t.startedAt) continue
      const quiet = mins(t.startedAt, now)
      if (quiet > (t.expectedMinutes ?? 60) * STALE_FACTOR) {
        out.push({
          jobId: job.jobId, poNumber: job.poNumber ?? null, taskType: t.taskType,
          stage: t.stage, owner: t.assignedToName ?? null, quietMinutes: Math.round(quiet),
        })
      }
    }
  }
  return out
}

// Dedup signature for the proactive sweep: changes only when a risk level or a stale set changes.
export function watchTowerSignature(assessments: JobAssessment[], stale: StaleTask[]): string {
  const a = assessments.map(x => `${x.jobId}:${x.riskLevel}`).sort()
  const s = stale.map(x => `${x.jobId}:${x.taskType}`).sort()
  return crypto.createHash('sha1').update([...a, '|', ...s].join('|')).digest('hex')
}
