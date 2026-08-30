import type { Role } from '../auth/AuthContext'

// Best existing landing page per role for the empty-role-landing redirects.
// Sensible defaults, trivially changed later. See M1 spec.
export const ROLE_LANDING: Record<Role, string> = {
  // Managers open on the Demand dashboard — order fill-rate is the first thing
  // they need each day, not the retrospective Daily Review standup.
  plant_manager: '/demand',
  ops_manager: '/demand',
  // Supervisor can't access Daily Review (see DAILY_REVIEW_ROLES) — landingFor
  // bounces them to the My Tasks fallback regardless of what's configured here.
  supervisor: '/daily-review',
  // The books role lives in the money surface — land them on the cash-flow overview.
  accountant: '/accounts',
  analyst: '/tasks',
  quality_manager: '/tasks',
  inventory_manager: '/stock',
  // HR-Ops's employee master — the closest thing to "the whole job" for a pure HR seat.
  hr: '/hr/employees',
  miller: '/tasks',
  siever: '/tasks',
  packer: '/tasks',
  // Housekeeping does no production work — compliance IS the job, so land them there.
  housekeeping: '/compliance',
  // A narrow seat: the launch tracker is the whole job, so it is also the landing page.
  npd_manager: '/launches',
}

export const FALLBACK_LANDING = '/tasks'

// Roles that can actually open the Daily Review dashboard. Keep in sync with the
// NAV entry + /daily-review route access.
const DAILY_REVIEW_ROLES: Role[] = ['plant_manager', 'ops_manager', 'analyst']

export function landingFor(role: Role | undefined): string {
  const target = (role && ROLE_LANDING[role]) || FALLBACK_LANDING
  // Never strand a role on a Daily Review they can't access — fall back to My Tasks.
  if (target === '/daily-review' && (!role || !DAILY_REVIEW_ROLES.includes(role))) {
    return FALLBACK_LANDING
  }
  return target
}
