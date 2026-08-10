import 'dotenv/config'
import { connectDB } from './db'
import Organization from './models/Organization'
import { MIS_LINE_KEYS } from './services/pnlLines'

// Non-destructive: seed the detailed-P&L `misLine` tag onto each expense category IN PLACE, keeping
// every existing field (label, active, usableFor, costType, isTransfer). A category that already has
// a valid misLine is left as-is (idempotent / preserves manual edits). Run:
//   MONGODB_DB=mflow npx ts-node src/migrate-misline.ts millstory-bangalore

// Default category-key → P&L line. Wage/salary that payroll already books, and computed raw/packing,
// map to 'excluded' to avoid double-counting; `salary` → management_salary (non-payroll directors).
const DEFAULT_MISLINE: Record<string, string> = {
  raw_materials: 'excluded', packing_materials: 'excluded', wages: 'excluded', overtime: 'excluded',
  salary: 'management_salary',
  electricity: 'electricity', generator_diesel: 'electricity',
  inward_logistics: 'inward_logistics', outward_logistics: 'outward_logistics',
  advertisement_promotions: 'marketplace_ads', brand_building_costs: 'brand_building',
  factory_maintenance_repairs: 'repairs_maint', small_tools: 'repairs_maint', building_repairs: 'repairs_maint',
  testing_analysis: 'testing_analysis', office_supplies_stationary: 'office_expenses',
  rent: 'rent_utilities', services: 'consulting',
  inter_account_transfer: 'excluded', capex: 'excluded',
  customer_refund: 'sga_others', travel: 'sga_others', fuel: 'sga_others', misc: 'sga_others',
  consumables: 'sga_others', staff_welfare: 'sga_others', travel_lodging: 'sga_others', subscriptions: 'sga_others',
}

async function run() {
  const orgId = process.argv[2] || 'millstory-bangalore'
  await connectDB()
  const org = await Organization.findOne({ slug: orgId }).select('settings.expenseCategories').lean() as any
  if (!org) { console.error(`org not found: ${orgId}`); process.exit(1) }
  const cats = (org.settings?.expenseCategories ?? []) as any[]
  if (!cats.length) { console.log(`org ${orgId} has no categories`); process.exit(0) }

  const migrated = cats.map(c => {
    const existing = MIS_LINE_KEYS.includes(c.misLine) ? c.misLine : null
    const misLine = existing ?? DEFAULT_MISLINE[c.key] ?? 'sga_others'
    return { ...c, misLine }   // preserve every other field
  })

  await Organization.updateOne({ slug: orgId }, { $set: { 'settings.expenseCategories': migrated } })
  console.log(`org ${orgId}: seeded misLine on ${migrated.length} categories`)
  for (const m of migrated) console.log(`  ${m.key.padEnd(30)} → ${m.misLine}`)
  process.exit(0)
}

run()
