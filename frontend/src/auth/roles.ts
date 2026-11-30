// MUST stay in step with ROLE_PRIORITY in backend/src/services/roles.ts — this is a fourth copy of
// the role list (the backend's three are guarded by test-roles.ts, which cannot see this file).
// It is load-bearing twice over: it is the grantable-role list in Users & Roles, and primaryRole()
// below drives landing. A role missing here is un-assignable in the UI and lands its holder on the
// fallback screen, which is exactly how npd_manager shipped broken on 2026-08-30.
export const ROLE_PRIORITY = [
  'plant_manager', 'ops_manager', 'hr', 'accountant', 'auditor', 'analyst', 'quality_manager', 'inventory_manager',
  'npd_manager', 'supervisor', 'miller', 'siever', 'packer', 'housekeeping',
] as const

// Mirrors HR_GRANTABLE_ROLES in backend/src/services/roles.ts: what HR may pick for a new joiner.
export const HR_GRANTABLE_ROLES = ['supervisor', 'inventory_manager', 'miller', 'siever', 'packer', 'housekeeping'] as const

export function primaryRole(roles: string[]): string {
  for (const r of ROLE_PRIORITY) if (roles.includes(r)) return r
  return ''
}
