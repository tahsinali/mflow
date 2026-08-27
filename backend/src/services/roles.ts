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
] as const

// Landing/display precedence (high → low). A multi-role user lands on the
// highest-priority role's screen; this never affects gating (membership does).
export const ROLE_PRIORITY = [
  'plant_manager', 'ops_manager', 'hr', 'accountant', 'analyst', 'quality_manager', 'inventory_manager',
  'supervisor', 'miller', 'siever', 'packer', 'housekeeping',
]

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
export const ATTENDANCE_MANAGEMENT_ROLES = [
  'plant_manager', 'hr', 'ops_manager', 'quality_manager', 'inventory_manager', 'supervisor',
]
export const HR_WAGES_ROLES = ['plant_manager', 'hr']

// The HOLIDAY CALENDAR (routes/holidays.ts). Same membership as HR_WAGES_ROLES today, and
// deliberately a separate constant rather than a reuse: the reason is different. Holidays carry no
// ₹ and no PII — this list is narrow because a holiday is a PAY INPUT (it moves every worker's
// working-day denominator, and with it their day rate), not because the screen shows money. If the
// wages audience ever widens or narrows, the calendar's should not follow it by accident.
//
// Editing the calendar used to be plant_manager-only, buried in System Admin as bare dates with no
// names. HR owns the mill's calendar, so HR enters it (Shobhit, 2026-08-27).
export const HR_CALENDAR_ROLES = ['plant_manager', 'hr']
