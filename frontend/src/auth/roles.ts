export const ROLE_PRIORITY = [
  'plant_manager', 'ops_manager', 'quality_manager', 'inventory_manager',
  'supervisor', 'dispatcher', 'miller', 'siever', 'packer',
] as const

export function primaryRole(roles: string[]): string {
  for (const r of ROLE_PRIORITY) if (roles.includes(r)) return r
  return ''
}
