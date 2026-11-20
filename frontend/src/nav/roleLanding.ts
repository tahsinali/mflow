import type { Role } from '../auth/AuthContext'

// Best existing landing page per role for the empty-role-landing redirects.
// Sensible defaults, trivially changed later. See M1 spec.
// White-collar roles open on the Task Planner's Incoming demand tab (Tahsin 2026-11-20); the floor keeps its own page.
const DEMAND = '/task-planner?view=demand'
export const ROLE_LANDING: Record<Role, string> = {
  plant_manager: DEMAND,
  ops_manager: DEMAND,
  supervisor: DEMAND,
  accountant: DEMAND,
  auditor: DEMAND,
  analyst: DEMAND,
  quality_manager: DEMAND,
  inventory_manager: DEMAND,
  hr: DEMAND,
  miller: '/production/run',
  siever: '/production/run',
  packer: '/my-day',
  housekeeping: '/compliance',
  npd_manager: DEMAND,
}

export const FALLBACK_LANDING = DEMAND

// Roles that can actually open the Daily Review dashboard. Keep in sync with the
// NAV entry + /daily-review route access.
const DAILY_REVIEW_ROLES: Role[] = ['plant_manager', 'ops_manager', 'analyst']

export function landingFor(role: Role | undefined): string {
  const target = (role && ROLE_LANDING[role]) || FALLBACK_LANDING
  // Never strand a role on a Daily Review they can't access — fall back to My Day Plan.
  if (target === '/daily-review' && (!role || !DAILY_REVIEW_ROLES.includes(role))) {
    return FALLBACK_LANDING
  }
  return target
}
