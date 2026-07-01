import {
  ListChecks,
  Factory,
  ClipboardList,
  Boxes,
  Package,
  Users,
  Building2,
  Settings,
  Wrench,
  PauseCircle,
  Truck,
  Cog,
  AlertTriangle,
  ScanSearch,
  Gauge,
  Wallet,
  BarChart3,
  PackageCheck,
  PackagePlus,
} from 'lucide-react'
import type { LucideIcon } from 'lucide-react'
import type { Role } from '../auth/AuthContext'

export type Section = 'Work' | 'Production' | 'Inventory' | 'Quality' | 'Track $' | 'Admin'

export interface NavItem {
  label: string
  path: string
  icon: LucideIcon
  section: Section
  roles: Role[]
}

const ALL_ROLES: Role[] = [
  'plant_manager', 'ops_manager', 'quality_manager', 'supervisor',
  'inventory_manager', 'miller', 'siever', 'packer', 'dispatcher',
]

// Single source of truth for the drawer. M2–M6 add one line each.
// Section order here is the order sections render in the drawer.
export const NAV_ITEMS: NavItem[] = [
  // Work
  { label: 'Watch Tower', path: '/watchtower', icon: Gauge, section: 'Work', roles: ['plant_manager', 'ops_manager'] },
  { label: 'Live Alarms', path: '/flags', icon: AlertTriangle, section: 'Work', roles: ['plant_manager', 'ops_manager'] },
  { label: 'My Tasks', path: '/tasks', icon: ListChecks, section: 'Work', roles: ALL_ROLES },

  // Production
  { label: 'Purchase Orders', path: '/po/list', icon: ClipboardList, section: 'Production', roles: ['ops_manager', 'plant_manager', 'supervisor'] },
  { label: 'Track PO Progress', path: '/po/progress', icon: BarChart3, section: 'Production', roles: ['ops_manager', 'plant_manager', 'supervisor'] },
  { label: 'Create Challan', path: '/challans/new', icon: Truck, section: 'Production', roles: ['dispatcher', 'packer', 'ops_manager', 'plant_manager'] },
  { label: 'Create Ad-hoc Jobs', path: '/jobs/new', icon: Factory, section: 'Production', roles: ['ops_manager', 'plant_manager'] },
  { label: 'Review Discrepancies', path: '/challans/discrepancies', icon: AlertTriangle, section: 'Production', roles: ['ops_manager', 'plant_manager'] },
  { label: 'Review Held Jobs', path: '/jobs/held', icon: PauseCircle, section: 'Production', roles: ['ops_manager', 'plant_manager', 'quality_manager'] },
  { label: 'GRN Reconciliation', path: '/grn', icon: PackageCheck, section: 'Production', roles: ['ops_manager', 'plant_manager'] },

  // Inventory
  { label: 'Raw Materials Stock', path: '/raw-materials', icon: Boxes, section: 'Inventory', roles: ['inventory_manager', 'supervisor', 'plant_manager'] },
  { label: 'Ingest Intermediate Goods', path: '/intake/intermediate', icon: Truck, section: 'Inventory', roles: ['inventory_manager', 'plant_manager'] },
  { label: 'Ingest White-Labeled Goods', path: '/intake/white-label', icon: PackagePlus, section: 'Inventory', roles: ['inventory_manager', 'plant_manager', 'ops_manager'] },
  { label: 'Packing Materials Stock', path: '/materials', icon: Package, section: 'Inventory', roles: ['inventory_manager', 'supervisor', 'plant_manager'] },
  { label: 'Intermediate Goods Stock', path: '/stock', icon: Boxes, section: 'Inventory', roles: ['inventory_manager', 'supervisor', 'plant_manager'] },
  { label: 'Finished Goods Stock', path: '/finished-goods', icon: PackageCheck, section: 'Inventory', roles: ['inventory_manager', 'supervisor', 'plant_manager', 'ops_manager'] },
  { label: 'Raw Material POs', path: '/raw-materials/po', icon: Truck, section: 'Inventory', roles: ['inventory_manager', 'supervisor', 'plant_manager'] },
  { label: 'Packing Material POs', path: '/materials/po', icon: Truck, section: 'Inventory', roles: ['inventory_manager', 'supervisor', 'plant_manager'] },

  // Quality
  { label: 'Traceability', path: '/trace', icon: ScanSearch, section: 'Quality', roles: ['plant_manager', 'ops_manager', 'quality_manager', 'supervisor'] },

  // Track $
  { label: 'Inventory Value', path: '/inventory/valuation', icon: Wallet, section: 'Track $', roles: ['plant_manager', 'ops_manager'] },
  { label: 'Finished Goods Value', path: '/finished-goods/value', icon: BarChart3, section: 'Track $', roles: ['plant_manager', 'ops_manager'] },

  // Admin
  { label: 'Task Durations', path: '/watchtower/durations', icon: Gauge, section: 'Admin', roles: ['plant_manager', 'ops_manager'] },
  { label: 'Task Rates', path: '/watchtower/rates', icon: Gauge, section: 'Admin', roles: ['plant_manager', 'ops_manager'] },
  { label: 'Raw Materials Config', path: '/raw-materials/config', icon: Cog, section: 'Admin', roles: ['inventory_manager', 'plant_manager'] },
  { label: 'Packing Materials Config', path: '/materials/config', icon: Cog, section: 'Admin', roles: ['inventory_manager', 'plant_manager'] },
  { label: 'Intermediate Goods Config', path: '/config', icon: Settings, section: 'Admin', roles: ['plant_manager', 'quality_manager'] },
  { label: 'Finished Goods Config', path: '/finished-goods/config', icon: Boxes, section: 'Admin', roles: ['ops_manager', 'plant_manager'] },
  { label: 'Users & Roles', path: '/admin/users', icon: Users, section: 'Admin', roles: ['plant_manager'] },
  { label: 'Company Profile', path: '/company', icon: Building2, section: 'Admin', roles: ['plant_manager'] },
  { label: 'Company Admin', path: '/admin', icon: Wrench, section: 'Admin', roles: ['plant_manager'] },
]

// Render order of sections in the drawer.
export const SECTION_ORDER: Section[] = ['Work', 'Production', 'Inventory', 'Quality', 'Track $', 'Admin']
