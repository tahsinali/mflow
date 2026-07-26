import Incident from '../models/Incident'
import { productionWindow, humanGap } from './complianceContext'

// "What went wrong at the mill around the time this batch was made?" — the unplanned facility
// incidents (broken machine, spill, pest sighting) overlapping a job's production window, for the
// traceability report. The sibling of millEnvironmentForJob: that one reports SCHEDULED upkeep
// (ComplianceLog), this one reports REACTIVE tickets (Incident). Incidents carry no jobId/lotId —
// they are matched by TIME only, the same way mill environment is.
//
// The window is WIDENED backward by LOOKBACK_MS: an incident noticed shortly BEFORE the first task
// started is context for the batch (it may be why a machine misbehaved during the run). Rows in that
// look-back zone are marked `prior` and drawn distinctly so they're never read as during-batch events.
//
// Money deliberately excluded: an incident's repair ₹ is plant_manager-only, but the trace is visible
// to supervisors too, so no cost/vendor field is projected here.

const LOOKBACK_MS = 86_400_000 // 24h before the window opens

export const INCIDENT_TYPES = ['maintenance', 'hygiene', 'pest'] as const
export type IncidentType = typeof INCIDENT_TYPES[number]

export interface IncidentEntry {
  id: string
  type: IncidentType
  status: string
  urgency: string
  location: string
  reportedByName: string
  reportedAt: Date
  /** INTERNAL — staff-written free text. The whole trace is internal-only (route gates to staff roles). */
  notes: string
  photos: { url: string }[]
  /** When the incident reached a terminal state (approved/rejected review, or dismissed at triage). */
  resolvedAt: Date | null
  /** Last rework/reject/dismiss reason, so a terminal outcome explains itself. */
  outcomeReason: string
  /** True for rows in the look-back zone (reported before production started). */
  prior?: boolean
  /** Human gap for prior rows — "3 hours", "20 minutes" before production started. */
  gapLabel?: string
}

export interface IncidentContext {
  /** Null when the job has no started tasks yet — the section renders as "not available". */
  window: { from: Date; to: Date } | null
  during: IncidentEntry[]
  prior: IncidentEntry[]
}

function resolvedAtFor(doc: any): Date | null {
  if (doc.status === 'approved' || doc.status === 'rejected') return doc.reviewedAt ?? null
  if (doc.status === 'dismissed') return doc.triagedAt ?? null
  return null
}

function toEntry(doc: any): IncidentEntry {
  return {
    id: String(doc._id),
    type: doc.type,
    status: doc.status,
    urgency: doc.urgency ?? '',
    location: doc.location ?? '',
    reportedByName: doc.reportedByName ?? '',
    reportedAt: doc.reportedAt,
    notes: doc.notes ?? '',
    photos: Array.isArray(doc.photos)
      ? doc.photos.map((p: any) => ({ url: String(p?.url ?? '') })).filter((p: { url: string }) => p.url)
      : [],
    resolvedAt: resolvedAtFor(doc),
    outcomeReason: doc.reviewReason || doc.dismissReason || '',
  }
}

export async function incidentsForJob(orgId: string, jobId: string): Promise<IncidentContext> {
  const window = await productionWindow(orgId, jobId)
  if (!window) return { window: null, during: [], prior: [] }

  const lookbackFrom = new Date(window.from.getTime() - LOOKBACK_MS)
  const docs = await Incident.find({
    orgId,
    reportedAt: { $gte: lookbackFrom, $lte: window.to },
  }).sort({ reportedAt: 1 }).lean() as any[]

  const during: IncidentEntry[] = []
  const prior: IncidentEntry[] = []
  for (const doc of docs) {
    const entry = toEntry(doc)
    if (new Date(doc.reportedAt).getTime() >= window.from.getTime()) {
      during.push(entry)
    } else {
      const gapMs = window.from.getTime() - new Date(doc.reportedAt).getTime()
      prior.push({ ...entry, prior: true, gapLabel: humanGap(gapMs) })
    }
  }
  return { window, during, prior }
}
