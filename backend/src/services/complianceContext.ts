import ComplianceLog from '../models/ComplianceLog'
import Task from '../models/Task'

// "What was the state of the mill while this batch was made?" — the compliance activity overlapping a
// job's production window, for the traceability report. Nothing else in MFlow answers this, and it is
// what an auditor asks after the batch records themselves.
//
// Two kinds of row, deliberately distinguished:
//   inWindow — every log performed between the job's first task start and last task completion.
//              UNCAPPED: completeness beats brevity in an audit document.
//   prior    — the most recent log of each type BEFORE the window opened. This is what makes the
//              section always informative: pest control runs weekly, so a Thursday batch reads
//              "last treated 6 days before production started" instead of showing nothing.

export const COMPLIANCE_TYPES = ['maintenance', 'hygiene', 'pest', 'general'] as const
export type ComplianceType = typeof COMPLIANCE_TYPES[number]

export interface ComplianceEntry {
  type: ComplianceType
  performedAt: Date
  target: string
  result: 'ok' | 'fail'
  performedByName: string
  externalPerformer: string
  /** INTERNAL ONLY — staff-written free text. Must be stripped by any client/public projection. */
  notes: string
  photos: { url: string }[]
  /** Whole days between this log and the window opening. Only set on `prior` rows. */
  daysBeforeWindow?: number
  /**
   * Human gap for `prior` rows — "25 minutes", "3 hours", "5 days". Days alone reads as nonsense for
   * the commonest case by far: a pre-production clean happens shortly BEFORE the first task starts,
   * so it is always prior context with a sub-day gap and would otherwise print "0 days before".
   */
  gapLabel?: string
}

export function humanGap(ms: number): string {
  const mins = Math.max(0, Math.round(ms / 60_000))
  if (mins < 90) return `${mins} minute${mins === 1 ? '' : 's'}`
  const hours = Math.round(mins / 60)
  if (hours < 36) return `${hours} hour${hours === 1 ? '' : 's'}`
  const days = Math.floor(hours / 24)
  return `${days} day${days === 1 ? '' : 's'}`
}

export interface MillEnvironment {
  /** Null when the job has no started/completed tasks yet — the section renders as "not available". */
  window: { from: Date; to: Date } | null
  inWindow: ComplianceEntry[]
  prior: ComplianceEntry[]
}

const DAY_MS = 86_400_000

function toEntry(doc: any): ComplianceEntry {
  return {
    type: doc.type,
    performedAt: doc.performedAt,
    target: doc.target ?? '',
    result: doc.result === 'fail' ? 'fail' : 'ok',
    performedByName: doc.performedByName ?? '',
    externalPerformer: doc.externalPerformer ?? '',
    notes: doc.notes ?? '',
    photos: Array.isArray(doc.photos)
      ? doc.photos.map((p: any) => ({ url: String(p?.url ?? '') })).filter((p: { url: string }) => p.url)
      : [],
  }
}

/**
 * Production window = first task started → last task completed on the job. Reported on the document,
 * because "during production" is otherwise arguable. Returns null if no task has both timestamps yet
 * (a job that was created but never worked), so callers degrade instead of inventing a range.
 */
export async function productionWindow(orgId: string, jobId: string): Promise<{ from: Date; to: Date } | null> {
  const tasks = await Task.find({ orgId, jobId }).select('startedAt completedAt').lean()
  const starts = tasks.map((t: any) => t.startedAt).filter(Boolean).map((d: Date) => new Date(d).getTime())
  const ends = tasks.map((t: any) => t.completedAt).filter(Boolean).map((d: Date) => new Date(d).getTime())
  if (!starts.length) return null
  // An in-flight job has starts but no final completion — run the window to "now" rather than
  // returning nothing, so a trace pulled mid-production still shows the environment so far.
  const from = new Date(Math.min(...starts))
  const to = ends.length ? new Date(Math.max(...ends)) : new Date()
  return to.getTime() >= from.getTime() ? { from, to } : null
}

export async function millEnvironmentForJob(orgId: string, jobId: string): Promise<MillEnvironment> {
  const window = await productionWindow(orgId, jobId)
  if (!window) return { window: null, inWindow: [], prior: [] }

  const [inWindowDocs, ...priorDocs] = await Promise.all([
    // Uncapped by design — see the header note.
    ComplianceLog.find({ orgId, performedAt: { $gte: window.from, $lte: window.to } })
      .sort({ performedAt: 1 })
      .lean(),
    // One query per type: "most recent before the window". Strictly before, so a log performed at the
    // exact window start counts as in-window and is not also reported as prior context.
    ...COMPLIANCE_TYPES.map(type =>
      ComplianceLog.findOne({ orgId, type, performedAt: { $lt: window.from } })
        .sort({ performedAt: -1 })
        .lean()),
  ])

  const prior = (priorDocs as any[])
    .filter(Boolean)
    .map(doc => {
      const entry = toEntry(doc)
      const gapMs = window.from.getTime() - new Date(doc.performedAt).getTime()
      entry.daysBeforeWindow = Math.floor(gapMs / DAY_MS)
      entry.gapLabel = humanGap(gapMs)
      return entry
    })
    .sort((a, b) => COMPLIANCE_TYPES.indexOf(a.type) - COMPLIANCE_TYPES.indexOf(b.type))

  return { window, inWindow: (inWindowDocs as any[]).map(toEntry), prior }
}
