import type { Role } from '../auth/AuthContext'

// Mirrors backend/src/lib/todoRoles.ts — keep in sync.
export const TODO_ROLES: Role[] = [
  'plant_manager', 'ops_manager', 'inventory_manager', 'supervisor', 'analyst', 'quality_manager', 'accountant',
]
