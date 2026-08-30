// Mirrors the payload from backend/src/routes/productLaunches.ts. Tone and counts are computed
// SERVER-SIDE (services/productLaunch.ts) and arrive on the payload, so this page does no date maths.

export type LaunchStage =
  | 'concept' | 'formulation' | 'sourcing' | 'costing' | 'packaging'
  | 'compliance' | 'listing' | 'pilot' | 'live'

/** Display order only — the nine board columns. A launch itself carries NO stage. */
export const STAGE_DEFS: { stage: LaunchStage; label: string }[] = [
  { stage: 'concept', label: 'Concept' },
  { stage: 'formulation', label: 'Formulation' },
  { stage: 'sourcing', label: 'Sourcing' },
  { stage: 'costing', label: 'Costing' },
  { stage: 'packaging', label: 'Packaging' },
  { stage: 'compliance', label: 'Compliance' },
  { stage: 'listing', label: 'Listing' },
  { stage: 'pilot', label: 'Pilot' },
  { stage: 'live', label: 'Live' },
]

export type ItemStatus = 'open' | 'done' | 'blocked' | 'na'
export type LaunchStatus = 'active' | 'live' | 'parked' | 'killed'

/** 'ok' green · 'late' amber · 'blocked' red · 'idle' plain glass · 'na' dashed. */
export type StageTone = 'ok' | 'late' | 'blocked' | 'idle' | 'na'

export interface LaunchItem {
  key: string
  stage: LaunchStage
  title: string
  status: ItemStatus
  /** Set → a real MFlow user. `ownerName` alone → an external owner ('Sigma Lab (ext)'). */
  ownerUid: string
  ownerName: string
  dueDate: string | null
  notes: string
  blockedReason: string
  completedAt: string | null
  completedBy: string | null
  overdue: boolean
  /** Whole IST days past due: 0 = due today, >0 = late, null = nothing to say. */
  daysLate: number | null
  /** Page where this work happens — a plain hyperlink, not an integration. */
  link: string | null
}

export interface LaunchStageBlock {
  stage: LaunchStage
  label: string
  tone: StageTone
  done: number
  total: number
  items: LaunchItem[]
}

export interface LaunchCounts { done: number; total: number; open: number; blocked: number; overdue: number }

// Deliberately carries NO clientSku, grainVariety or client FK, and nothing is verified against
// MFlow's config rows. This plans launches; creating the product/SKU entries is separate work, later.
export interface Launch {
  _id: string
  name: string
  targetChannel: string
  /** Product category — 'flour', 'mix', 'snack'. Free text; '' = uncategorised. */
  category: string
  ownerUid: string
  ownerName: string
  targetLaunchDate: string | null
  status: LaunchStatus
  statusNote: string
  counts: LaunchCounts
  /** Always nine, in display order. A launch itself carries NO stage — by design. */
  stages: LaunchStageBlock[]
}

export interface LaunchListResponse {
  launches: Launch[]
  statusCounts: Record<LaunchStatus, number>
}
