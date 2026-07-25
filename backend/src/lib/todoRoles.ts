// Single source of truth for the To-Do feature's role gate. Referenced by the route middleware,
// the assignee validator, and (mirrored) the frontend nav.
export const TODO_ROLES = [
  'plant_manager', 'ops_manager', 'inventory_manager', 'supervisor', 'analyst', 'quality_manager', 'accountant',
] as const

export function isTodoRole(roles: string[]): boolean {
  return roles.some(r => (TODO_ROLES as readonly string[]).includes(r))
}
