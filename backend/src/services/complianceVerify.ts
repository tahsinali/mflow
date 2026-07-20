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

// A rework item is DERIVED, never stored: a log I performed that failed verification and which I
// have not yet redone. Deriving it means there is no second record to keep in sync — redoing the
// work creates the successor, and the item disappears because the query no longer matches.
export async function myReworkItems(orgId: string, uid: string): Promise<any[]> {
  const failed = await ComplianceLog.find({ orgId, performedBy: uid, verifyState: 'failed' })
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
