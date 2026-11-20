import type { Role } from '../auth/AuthContext'

// Best existing landing page per role for the empty-role-landing redirects.
// Sensible defaults, trivially changed later. See M1 spec.
export const ROLE_LANDING: Record<Role, string> = {
  // The three roles that plan the floor open on the Task Planner: who does what today is the
  // first decision of their day (Tahsin, 2026-10-15). Demand and the Dispatcher stay one tap away in
  // the menu. Mirrors PLANNER_ROLES in nav/navItems.ts.
  plant_manager: '/task-planner',
  ops_manager: '/task-planner',
  supervisor: '/task-planner',
  // The books role lives in the money surface — land them on the cash-flow overview.
  accountant: '/accounts',
  auditor: '/accounts',
  // Jobs are deprecated (Tahsin 2026-11-20), so nobody lands on the job task queue any more.
  analyst: '/my-day',
  quality_manager: '/quality',
  inventory_manager: '/intermediate-materials/config',
  // HR-Ops's employee master — the closest thing to "the whole job" for a pure HR seat.
  hr: '/hr/employees',
  miller: '/production/run',
  siever: '/production/run',
  packer: '/my-day',
  // Housekeeping does no production work — compliance IS the job, so land them there.
  housekeeping: '/compliance',
  // A narrow seat: the launch tracker is the whole job, so it is also the landing page.
  npd_manager: '/launches',
}

export const FALLBACK_LANDING = '/my-day'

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
