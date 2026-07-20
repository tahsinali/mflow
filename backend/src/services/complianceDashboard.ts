import ComplianceLog from '../models/ComplianceLog'
import ComplianceSchedule from '../models/ComplianceSchedule'
import { COMPLIANCE_TYPES, type ComplianceType } from './compliance'

export interface ComplianceSummary {
  dueCount: number
  doneCount: number
  completionPct: number | null
  notDone: number
  awaiting: number
  awaitingStale: number
  failed: number
  repeatFailed: number
  incidents: { total: number; byType: Record<ComplianceType, number> }
}

export interface AttentionRow {
  logId?: string
  label: string
  who: string
  state: 'repeat_fail' | 'failed' | 'awaiting' | 'not_done'
  ageHours: number
}

export interface PersonRow {
  uid: string; name: string; assigned: number; done: number; failed: number; notDone: number
}

const emptyByType = (): Record<ComplianceType, number> => ({ maintenance: 0, hygiene: 0, pest: 0 })

// Everything recorded inside the window, bucketed by verification state. "Done" deliberately counts
// both passed AND not_required — work on a schedule that needs no sign-off is genuinely finished,
// and excluding it would make completion look artificially bad. Exception: an incident's 'not_required'
// is a schema default, not a real outcome — see the loop below. Incidents that DO enter the verify
// ladder ('awaiting'/'failed') count in those buckets exactly like any other log, so `awaiting`/`failed`
// stay consistent with attentionRows (which has no isIncident filter and lists them too).
//
// PERFORMANCE NOTE (flagged, not silently changed — see task-13 report): this pulls every log in the
// window into Node to bucket it in a loop. At a 90-day window this can be thousands of rows fetched
// just to produce ~7 numbers; a $group aggregation would do the bucketing server-side and return a
// handful of documents instead. Implemented as specified in the brief.
export async function complianceSummary(orgId: string, from: Date, to: Date): Promise<ComplianceSummary> {
  const logs = await ComplianceLog.find({ orgId, performedAt: { $gte: from, $lt: to } })
    .select('verifyState attempt isIncident type performedAt').lean()

  const incidents = { total: 0, byType: emptyByType() }
  let doneCount = 0, awaiting = 0, awaitingStale = 0, failed = 0, repeatFailed = 0
  const staleCutoff = Date.now() - 24 * 3600 * 1000

  for (const l of logs as any[]) {
    if (l.isIncident) { incidents.total++; incidents.byType[l.type as ComplianceType]++ }
    switch (l.verifyState) {
      // An incident that never entered the verify ladder defaults verifyState to 'not_required' —
      // that's a schema default, not a real "done" outcome, so it must not inflate doneCount. An
      // incident that DOES route through the ladder ('awaiting'/'failed', below) is real work and
      // must count normally — only this specific case is excluded.
      case 'not_required': if (!l.isIncident) doneCount++; break
      case 'passed': doneCount++; break
      case 'awaiting':
        awaiting++
        if (+new Date(l.performedAt) < staleCutoff) awaitingStale++
        break
      case 'failed':
        failed++
        if ((Number(l.attempt) || 1) >= 2) repeatFailed++
        break
    }
  }

  // Skipped work is read from schedules, not logs — by definition there is no log for work nobody did.
  const notDone = await ComplianceSchedule.countDocuments({ orgId, active: true, nextDueAt: { $lt: to } })
  const dueCount = doneCount + notDone
  return {
    dueCount, doneCount,
    completionPct: dueCount > 0 ? Math.round((doneCount / dueCount) * 100) : null,
    notDone, awaiting, awaitingStale, failed, repeatFailed, incidents,
  }
}

// The only actionable panel on the dashboard. Sorted by AGE because a two-day-old unverified item is
// the problem — the count alone tells a manager nothing about what to pick up first. Each side query
// is capped at 50 so this stays bounded regardless of window size.
export async function attentionRows(orgId: string, now: Date): Promise<AttentionRow[]> {
  const rows: AttentionRow[] = []
  const hours = (d: any) => Math.max(0, Math.round((now.getTime() - +new Date(d)) / 3600_000))

  const failed = await ComplianceLog.find({ orgId, verifyState: 'failed' })
    .select('target type performedByName attempt verifiedAt performedAt').sort({ verifiedAt: 1 }).limit(50).lean()
  for (const l of failed as any[]) {
    rows.push({
      logId: String(l._id), label: l.target || l.type, who: l.performedByName || '—',
      // verifiedAt is when the fail was recorded; fall back to performedAt for a log that predates
      // that field ever being set (or bypassed the verify route) — never let age come out as NaN.
      state: (Number(l.attempt) || 1) >= 2 ? 'repeat_fail' : 'failed', ageHours: hours(l.verifiedAt || l.performedAt),
    })
  }

  const awaiting = await ComplianceLog.find({ orgId, verifyState: 'awaiting' })
    .select('target type performedByName performedAt verifyRole').sort({ performedAt: 1 }).limit(50).lean()
  for (const l of awaiting as any[]) {
    rows.push({
      logId: String(l._id), label: l.target || l.type,
      who: `${l.performedByName || '—'} → ${String(l.verifyRole || '').replace('_', ' ')}`,
      state: 'awaiting', ageHours: hours(l.performedAt),
    })
  }

  return rows.sort((a, b) => b.ageHours - a.ageHours).slice(0, 25)
}

// Per-person completion inside the window. Deliberately plain numbers: this is a performance surface
// and the figures must be checkable against the register.
export async function byPerson(orgId: string, from: Date, to: Date): Promise<PersonRow[]> {
  const grouped = await ComplianceLog.aggregate([
    { $match: { orgId, performedAt: { $gte: from, $lt: to }, performedBy: { $nin: [null, ''] } } },
    {
      $group: {
        _id: { uid: '$performedBy', name: '$performedByName' },
        assigned: { $sum: 1 },
        done: { $sum: { $cond: [{ $in: ['$verifyState', ['passed', 'not_required']] }, 1, 0] } },
        failed: { $sum: { $cond: [{ $eq: ['$verifyState', 'failed'] }, 1, 0] } },
      },
    },
    { $sort: { assigned: -1 } },
    { $limit: 50 },
  ])
  return grouped.map((g: any) => ({
    uid: g._id.uid, name: g._id.name || g._id.uid,
    assigned: g.assigned, done: g.done, failed: g.failed,
    notDone: Math.max(0, g.assigned - g.done - g.failed),
  }))
}

export { COMPLIANCE_TYPES }
