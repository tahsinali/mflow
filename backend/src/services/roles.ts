// The fixed role set the workflow engine, routing, and gates are built on.
export const ROLES = [
  'plant_manager', 'ops_manager', 'accountant', 'analyst', 'quality_manager', 'supervisor',
  'inventory_manager', 'miller', 'siever', 'packer', 'housekeeping',
] as const

// Landing/display precedence (high → low). A multi-role user lands on the
// highest-priority role's screen; this never affects gating (membership does).
export const ROLE_PRIORITY = [
  'plant_manager', 'ops_manager', 'accountant', 'analyst', 'quality_manager', 'inventory_manager',
  'supervisor', 'miller', 'siever', 'packer', 'housekeeping',
]

export function primaryRole(roles: string[]): string {
  for (const r of ROLE_PRIORITY) if (roles.includes(r)) return r
  return ''
}
