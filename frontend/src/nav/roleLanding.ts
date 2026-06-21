import type { Role } from '../auth/AuthContext'

// Best existing landing page per role for the empty-role-landing redirects.
// No new dashboards — sensible defaults, trivially changed later. See M1 spec.
export const ROLE_LANDING: Record<Role, string> = {
  plant_manager: '/watchtower',
  ops_manager: '/watchtower',
  quality_manager: '/tasks',
  supervisor: '/tasks',
  inventory_manager: '/stock',
  miller: '/tasks',
  siever: '/tasks',
  packer: '/tasks',
  dispatcher: '/tasks',
}

export const FALLBACK_LANDING = '/tasks'

export function landingFor(role: Role | undefined): string {
  return (role && ROLE_LANDING[role]) || FALLBACK_LANDING
}
