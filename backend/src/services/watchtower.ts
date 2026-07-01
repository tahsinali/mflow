// backend/src/services/watchtower.ts
import crypto from 'crypto'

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

export type AttentionState = 'ok' | 'idle' | 'slow'

export interface Sitting {
  taskType: string
  kind: 'idle' | 'slow'
  minutes: number
  owner: string | null
}

export interface JobAssessment {
  jobId: string
  poNumber: string | null
  clientName: string | null
  deliveryDeadline: Date
  variety: string | null
  currentStage: string | null
  attentionState: AttentionState
  sitting: Sitting | null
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
export const OVERRUN_TOLERANCE = 1.5      // in_progress past 1.5× expected = overrunning
export const PICKUP_THRESHOLD_MIN = 30    // ready longer than this = aging
export const STALE_FACTOR = 2             // in_progress past 2× expected w/ no update = stale

const WAITING_STATUSES = new Set(['ready', 'in_progress'])

const mins = (from: Date, to: Date) => (to.getTime() - from.getTime()) / 60_000

function isOverrun(t: TaskInput, now: Date): boolean {
  if (t.status !== 'in_progress' || !t.startedAt) return false
  return mins(t.startedAt, now) > (t.expectedMinutes ?? 60) * OVERRUN_TOLERANCE
}
function isAgingReady(t: TaskInput, now: Date): boolean {
  if (t.status !== 'ready' || !t.readyAt) return false
  return mins(t.readyAt, now) > PICKUP_THRESHOLD_MIN
}

function currentStage(job: JobInput): string | null {
  const active = job.tasks.find(t => t.status === 'in_progress') ?? job.tasks.find(t => t.status === 'ready')
  return active?.stage ?? null
}

// A job needs attention when its FRONTIER (ready/in_progress tasks) is sitting:
//   slow  = an in_progress task running past expectedMinutes × OVERRUN_TOLERANCE (someone's on it, dragging)
//   idle  = a ready task unpicked past PICKUP_THRESHOLD_MIN (nobody's doing it)
// slow wins over idle. Within a kind, the longest-sitting task is surfaced. No deadline math.
export function assessAttention(job: JobInput, now: Date): { attentionState: AttentionState; sitting: Sitting | null } {
  const frontier = job.tasks.filter(t => t.status === 'ready' || t.status === 'in_progress')

  let slow: { t: TaskInput; minutes: number } | null = null
  for (const t of frontier) {
    if (t.status !== 'in_progress' || !t.startedAt) continue
    const m = mins(t.startedAt, now)
    if (m > (t.expectedMinutes ?? 60) * OVERRUN_TOLERANCE && (!slow || m > slow.minutes)) slow = { t, minutes: m }
  }
  if (slow) return { attentionState: 'slow', sitting: { taskType: slow.t.taskType, kind: 'slow', minutes: Math.round(slow.minutes), owner: slow.t.assignedToName ?? null } }

  let idle: { t: TaskInput; minutes: number } | null = null
  for (const t of frontier) {
    if (t.status !== 'ready' || !t.readyAt) continue
    const m = mins(t.readyAt, now)
    if (m > PICKUP_THRESHOLD_MIN && (!idle || m > idle.minutes)) idle = { t, minutes: m }
  }
  if (idle) return { attentionState: 'idle', sitting: { taskType: idle.t.taskType, kind: 'idle', minutes: Math.round(idle.minutes), owner: null } }

  return { attentionState: 'ok', sitting: null }
}

export function assessJob(job: JobInput, now: Date): JobAssessment {
  const att = assessAttention(job, now)
  return {
    jobId: job.jobId,
    poNumber: job.poNumber ?? null,
    clientName: job.clientName ?? null,
    deliveryDeadline: job.deliveryDeadline,
    variety: job.grainVariety ?? null,
    currentStage: currentStage(job),
    attentionState: att.attentionState,
    sitting: att.sitting,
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

// Dedup signature for the proactive sweep: changes only when an attention state or a stale set changes.
export function watchTowerSignature(assessments: JobAssessment[], stale: StaleTask[]): string {
  const a = assessments.map(x => `${x.jobId}:${x.attentionState}:${x.sitting?.minutes ?? 0}`).sort()
  const s = stale.map(x => `${x.jobId}:${x.taskType}`).sort()
  return crypto.createHash('sha1').update([...a, '|', ...s].join('|')).digest('hex')
}
