// The fixed role set the workflow engine, routing, and gates are built on.
export const ROLES = [
  'plant_manager', 'ops_manager', 'accountant', 'analyst', 'quality_manager', 'supervisor',
  'inventory_manager', 'miller', 'siever', 'packer', 'housekeeping',
  // The HR seat (2026-08-18, replacing `attendance_manager`). `attendance_manager` was a stopgap —
  // its own comment at introduction (2026-08-06) already said so: "no `hr` role exists... until
  // payroll." Now that HR-Ops is a real section with real wage/bank data on it, a real `hr` role
  // replaces it: HR-Ops's WAGES surfaces (Payout, Advances, Employees, the rate book) are
  // plant_manager + hr ONLY; its ATTENDANCE surfaces (confirm/review/month-grid/OT-marking) are
  // open wider, to every manager role + supervisor — see ATTENDANCE_MANAGEMENT_ROLES /
  // HR_WAGES_ROLES below, Tahsin's explicit design call.
  'hr',
  // The NPD seat (2026-08-30). A NARROW role: Product Launches and nothing else. New-product
  // development is run by people who are not otherwise in the plant's chain — it owns no tasks, no
  // stock, no money, so it deliberately does NOT inherit any other manager surface. It exists so the
  // launch tracker has an owner to notify (due-date nudges + the weekly digest) without handing that
  // person the rest of the app.
  'npd_manager',
  // The external CA's view-only seat (2026-11-02): reads as accountant, writes nothing — see
  // READ_ONLY_ROLE in middleware/auth.ts. No Cash Flow Statement or Profit Contribution.
  'auditor',
] as const

// Landing/display precedence (high → low). A multi-role user lands on the
// highest-priority role's screen; this never affects gating (membership does).
export const ROLE_PRIORITY = [
  // npd_manager sits below the plant/ops seats on purpose: Tahsin holds both, and a plant_manager
  // must still land on the plant screen. Someone holding ONLY npd_manager lands on Product Launches.
  'plant_manager', 'ops_manager', 'hr', 'accountant', 'auditor', 'analyst', 'quality_manager', 'inventory_manager',
  'npd_manager', 'supervisor', 'miller', 'siever', 'packer', 'housekeeping',
]

// Who owns the NPD pipeline: the launch tracker's audience, and the recipients of its due-date
// nudges and weekly digest. plant_manager is included so the tracker is never unowned if the
// dedicated seat is vacant.
export const NPD_ROLES = ['plant_manager', 'ops_manager', 'npd_manager', 'quality_manager']
/** Digest/nudge recipients — the dedicated seat only, not every manager. */
export const NPD_NOTIFY_ROLES = ['npd_manager']

export function primaryRole(roles: string[]): string {
  for (const r of ROLE_PRIORITY) if (roles.includes(r)) return r
  return ''
}

// ── HR-Ops access (2026-08-18, Tahsin's explicit design call) ────────────────────────────────
//
// HR-Ops splits into two surfaces with two different audiences, mirroring the mark/approve split
// already established for overtime:
//
//   ATTENDANCE — confirming/reviewing attendance, the month grid, marking (not approving) overtime.
//     Carries no ₹ and no bank data. Open to every manager role + supervisor, not just HR — the
//     people actually on the floor confirming who showed up.
//   WAGES — Payout, Worker Advances, Employees (bank details + rate), the rate book. Carries ₹ and
//     PII. Restricted to plant_manager + hr ONLY — deliberately narrower than the app's general
//     money surface (`hasMoneyAccess` = plant_manager | accountant): accountant does NOT get this,
//     a stricter gate than the app-wide money default, specific to HR-Ops.
//
// Both lists live here, not per-route-file, because they are needed in 3+ places (attendance
// routes, payroll routes, the wage-book routes, OT approval, the frontend nav) — the OT
// mark-vs-approve split already learned this lesson once (services/otApprovalNotify.ts).
// quality_manager and inventory_manager are off HR-Ops (Shobhit, 2026-12-11); quality_manager got planning,
// sales, dashboards and inventory instead.
export const ATTENDANCE_MANAGEMENT_ROLES = [
  'plant_manager', 'hr', 'ops_manager', 'supervisor',
]
export const HR_WAGES_ROLES = ['plant_manager', 'hr']
// The Attendance Month grid (and its bulk day-marking) is narrower than the daily attendance work:
// supervisor confirms days and marks OT, but doesn't get the whole roster's month (Shobhit, 2026-12-11).
export const MONTH_GRID_ROLES = ATTENDANCE_MANAGEMENT_ROLES.filter(r => r !== 'supervisor')
// Who may mark a monthly employee's day work-from-home directly, without the employee's own claim. A WFH day pays
// like present, so it stays with the people who run pay (Shobhit, 2026-12-14). Everyone else gets WFH only by
// approving a claim the employee made on Punch In/Out.
export const WFH_MARK_ROLES = HR_WAGES_ROLES
// Who may approve, send back or reject overtime. Supervisors joined the approvers (Shobhit, 2026-12-17); the
// separation the workflow exists for survives for them: a supervisor can't decide overtime they marked themselves or
// their own day's (routes/payroll.ts otDecideBlock). plant_manager and hr decide any day, as before.
export const OT_APPROVE_ROLES = [...HR_WAGES_ROLES, 'supervisor']

// What HR may grant when it creates a new joiner's account (2026-11-30): floor roles only. Every
// manager, money and access role (plant/ops/accountant/auditor/analyst/QM/NPD, and hr itself) stays
// a plant-manager grant, as does changing anyone's roles afterwards.
export const HR_GRANTABLE_ROLES = ['supervisor', 'inventory_manager', 'miller', 'siever', 'packer', 'housekeeping'] as const
export const canGrantOnCreate = (isPlantManager: boolean, roles: string[]): boolean =>
  isPlantManager || roles.every(r => (HR_GRANTABLE_ROLES as readonly string[]).includes(r))
// HR may also reset a login (login code, PIN, password) to hand it to a new joiner — but only on an account
// holding floor roles alone. Resetting a manager's login would let HR sign in as them.
export const canResetLogin = (isPlantManager: boolean, targetRoles: string[]): boolean =>
  isPlantManager || (targetRoles.length > 0 && canGrantOnCreate(false, targetRoles))

// Who DECIDES a worker's leave application (routes/attendance.ts, the leave-request block).
//
// Deliberately narrower than ATTENDANCE_MANAGEMENT_ROLES and not a reuse of HR_WAGES_ROLES:
// granting leave is the plant manager's call (Shobhit, 2026-09-21 — "goes as a request to plant
// manager"), the same mark-vs-approve split overtime already draws. `hr` is included because HR
// administers the balance the day is drawn from and is the standing cover when the plant manager
// is off the floor — a leave queue with exactly one person able to clear it stalls the moment that
// person takes leave themselves.
//
// SEEING the queue is wider (every attendance role): a supervisor has to know who is off next week
// to plan the floor, and visibility is not authority. The GET returns the queue with a `canApprove`
// flag; only this list may act on it.
export const LEAVE_APPROVAL_ROLES = ['plant_manager', 'hr']

// The HOLIDAY CALENDAR (routes/holidays.ts). Same membership as HR_WAGES_ROLES today, and
// deliberately a separate constant rather than a reuse: the reason is different. Holidays carry no
// ₹ and no PII — this list is narrow because a holiday is a PAY INPUT (it moves every worker's
// working-day denominator, and with it their day rate), not because the screen shows money. If the
// wages audience ever widens or narrows, the calendar's should not follow it by accident.
//
// Editing the calendar used to be plant_manager-only, buried in System Admin as bare dates with no
// names. HR owns the mill's calendar, so HR enters it (Shobhit, 2026-08-27).
export const HR_CALENDAR_ROLES = ['plant_manager', 'hr']
