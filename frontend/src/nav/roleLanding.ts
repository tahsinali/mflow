import type { Role } from '../auth/AuthContext'

// Best existing landing page per role for the empty-role-landing redirects.
// No new dashboards — sensible defaults, trivially changed later. See M1 spec.
export const ROLE_LANDING: Record<Role, string> = {
  plant_manager: '/watchtower',
  ops_manager: '/watchtower',
  // The books role lives in the money surface — land them on the cash-flow overview.
  accountant: '/accounts',
  analyst: '/tasks',
  quality_manager: '/tasks',
  supervisor: '/tasks',
  inventory_manager: '/stock',
  miller: '/tasks',
  siever: '/tasks',
  packer: '/tasks',
  // Housekeeping does no production work — compliance IS the job, so land them there.
  housekeeping: '/compliance',
}

export const FALLBACK_LANDING = '/tasks'

export function landingFor(role: Role | undefined): string {
  return (role && ROLE_LANDING[role]) || FALLBACK_LANDING
}
