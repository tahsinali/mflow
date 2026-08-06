import type { Role } from '../auth/AuthContext'

// Best existing landing page per role for the empty-role-landing redirects.
// Sensible defaults, trivially changed later. See M1 spec.
export const ROLE_LANDING: Record<Role, string> = {
  // Managers + supervisor open on the Daily Review standup. Supervisor can't
  // actually access it (see DAILY_REVIEW_ROLES) — landingFor bounces them to the
  // My Tasks fallback, so the rule is "Daily Review if accessible, else My Tasks".
  plant_manager: '/daily-review',
  ops_manager: '/daily-review',
  supervisor: '/daily-review',
  // The books role lives in the money surface — land them on the cash-flow overview.
  accountant: '/accounts',
  analyst: '/tasks',
  quality_manager: '/tasks',
  inventory_manager: '/stock',
  // Land straight on the daily queue — for anyone holding ONLY this role, confirming yesterday's
  // attendance is the entire job. In practice every holder also has a higher-priority role, so
  // ROLE_PRIORITY sends them elsewhere; this is the honest answer for the standalone case.
  attendance_manager: '/attendance/queue',
  miller: '/tasks',
  siever: '/tasks',
  packer: '/tasks',
  // Housekeeping does no production work — compliance IS the job, so land them there.
  housekeeping: '/compliance',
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
