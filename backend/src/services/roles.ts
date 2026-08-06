// The fixed role set the workflow engine, routing, and gates are built on.
export const ROLES = [
  'plant_manager', 'ops_manager', 'accountant', 'analyst', 'quality_manager', 'supervisor',
  'inventory_manager', 'miller', 'siever', 'packer', 'housekeeping',
  // Confirms attendance and approves overtime. Added 2026-08-06 because no existing role was the
  // right audience: gating on `ops_manager` handed attendance to six people, including the quality
  // manager and the inventory manager, who hold it for unrelated reasons and never confirm a day.
  // This is deliberately a small, explicitly-granted role rather than a side effect of seniority.
  'attendance_manager',
] as const

// Landing/display precedence (high → low). A multi-role user lands on the
// highest-priority role's screen; this never affects gating (membership does).
// attendance_manager sits low: everyone who holds it also holds a "real" role, and it should never
// change where someone lands.
export const ROLE_PRIORITY = [
  'plant_manager', 'ops_manager', 'accountant', 'analyst', 'quality_manager', 'inventory_manager',
  'supervisor', 'attendance_manager', 'miller', 'siever', 'packer', 'housekeeping',
]

export function primaryRole(roles: string[]): string {
  for (const r of ROLE_PRIORITY) if (roles.includes(r)) return r
  return ''
}
