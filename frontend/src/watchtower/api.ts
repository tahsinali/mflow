import { apiGet } from '../api/client'

export type AttentionState = 'ok' | 'idle' | 'slow'
export interface Sitting { taskType: string; kind: 'idle' | 'slow'; minutes: number; owner: string | null }

export interface JobAssessment {
  jobId: string
  poNumber: string | null
  clientName: string | null
  deliveryDeadline: string
  variety: string | null
  packSizeGrams: number | null
  currentStage: string | null
  attentionState: AttentionState
  sitting: Sitting | null
}
export interface ConstraintInfo { stage: string; waiting: number; oldestReadyMinutes: number }
export interface StaleTask { jobId: string; poNumber: string | null; taskType: string; stage: string; owner: string | null; quietMinutes: number }
export interface WatchTowerPayload { threats: JobAssessment[]; constraint: ConstraintInfo | null; stale: StaleTask[]; generatedAt: string }

export function fetchWatchTower(): Promise<WatchTowerPayload> {
  return apiGet<WatchTowerPayload>('/watchtower')
}

export interface TimelineTask {
  taskType: string; status: string; owner: string | null; expectedMinutes: number | null
  dueDate: string | null; readyAt: string | null; startedAt: string | null
  completedAt: string | null; durationMinutes: number | null
}
export interface JobTimeline {
  jobId: string; poNumber: string | null
  status?: string | null; createdAt?: string | null; deliveryDeadline?: string | null
  tasks: TimelineTask[]
}
export function fetchJobTimeline(jobId: string): Promise<JobTimeline> { return apiGet<JobTimeline>(`/watchtower/${jobId}`) }

export interface RateRow {
  taskType: string; basis: string; n: number
  totalDurationMinutes: number; totalVolume: number
  observedPerUnit: number | null; medianDurationMinutes: number
  configuredSetupMinutes: number; configuredPerUnitMinutes: number
}
export interface RateWindow { key: string; label: string; from: string; to: string; rows: RateRow[] }
export interface RateReport { asOf: string; windows: RateWindow[] }

export function fetchRateReport(from?: string, to?: string): Promise<RateReport> {
  const qs = from && to ? `?from=${from}&to=${to}` : ''
  return apiGet<RateReport>(`/watchtower/rates${qs}`)
}

// Observed productivity = actual logged output per hour, from the event stream (never task target).
export type ProdStage = 'milled' | 'sieved' | 'batch_coded' | 'labeled' | 'packed' | 'dispatched'
export interface WorkerRate { name: string; actual: number; perHour: number }
export interface StageProductivity { stage: ProdStage; unit: 'kg' | 'units'; actual: number; perHour: number; workers: WorkerRate[] }
export interface ProductivityReport { from: string; to: string; hours: number; stages: StageProductivity[] }

export function fetchProductivity(from: Date, to: Date): Promise<ProductivityReport> {
  const qs = `from=${encodeURIComponent(from.toISOString())}&to=${encodeURIComponent(to.toISOString())}`
  return apiGet<ProductivityReport>(`/watchtower/productivity?${qs}`)
}
