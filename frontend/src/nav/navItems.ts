import {
  ListChecks,
  Gauge,
  AlertTriangle,
  ClipboardList,
  BarChart3,
  Truck,
  PauseCircle,
  PackageCheck,
  Wallet,
  Boxes,
  PackagePlus,
  Cog,
  Package,
  Layers,
  Settings,
  ScanSearch,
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
  HardHat,
  ClipboardCheck,
  SprayCan,
  Bug,
  CalendarClock,
  BadgeCheck,
  AlertOctagon,
} from 'lucide-react'
import type { LucideIcon } from 'lucide-react'
import type { Role } from '../auth/AuthContext'

export type Section = 'Work' | 'Production' | 'Inventory' | 'Quality' | 'Compliance' | 'Productivity' | 'Setup'

// A leaf: a navigable link. `roles` gates visibility (intersect with the user's roles).
export interface NavItem {
  label: string
  path: string
  icon: LucideIcon
  roles: Role[]
  badgeKey?: 'rework' | 'toVerify'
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

// Every role in the system. Use for things genuinely open to all staff (My Compliance).
const ALL_ROLES: Role[] = [
  'plant_manager', 'ops_manager', 'analyst', 'quality_manager', 'supervisor',
  'inventory_manager', 'miller', 'siever', 'packer', 'housekeeping',
]

// Roles that participate in the production task workflow. Housekeeping deliberately excluded —
// it has no production tasks and no stock duties, so those nav items would only ever be empty.
const WORKFLOW_ROLES: Role[] = ALL_ROLES.filter(r => r !== 'housekeeping')

const MGRS: Role[] = ['plant_manager', 'ops_manager']
const INV: Role[] = ['inventory_manager', 'supervisor', 'plant_manager']
const INV_CONFIG: Role[] = ['inventory_manager', 'plant_manager']
// Consumables are open to supervisors + all managers (per the standalone-inventory brief).
const CONSUMABLES: Role[] = ['plant_manager', 'ops_manager', 'inventory_manager', 'supervisor']
// Compliance registers + schedule setup: managers + supervisor + quality manager (workers use the
// personal "My Compliance" view only, which is open to ALL_ROLES).
const COMPLIANCE_MGR: Role[] = ['plant_manager', 'ops_manager', 'supervisor', 'quality_manager']
// Roles that can appear as a verifier in the ladder (services/complianceVerify.ts LADDER values).
const VERIFIER_ROLES: Role[] = ['supervisor', 'ops_manager', 'plant_manager']

// Single source of truth for the drawer. Sections render in this order; within a
// section, entries render in this order. Groups nest their children one level deep.
export const NAV: NavSectionDef[] = [
  {
    section: 'Work',
    entries: [
      { label: 'My Tasks', path: '/tasks', icon: ListChecks, roles: WORKFLOW_ROLES },
      { label: 'Stock Levels', path: '/stock-alerts', icon: Bell, roles: WORKFLOW_ROLES },
      { label: 'All Tasks', path: '/tasks/all', icon: ClipboardList, roles: ['plant_manager', 'ops_manager'] },
      { label: 'Watch Tower', path: '/watchtower', icon: Gauge, roles: MGRS },
      { label: 'Daily Review', path: '/daily-review', icon: LayoutDashboard, roles: ['analyst', 'plant_manager', 'ops_manager'] },
      { label: 'Live Alarms', path: '/flags', icon: AlertTriangle, roles: [...MGRS, 'quality_manager'] },
    ],
  },
  {
    section: 'Production',
    entries: [
      { label: 'Sales Orders', path: '/po/list', icon: ClipboardList, roles: ['ops_manager', 'plant_manager', 'supervisor'] },
      { label: 'Track Progress', path: '/po/progress', icon: BarChart3, roles: ['ops_manager', 'plant_manager', 'supervisor'] },
      { label: 'Find a Job', path: '/jobs', icon: Search, roles: ['ops_manager', 'plant_manager', 'supervisor', 'quality_manager'] },
      { label: 'Work History', path: '/work-history', icon: History, roles: ['plant_manager', 'ops_manager', 'supervisor', 'quality_manager'] },
      {
        label: 'Dispatch',
        icon: Truck,
        children: [
          { label: 'Prepare Dispatch', path: '/dispatch/new', icon: Truck, roles: ['supervisor', 'ops_manager', 'plant_manager'] },
          { label: 'Dispatch History', path: '/dispatch-history', icon: ClipboardList, roles: ['ops_manager', 'plant_manager', 'supervisor'] },
        ],
      },
      { label: 'Review Discrepancies', path: '/dispatch/discrepancies', icon: AlertTriangle, roles: MGRS },
      { label: 'Makeup Jobs', path: '/jobs/makeup', icon: Layers, roles: ['plant_manager', 'ops_manager'] },
    ],
  },
  {
    section: 'Inventory',
    entries: [
      { label: 'Purchase Orders', path: '/purchasing', icon: ShoppingCart, roles: INV },
      { label: 'Inventory Value', path: '/inventory/valuation', icon: Wallet, roles: ['plant_manager'] },
      { label: 'Cash Flow', path: '/accounts', icon: Wallet, roles: ['plant_manager'] },
      {
        label: 'Raw Materials',
        icon: Boxes,
        children: [
          { label: 'Stock Levels', path: '/raw-materials', icon: Boxes, roles: INV },
          { label: 'Add/Update Stock', path: '/raw-materials/po', icon: PackagePlus, roles: INV },
          { label: 'Config', path: '/raw-materials/config', icon: Cog, roles: INV_CONFIG },
        ],
      },
      {
        label: 'Packing Materials',
        icon: Package,
        children: [
          { label: 'Stock Levels', path: '/materials', icon: Package, roles: INV },
          { label: 'Add/Update Stock', path: '/materials/po', icon: PackagePlus, roles: INV },
          { label: 'Config', path: '/materials/config', icon: Cog, roles: INV_CONFIG },
        ],
      },
      {
        label: 'Intermediate Goods',
        icon: Layers,
        children: [
          { label: 'Stock Levels', path: '/stock', icon: Layers, roles: INV },
          { label: 'Add/Update Stock', path: '/intake/intermediate', icon: PackagePlus, roles: INV_CONFIG },
          { label: 'Config', path: '/intermediate-goods/config', icon: Settings, roles: ['plant_manager', 'ops_manager', 'quality_manager', 'inventory_manager'] },
          { label: 'Intermediate Materials', path: '/intermediate-materials/config', icon: Cog, roles: INV_CONFIG },
        ],
      },
      {
        label: 'Finished Goods',
        icon: PackageCheck,
        children: [
          { label: 'Stock Levels', path: '/finished-goods', icon: PackageCheck, roles: ['inventory_manager', 'supervisor', 'plant_manager', 'ops_manager'] },
          { label: 'Add/Update White-Labels', path: '/intake/white-label', icon: PackagePlus, roles: ['inventory_manager', 'plant_manager', 'ops_manager'] },
          { label: 'Config', path: '/finished-goods/config', icon: Cog, roles: ['ops_manager', 'plant_manager'] },
        ],
      },
      {
        label: 'Consumables',
        icon: HardHat,
        children: [
          { label: 'Stock & Items', path: '/consumables', icon: HardHat, roles: CONSUMABLES },
          { label: 'Add/Update Stock', path: '/consumables/po', icon: PackagePlus, roles: CONSUMABLES },
        ],
      },
    ],
  },
  {
    section: 'Quality',
    entries: [
      { label: 'Quality Dashboard', path: '/quality', icon: Activity, roles: ['plant_manager', 'ops_manager', 'quality_manager', 'supervisor'] },
      { label: 'Incoming Inspection', path: '/quality/inspection', icon: ClipboardCheck, roles: ['quality_manager', 'plant_manager', 'ops_manager', 'inventory_manager'] },
      { label: 'Quality Specs', path: '/quality/specs', icon: SlidersHorizontal, roles: ['plant_manager', 'quality_manager'] },
      { label: 'Held Jobs', path: '/jobs/held', icon: PauseCircle, roles: ['ops_manager', 'plant_manager', 'quality_manager'] },
      { label: 'Lab Reports', path: '/quality/lab-reports', icon: FlaskConical, roles: ['plant_manager', 'ops_manager', 'quality_manager', 'supervisor'] },
      { label: 'Traceability', path: '/trace', icon: ScanSearch, roles: ['plant_manager', 'ops_manager', 'quality_manager', 'supervisor'] },
    ],
  },
  {
    section: 'Compliance',
    entries: [
      // Personal due list — open to EVERY role; a worker only ever sees the items assigned to them.
      { label: 'My Compliance', path: '/compliance', icon: ClipboardCheck, roles: ALL_ROLES, badgeKey: 'rework' },
      { label: 'Report an Incident', path: '/compliance/incident', icon: AlertOctagon, roles: ALL_ROLES },
      { label: 'To Verify', path: '/compliance/verify', icon: BadgeCheck, roles: VERIFIER_ROLES, badgeKey: 'toVerify' },
      // Registers + schedule setup are managerial (managers + supervisor + quality manager).
      { label: 'Compliance Dashboard', path: '/compliance/dashboard', icon: LayoutDashboard, roles: COMPLIANCE_MGR },
      { label: 'Maintenance & Repair', path: '/compliance/maintenance', icon: Wrench, roles: COMPLIANCE_MGR },
      { label: 'Hygiene', path: '/compliance/hygiene', icon: SprayCan, roles: COMPLIANCE_MGR },
      { label: 'Pest Control', path: '/compliance/pest', icon: Bug, roles: COMPLIANCE_MGR },
      { label: 'Schedules & Setup', path: '/compliance/setup', icon: CalendarClock, roles: COMPLIANCE_MGR },
    ],
  },
  {
    section: 'Productivity',
    entries: [
      { label: 'Expected Task Rates', path: '/watchtower/durations', icon: Gauge, roles: MGRS },
      { label: 'Observed Productivity', path: '/watchtower/rates', icon: BarChart3, roles: MGRS },
    ],
  },
  {
    section: 'Setup',
    entries: [
      { label: 'Users & Roles', path: '/admin/users', icon: Users, roles: ['plant_manager'] },
      { label: 'Vendors', path: '/vendors', icon: Building2, roles: ['plant_manager', 'ops_manager', 'supervisor', 'inventory_manager'] },
      { label: 'Company Profile', path: '/company', icon: Building2, roles: ['plant_manager'] },
      { label: 'Company Admin', path: '/admin', icon: Wrench, roles: ['plant_manager'] },
    ],
  },
]
