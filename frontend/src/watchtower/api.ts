import { apiGet } from '../api/client'

export type RiskLevel = 'on_track' | 'at_risk' | 'behind'

export interface JobAssessment {
  jobId: string
  poNumber: string | null
  clientName: string | null
  deliveryDeadline: string
  variety: string | null
  riskLevel: RiskLevel
  bufferHours: number
  currentStage: string | null
  bleeding: { taskType: string; status: string; owner: string | null; reason: string } | null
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
export interface JobTimeline { jobId: string; poNumber: string | null; tasks: TimelineTask[] }
export function fetchJobTimeline(jobId: string): Promise<JobTimeline> { return apiGet<JobTimeline>(`/watchtower/${jobId}`) }
