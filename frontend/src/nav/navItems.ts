import {
  ReceiptText,
  Banknote,
  ListChecks,
  Gauge,
  AlertTriangle,
  ClipboardList,
  BarChart3,
  PauseCircle,
  PackageCheck,
  Wallet,
  Boxes,
  Cog,
  TrendingUp,
  Package,
  Layers,
  Settings,
  Waypoints,
  Activity,
  FlaskConical,
  SlidersHorizontal,
  Search,
  Bell,
  Users,
  Building2,
  Wrench,
  LayoutDashboard,
  History,
  ShoppingCart,
  TrendingDown,
  HardHat,
  ClipboardCheck,
  CalendarClock,
  CalendarDays,
  CalendarHeart,
  Grid3x3,
  Timer,
  HandCoins,
  AlertOctagon,
  Hammer,
  Receipt,
  Contact,
  CheckSquare,
  Fingerprint,
  UserCheck,
  Target,
  Wheat,
  ListOrdered,
  Rocket,
  IndianRupee,
} from 'lucide-react'
import type { LucideIcon } from 'lucide-react'
import type { Role } from '../auth/AuthContext'

export type Section = 'My Work' | 'Dashboards' | 'My Warehouse' | 'HR-Ops' | 'Inventory' | 'Quality' | 'Money' | 'Utilities' | 'Setup'

// A leaf: a navigable link. `roles` gates visibility (intersect with the user's roles).
export interface NavItem {
  label: string
  path: string
  icon: LucideIcon
  roles: Role[]
  badgeKey?: 'myUpkeep' | 'toTriage' | 'creditNotes' | 'payments'
}

// A group: an expandable parent (one level of nesting) holding leaf children.
// A group is visible when any child is visible; visible children are the intersecting ones.
export interface NavGroup {
  label: string
  icon: LucideIcon
  children: NavItem[]
}

export type NavEntry = NavItem | NavGroup

export interface NavSectionDef {
  section: Section
  entries: NavEntry[]
}

export function isGroup(entry: NavEntry): entry is NavGroup {
  return (entry as NavGroup).children !== undefined
}

// Every role in the system. Use for things genuinely open to all staff (personal compliance queues).
const ALL_ROLES: Role[] = [
  'plant_manager', 'ops_manager', 'analyst', 'quality_manager', 'supervisor',
  'inventory_manager', 'accountant', 'miller', 'siever', 'packer', 'housekeeping',
  'hr',
]

// Roles that participate in the production task workflow. Housekeeping deliberately excluded —
// it has no production tasks and no stock duties, so those nav items would only ever be empty.
// hr likewise: it is an HR-Ops access permission, not a job on the floor.
const WORKFLOW_ROLES: Role[] = ALL_ROLES.filter(r => r !== 'housekeeping' && r !== 'hr')

const MGRS: Role[] = ['plant_manager', 'ops_manager']
// The NPD pipeline's audience. `npd_manager` is a NARROW seat that appears in no other nav entry —
// Product Launches is its whole job, which is why it is deliberately absent from ALL_ROLES above.
// Mirrors NPD_ROLES in backend/src/services/roles.ts. Note this is ACCESS, not notification: the
// due-date nudges and weekly digest go to npd_manager alone (NPD_NOTIFY_ROLES), never to every
// manager here — Tahsin, 2026-08-30: "i dont want plant manager to get it".
const NPD: Role[] = ['plant_manager', 'ops_manager', 'npd_manager']
const TODO_ROLES: Role[] = ['plant_manager', 'ops_manager', 'inventory_manager', 'supervisor', 'analyst', 'quality_manager', 'accountant']
const INV: Role[] = ['inventory_manager', 'supervisor', 'plant_manager']
const INV_CONFIG: Role[] = ['inventory_manager', 'plant_manager']
// Consumables are open to supervisors + all managers (per the standalone-inventory brief).
const CONSUMABLES: Role[] = ['plant_manager', 'ops_manager', 'inventory_manager', 'supervisor']
// Consolidated Raise/Approve PO page: union of the per-kind raise gates (ops_manager only reaches it
// for consumables, but the page itself hides types a given role can't raise).
const PO_RAISE: Role[] = ['plant_manager', 'ops_manager', 'inventory_manager', 'supervisor']
// Compliance registers + schedule setup: managers + supervisor + quality manager (workers use the
// personal per-type queues only, which are open to ALL_ROLES).
const COMPLIANCE_MGR: Role[] = ['plant_manager', 'ops_manager', 'supervisor', 'quality_manager']
// HR-Ops splits into two audiences (2026-08-18, Tahsin's explicit design call — mirrors
// ATTENDANCE_MANAGEMENT_ROLES / HR_WAGES_ROLES in backend/src/services/roles.ts):
//   ATTENDANCE — confirming/reviewing attendance, the month grid, marking (not approving)
//                overtime. No ₹, no bank data. Every manager role + supervisor, not just HR.
//   WAGES      — Payout, Worker Advances, Employees (bank + rate), the rate book. plant_manager +
//                hr ONLY — narrower than the general money surface; accountant does not get this.
const ATTENDANCE_MANAGEMENT_ROLES: Role[] = ['plant_manager', 'hr', 'ops_manager', 'quality_manager', 'inventory_manager', 'supervisor']
const HR_WAGES_ROLES: Role[] = ['plant_manager', 'hr']
// The people whose pay this app computes: they punch, their hours are confirmed, they get paid.
// Gates My Wage and the punch-in nudge. Mirrors FLOOR_ROLES in backend/src/routes/payroll.ts.
// Deliberately NOT managers — they hold a wage row for unrelated reasons, they have Payout for the
// same figures, and a manager nagged to punch teaches everyone to ignore the nudge.
const FLOOR_ROLES: Role[] = ['miller', 'siever', 'packer', 'housekeeping']

// My Wage is TEMPORARILY OFF (Shobhit, 2026-08-12) — floor logins are shared, so a self-only wage
// screen still shows one worker another's pay. Hiding the link is only half of it; the endpoint is
// gated too (MY_WAGE_ENABLED in backend/src/routes/payroll.ts) and BOTH must be flipped to restore
// it. Exported so App.tsx drops the route from the same switch rather than keeping a dead one.
export const MY_WAGE_ENABLED = false
// Mirrors PLANNER_ROLES in backend/src/routes/plan.ts — who can set the daily milling targets.
const PLANNER_ROLES: Role[] = ['plant_manager', 'ops_manager', 'supervisor']
const TASK_PLANNER_ROLES: Role[] = [...PLANNER_ROLES, 'hr']

// Single source of truth for the drawer. Sections render in this order; within a
// section, entries render in this order. Groups nest their children one level deep.
export const NAV: NavSectionDef[] = [
  {
    section: 'My Work',
    entries: [
      { label: 'Milling Planner', path: '/plan', icon: Target, roles: PLANNER_ROLES },
      // Daily who-does-what for packing-side steps (mixing → dispatch). Same roles as the Milling
      // Planner, plus hr (2026-10-21: they plan people's hours); the backend twin is PLANNER_EDIT_ROLES in routes/planner.ts.
      { label: 'Task Planner', path: '/task-planner', icon: CalendarDays, roles: TASK_PLANNER_ROLES },
      // Plan-driven milling (Task 7): siever's per-grain-lot production card — replaces the old
      // per-job `siever_sieve_run` task card for NEW flour. Siever-only; legacy in-flight job task
      // cards are untouched and still reachable via My Tasks.
      { label: 'Milling Production', path: '/production/run', icon: Wheat, roles: ['miller', 'siever', ...PLANNER_ROLES] },
      // Every PO's dispatch/GRN/close-out state, PLUS the entry points to upload a new Sales Order
      // and to upload a GRN for an existing one (links on the page itself, not separate nav items).
      // ₹ figures + MLOT are redacted server-side for non-plant_manager (routes/challans.ts /grn-overview).
      { label: 'Dispatcher', path: '/sales-order-dispatcher', icon: Receipt, roles: ['supervisor', 'ops_manager', 'plant_manager'] },
      // The order book: units / weight / SKU mix across Sales Orders, defaulting to active orders due
      // this week. ₹ (selling value) is plant_manager-only — redacted server-side in GET /po/list.
      { label: 'Sales Orders', path: '/po/list', icon: ClipboardList, roles: ['supervisor', 'ops_manager', 'plant_manager'] },
      { label: 'My Tasks', path: '/tasks', icon: ListChecks, roles: [...WORKFLOW_ROLES, 'accountant'] },
      // The worker's own Task Planner assignments for a day (read-only).
      { label: 'My Day Plan', path: '/my-day', icon: ClipboardCheck, roles: ALL_ROLES },
      { label: 'All Tasks', path: '/tasks/all', icon: ClipboardList, roles: MGRS },
      { label: 'All To-Dos', path: '/todos/all', icon: CheckSquare, roles: TODO_ROLES },
      // NPD pipeline: what is in flight before a product exists in config. Managers only —
      // mirrors MANAGER_ROLES in backend/src/routes/productLaunches.ts.
      { label: 'Product Launches', path: '/launches', icon: Rocket, roles: NPD },
    ],
  },
  {
    section: 'Dashboards',
    entries: [
      { label: 'Alarms', path: '/flags', icon: AlertTriangle, roles: [...MGRS, 'quality_manager'] },
      { label: 'Daily Review', path: '/daily-review', icon: LayoutDashboard, roles: ['analyst', 'plant_manager', 'ops_manager'] },
      { label: 'Demand', path: '/demand', icon: ListOrdered, roles: MGRS },
      { label: 'Stock Levels', path: '/stock-alerts', icon: Bell, roles: WORKFLOW_ROLES },
      { label: 'Quality', path: '/quality', icon: Activity, roles: ['plant_manager', 'ops_manager', 'quality_manager', 'supervisor'] },
      // Incident triage + register — managers turn reports into assigned work and track them.
      { label: 'Incidents', path: '/incidents', icon: Hammer, roles: COMPLIANCE_MGR, badgeKey: 'toTriage' },
      { label: 'Throughput', path: '/watchtower/rates', icon: BarChart3, roles: MGRS },
      { label: 'Materials Waste', path: '/materials-analytics', icon: TrendingDown, roles: [...MGRS, 'analyst', 'accountant'] },
      // Per-worker output vs their own normal. Oversight sees the whole team (decliners first) and can
      // drill into anyone; a floor worker sees only their own trend (self-view via /me).
      { label: 'Worker Trends', path: '/productivity-trend', icon: TrendingUp, roles: ['plant_manager', 'ops_manager', 'supervisor', 'quality_manager', 'miller', 'siever', 'packer'] },
      { label: 'Watch-Tower', path: '/watchtower', icon: Gauge, roles: MGRS },
    ],
  },
  {
    section: 'My Warehouse',
    entries: [
      // One personal upkeep page: recurring maintenance / hygiene / pest + incidents assigned to me,
      // AND — for verifier roles — what's not yet done / awaiting sign-off among the people they
      // verify. One destination whether you're the doer, the verifier, or both; the standalone
      // /compliance/verify page was folded in here rather than kept as a second URL.
      { label: 'My Upkeep', path: '/compliance/mine', icon: Wrench, roles: ALL_ROLES, badgeKey: 'myUpkeep' },
      { label: 'Upkeep Overview', path: '/compliance/dashboard', icon: ClipboardCheck, roles: COMPLIANCE_MGR },
      { label: 'Report an Incident', path: '/incidents/report', icon: AlertOctagon, roles: ALL_ROLES },
    ],
  },
  {
    // One home for attendance and pay, replacing the old split between My Warehouse (punch,
    // confirm, review) and Money (month grid, overtime, payout, advances, wages). Entries MOVED
    // rather than being duplicated: a link that lives in two sections is a link whose home nobody
    // can remember. Gating is unchanged — this is a reorganisation, not a permissions change.
    //
    // Role-adaptive by construction: a packer sees two entries here, a plant manager sees seven.
    // Ordered worker-first, then the daily attendance work, then the monthly money.
    section: 'HR-Ops',
    entries: [
      // First in the section: the one thing every worker does twice a day, every day.
      { label: 'Punch In/Out', path: '/attendance', icon: Fingerprint, roles: ALL_ROLES },
      // The worker's own pay — history, this month projected, overtime. Self-only; floor roles
      // only. Managers have Payout for the same numbers across everyone.
      // Withheld while floor logins are shared — see MY_WAGE_ENABLED above.
      ...(MY_WAGE_ENABLED
        ? [{ label: 'My Wage', path: '/my-wage', icon: Wallet, roles: FLOOR_ROLES }]
        : []),
      // The daily pay-disposition queue: every day a worker didn't punch, answered the next day
      // while it's still fresh. Sits above Attendance Review because it's the one that runs daily.
      { label: 'Attendance to Confirm', path: '/attendance/queue', icon: CalendarClock, roles: ATTENDANCE_MANAGEMENT_ROLES },
      { label: 'Attendance Review', path: '/attendance/review', icon: UserCheck, roles: ATTENDANCE_MANAGEMENT_ROLES },
      { label: 'Attendance Month', path: '/payroll/month', icon: Grid3x3, roles: ATTENDANCE_MANAGEMENT_ROLES },
      { label: 'Overtime', path: '/payroll/overtime', icon: Timer, roles: ATTENDANCE_MANAGEMENT_ROLES },
      { label: 'Payout', path: '/payroll/payout', icon: Wallet, roles: HR_WAGES_ROLES },
      { label: 'Worker Advances', path: '/payroll/advances', icon: HandCoins, roles: HR_WAGES_ROLES },
      // The employee master — phone/address/bank + employment window + pay type + RATE. Absorbed
      // the standalone Wages page (retired — it predated this page and had nothing left to do once
      // this page could hold the rate itself). Same HR-Ops "wages" audience as the rest of this
      // block — plant_manager + hr, NOT accountant.
      // See docs/superpowers/specs/2026-08-12-attendance-wages-employees-design.md §1.
      { label: 'Employees', path: '/hr/employees', icon: Contact, roles: HR_WAGES_ROLES },
      // The mill's holiday calendar. Same audience as the wages surfaces (plant_manager + hr) but
      // for a different reason — it carries no ₹, it is narrow because a holiday is a PAY INPUT:
      // it moves every worker's working-day denominator. Mirrors backend HR_CALENDAR_ROLES.
      { label: 'Holiday Calendar', path: '/hr/holidays', icon: CalendarDays, roles: HR_WAGES_ROLES },
      // Leave balances. Monthly employees only — a daily wager's leave already pays nothing.
      { label: 'Leave Balances', path: '/hr/leave', icon: CalendarHeart, roles: HR_WAGES_ROLES },
    ],
  },
  {
    section: 'Inventory',
    entries: [
      // One page to raise, approve, receive and review purchase orders across every material type —
      // replaces the per-type "Add/Update Stock" links that used to live inside each group below.
      { label: 'Raise/Approve PO', path: '/purchasing', icon: ShoppingCart, roles: PO_RAISE },
      {
        label: 'Raw Materials',
        icon: Boxes,
        children: [
          { label: 'Stock Levels', path: '/raw-materials', icon: Boxes, roles: INV },
          { label: 'Config', path: '/raw-materials/config', icon: Cog, roles: INV_CONFIG },
        ],
      },
      {
        label: 'Intermediate Goods',
        icon: Layers,
        children: [
          { label: 'Stock Levels', path: '/stock', icon: Layers, roles: INV },
          { label: 'Product Recipes', path: '/intermediate-goods/config', icon: Settings, roles: ['plant_manager', 'ops_manager', 'quality_manager', 'inventory_manager'] },
          { label: 'Materials & Costs', path: '/intermediate-materials/config', icon: Cog, roles: INV_CONFIG },
        ],
      },
      {
        label: 'Packing Materials',
        icon: Package,
        children: [
          { label: 'Stock Levels', path: '/materials', icon: Package, roles: INV },
          { label: 'Config', path: '/materials/config', icon: Cog, roles: INV_CONFIG },
        ],
      },
      {
        label: 'Finished Goods',
        icon: PackageCheck,
        children: [
          { label: 'Stock Levels', path: '/finished-goods', icon: PackageCheck, roles: ['inventory_manager', 'supervisor', 'plant_manager', 'ops_manager'] },
          { label: 'Config', path: '/finished-goods/config', icon: Cog, roles: ['ops_manager', 'plant_manager'] },
        ],
      },
      {
        label: 'Consumables',
        icon: HardHat,
        children: [
          { label: 'Stock & Items', path: '/consumables', icon: HardHat, roles: CONSUMABLES },
        ],
      },
    ],
  },
  {
    section: 'Quality',
    entries: [
      { label: 'Incoming Inspection', path: '/quality/inspection', icon: ClipboardCheck, roles: ['quality_manager', 'plant_manager', 'ops_manager', 'inventory_manager'] },
      // Plan-driven milling (Task 9/11): pooled QC gate for job-less flour. Open to any manager on
      // shift (backend QC_QUEUE_ROLES) — a food-safety call that can't wait on one specific role.
      { label: 'Flour QC Queue', path: '/production/qc-queue', icon: ClipboardCheck, roles: ['quality_manager', 'plant_manager', 'ops_manager', 'supervisor'] },
      // Held-flour disposition stays quality_manager-only (backend QC_ROLE), unlike the queue above.
      { label: 'Held Flour', path: '/production/held', icon: PauseCircle, roles: ['quality_manager'] },
      { label: 'Held Jobs', path: '/jobs/held', icon: PauseCircle, roles: ['ops_manager', 'plant_manager', 'quality_manager'] },
      { label: 'Lab Reports', path: '/quality/lab-reports', icon: FlaskConical, roles: ['plant_manager', 'ops_manager', 'quality_manager'] },
      { label: 'Lab Test Orders', path: '/quality/lab-orders', icon: FlaskConical, roles: ['plant_manager', 'ops_manager', 'quality_manager'] },
    ],
  },
  {
    section: 'Money',
    entries: [
      // What the sales channel actually SOLD, from its own periodic export (FirstClub's MTD report).
      // Channel-side sell-through only — it joins nothing from our POs/jobs, so it answers "what is
      // moving out there", not "what did we ship".
      // plant_manager ONLY (not MGRS) — channel commercial performance, gated server-side too.
      { label: 'Channel Sales', path: '/channel-sales', icon: ShoppingCart, roles: ['plant_manager'] },
      // What WE billed: one row per invoice (dispatched challan), GST-inclusive, with the GRN value the client
      // acknowledged against that invoice. plant_manager works it; accountant (and the CA's auditor login) view it
      // read-only — gated server-side (routes/billing.ts).
      { label: 'B2B Billing', path: '/b2b-billing', icon: IndianRupee, roles: ['plant_manager', 'accountant'] },
      // Credit notes we owe against client debit notes. Wider than B2B Billing on purpose (spec D18): ops_manager
      // runs this workflow. The badge is every debit note still awaiting a human — without it this is a page
      // nobody opens, and an unanswered debit note is GST we keep paying.
      { label: 'Credit Notes', path: '/credit-notes', icon: ReceiptText, roles: ['plant_manager', 'ops_manager', 'accountant'], badgeKey: 'creditNotes' },
      // What clients actually paid, per invoice: advices from Noice/Eternal by email, Firstclub credits from the bank
      // statement. Plant manager + accountant only — they are the only ones who may confirm a payment (spec D2).
      { label: 'Payments', path: '/payments', icon: Banknote, roles: ['plant_manager', 'accountant'], badgeKey: 'payments' },
      // One role-adaptive page: plant_manager gets the approval queue, everyone else their own claims.
      // Restricted to oversight staff — managers, supervisors, and accounting (not floor workers).
      // analyst reads the full register too (2026-08-19) — a claim is money OUT, an expense, which
      // analyst's income/expense split shows; it never gets claim/approve power, same as accountant.
      // hr (2026-08-19) reads the register + marks approved claims paid — payout execution only, no
      // approve/reject/send-back power (that stays plant_manager-only).
      { label: 'Reimbursements', path: '/reimbursements', icon: Receipt, roles: ['plant_manager', 'ops_manager', 'quality_manager', 'inventory_manager', 'supervisor', 'accountant', 'analyst', 'hr'] },
      // Business expenses: supervisors/managers log field cash; plant_manager/accountant verify + enter
      // owed-later bills. Accountant is the dedicated books role. analyst reads read-only (expense = OK
      // to show), same reasoning as Reimbursements.
      { label: 'Expenses', path: '/expenses', icon: Wallet, roles: ['plant_manager', 'accountant', 'ops_manager', 'quality_manager', 'inventory_manager', 'supervisor', 'analyst'] },
      // Ledger mixes Receivables (income) and Payables (expense) plus a forward balance projection
      // that blends both — no clean income/expense split, so analyst does NOT get this one.
      { label: 'Ledger', path: '/accounts', icon: Wallet, roles: ['plant_manager', 'accountant'] },
      { label: 'Bank Statements', path: '/bank-statements', icon: Receipt, roles: ['plant_manager', 'accountant'] },
      { label: 'Inventory Value', path: '/inventory/valuation', icon: Wallet, roles: ['plant_manager'] },
      // MIS/Profit Opportunity/Cash Flow Statement: analyst sees costs, revenue/profit is redacted
      // server-side (services/pnl.ts / cashFlowStatement redaction, routes/reports.ts) — see that
      // redaction for what's actually hidden. Profit Opportunity is skipped: hide the profit ₹ and
      // there's nothing the page is FOR (it's a profit ranking), so analyst isn't added there.
      { label: 'MIS', path: '/reports/mis', icon: Wallet, roles: ['plant_manager', 'accountant', 'analyst'] },
      { label: 'Profit Opportunity', path: '/reports/sku-profit', icon: Wallet, roles: ['plant_manager', 'accountant'] },
      { label: 'Cash Flow Statement', path: '/reports/cash-flow', icon: Wallet, roles: ['plant_manager', 'accountant', 'analyst'] },
      // Worker Wages, Attendance Month, Overtime, Payout and Worker Advances moved to HR-Ops.
      // Income Statement is gone entirely — the P&L refactor folded it into MIS above.
    ],
  },
  {
    section: 'Utilities',
    entries: [
      { label: 'Job Tracer', path: '/po/progress', icon: Waypoints, roles: ['ops_manager', 'plant_manager', 'supervisor'] },
      { label: 'Traceability', path: '/jobs', icon: Search, roles: ['ops_manager', 'plant_manager', 'supervisor', 'quality_manager'] },
      { label: 'Worker History', path: '/work-history', icon: History, roles: ['plant_manager', 'ops_manager', 'supervisor', 'quality_manager'] },
      { label: 'Manage Makeup Jobs', path: '/jobs/makeup', icon: Layers, roles: [...MGRS, 'supervisor'] },
      // Manual Sales Order (customer PO) upload (PDF → draft → review → jobs). Matches the server gate in routes/po.ts MANAGER_ROLES.
      { label: 'Upload Sales Order', path: '/po', icon: ClipboardList, roles: MGRS },
    ],
  },
  {
    section: 'Setup',
    entries: [
      { label: 'Profile', path: '/company', icon: Building2, roles: ['plant_manager'] },
      { label: 'Admin', path: '/admin', icon: Wrench, roles: ['plant_manager'] },
      { label: 'Users & Roles', path: '/admin/users', icon: Users, roles: ['plant_manager'] },
      { label: 'Quality Specs', path: '/quality/specs', icon: SlidersHorizontal, roles: ['plant_manager', 'quality_manager'] },
      { label: 'Upkeep Schedules', path: '/compliance/setup', icon: CalendarClock, roles: COMPLIANCE_MGR },
      { label: 'Throughput Setup', path: '/watchtower/durations', icon: Gauge, roles: MGRS },
      { label: 'Client Setup', path: '/clients', icon: Contact, roles: MGRS },
      { label: 'Vendor Setup', path: '/vendors', icon: Building2, roles: ['plant_manager', 'ops_manager', 'supervisor', 'inventory_manager'] },
    ],
  },
]
