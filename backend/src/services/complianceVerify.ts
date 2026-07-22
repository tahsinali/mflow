import { primaryRole } from './roles'
import ComplianceLog from '../models/ComplianceLog'

// Who signs off on whose work. Keyed off the performer's PRIMARY role (highest held), so a packer
// who is also a supervisor is treated as a supervisor. A role absent from this map terminates the
// chain — we never guess a verifier, because guessing wrong routes food-safety sign-off to the
// wrong person silently.
const LADDER: Record<string, string> = {
  packer: 'supervisor',
  siever: 'supervisor',
  miller: 'supervisor',
  housekeeping: 'supervisor',
  inventory_manager: 'supervisor',
  analyst: 'supervisor',
  quality_manager: 'ops_manager',
  supervisor: 'ops_manager',
  ops_manager: 'plant_manager',
  plant_manager: '',        // terminates: nobody above
}

// The role that must verify work performed by someone holding `performerRoles`.
// Returns '' when verification terminates (plant manager, or an unrecognised role).
export function verifierRoleFor(performerRoles: string[]): string {
  const primary = primaryRole(performerRoles ?? [])
  if (!primary) return ''
  return LADDER[primary] ?? ''
}

// Resolve who must sign off on a log. Named verifiers configured on the schedule WIN over the role
// ladder — any one of them may verify — but the performer is never asked to verify their own work,
// so they are filtered out. If that leaves no one (no verifiers named, or the performer was the only
// one), we fall back to the role ladder. `uids`/`names` stay positionally aligned. This is the single
// source of truth for verify routing; both log creation and the worker's "who checks this" hint call
// it so the hint can never disagree with what the log actually records.
export function resolveVerifyTarget(
  verifierUids: string[] | undefined,
  verifierNames: string[] | undefined,
  performerUid: string,
  performerRoles: string[],
): { uids: string[]; names: string[]; role: string } {
  const uids: string[] = [], names: string[] = []
  ;(verifierUids ?? []).forEach((u, i) => {
    if (typeof u === 'string' && u && u !== performerUid) {
      uids.push(u)
      names.push((verifierNames ?? [])[i] || '')
    }
  })
  if (uids.length) return { uids, names, role: '' }
  return { uids: [], names: [], role: verifierRoleFor(performerRoles) }
}

// A rework item is DERIVED, never stored: a log I performed that failed verification and which I
// have not yet redone. Deriving it means there is no second record to keep in sync — redoing the
// work creates the successor, and the item disappears because the query no longer matches.
//
// Incidents are excluded: an incident is a REPORT, not a work request (no assignee, no due date) —
// there is no "redo" for having noticed a spill. A failed incident means "reviewed, no action needed
// from you", not "go redo your observation", so it must never surface here. See myIncidents below
// for where its outcome IS shown to the reporter instead.
export async function myReworkItems(orgId: string, uid: string): Promise<any[]> {
  const failed = await ComplianceLog.find({ orgId, performedBy: uid, verifyState: 'failed', isIncident: { $ne: true } })
    .sort({ verifiedAt: 1 }).lean()
  if (!failed.length) return []
  const redone = await ComplianceLog.find({
    orgId, reworkOfLogId: { $in: failed.map((f: any) => f._id) },
  }).select('reworkOfLogId').lean()
  const done = new Set(redone.map((r: any) => String(r.reworkOfLogId)))
  return failed.filter((f: any) => !done.has(String(f._id)))
}

// Count for the nav badge. Rework only — badging routine daily work would light the badge
// permanently and train people to ignore it.
export async function reworkCount(orgId: string, uid: string): Promise<number> {
  return (await myReworkItems(orgId, uid)).length
}

// A failed incident produces no rework (see above), so without this it would just vanish from the
// reporter's screen the moment it's judged — recorded, reviewed, then never seen again. Recent
// incidents I reported, whatever their outcome, so a fail still reads as "reviewed" rather than
// silence. Small and personal (mine only), so no pagination/window needed.
export async function myIncidents(orgId: string, uid: string): Promise<any[]> {
  return ComplianceLog.find({ orgId, performedBy: uid, isIncident: true })
    .select('type target incident verifyState failReason verifiedByName verifiedAt performedAt')
    .sort({ performedAt: -1 }).limit(10).lean()
}
