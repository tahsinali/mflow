import type { ComplianceType } from '../compliance/types'

// Shapes for the incident engine (unplanned facility work). Mirrors backend models/Incident.ts.
export type IncidentStatus =
  | 'reported' | 'assigned' | 'awaiting_review' | 'approved' | 'rework' | 'rejected' | 'dismissed'

export type Urgency = 'note' | 'attention' | 'stop_work'

export interface IncidentPhoto { url: string; uploadedAt?: string; by?: string }
export interface IncidentMaterial { item: string; qty?: number; unit?: string; cost?: number }

export interface IncidentAction {
  by?: string
  byName?: string
  at?: string
  notes?: string
  materials?: IncidentMaterial[]
  photos?: IncidentPhoto[]
  cost?: number
  externalPerformer?: string
  paymentTiming?: 'paid' | 'due'
}

export interface TimelineEvent {
  event: string
  by?: string
  byName?: string
  at?: string
  note?: string
}

export interface Incident {
  _id: string
  type: ComplianceType
  status: IncidentStatus
  // report
  reportedBy?: string
  reportedByName?: string
  reportedAt: string
  location?: string
  urgency?: Urgency
  notes?: string
  photos?: IncidentPhoto[]
  // triage
  triagedByName?: string
  triagedAt?: string
  dismissReason?: string
  assignedUids?: string[]
  assignedNames?: string[]
  assignedRoles?: string[]
  materials?: IncidentMaterial[]
  // action(s)
  actions?: IncidentAction[]
  attempt?: number
  // work review
  reviewRole?: string
  reviewNames?: string[]
  reviewReason?: string
  reviewedByName?: string
  reviewedAt?: string
  // money
  expenseId?: string
  timeline?: TimelineEvent[]
}

export const URGENCY_LABEL: Record<Urgency, string> = {
  note: 'Note it', attention: 'Needs attention', stop_work: 'Stop work',
}

// Status → { label, pill classes }. Kept terse for the register rows.
export const STATUS_META: Record<IncidentStatus, { label: string; pill: string }> = {
  reported: { label: 'To triage', pill: 'bg-indigo-100 text-indigo-700' },
  assigned: { label: 'Assigned', pill: 'bg-sky-100 text-sky-700' },
  awaiting_review: { label: 'Awaiting review', pill: 'bg-amber-100 text-amber-700' },
  approved: { label: 'Done', pill: 'bg-emerald-100 text-emerald-700' },
  rework: { label: 'In rework', pill: 'bg-amber-100 text-amber-700' },
  rejected: { label: 'Rejected', pill: 'bg-red-100 text-red-700' },
  dismissed: { label: 'Dismissed', pill: 'bg-gray-100 text-gray-500' },
}

// The current (latest) attempt on an incident, if any.
export const latestAction = (i: Incident): IncidentAction | undefined =>
  i.actions && i.actions.length ? i.actions[i.actions.length - 1] : undefined
