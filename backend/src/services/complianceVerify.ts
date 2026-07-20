import { primaryRole } from './roles'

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
