import 'dotenv/config'
import { connectDB } from './db'
import Organization from './models/Organization'

// One-off: write the org's shared expense-category chart (usableFor + costType). Idempotent — refuses
// to overwrite an existing chart unless --force is passed. Scope: a single org (arg 1, default the
// live Bangalore org). Run: npx ts-node src/seed-expense-categories.ts [orgSlug] [--force]

const CHART = [
  // Reimbursement categories (the pre-existing five; fuel/travel/misc also usable as direct expenses).
  { key: 'travel',   label: 'Travel',   active: true, usableFor: ['reimbursement', 'expense'], costType: 'overhead' },
  { key: 'fuel',     label: 'Fuel',     active: true, usableFor: ['reimbursement', 'expense'], costType: 'overhead' },
  { key: 'supplies', label: 'Supplies', active: true, usableFor: ['reimbursement'],            costType: 'overhead' },
  { key: 'food',     label: 'Food',     active: true, usableFor: ['reimbursement'],            costType: 'overhead' },
  // Operating-expense (opex) starter set.
  { key: 'rent',                label: 'Rent',                  active: true, usableFor: ['expense'], costType: 'overhead' },
  { key: 'salaries',            label: 'Salaries',              active: true, usableFor: ['expense'], costType: 'overhead' },
  { key: 'utilities',           label: 'Utilities',             active: true, usableFor: ['expense'], costType: 'overhead' },
  { key: 'freight',             label: 'Freight',               active: true, usableFor: ['expense'], costType: 'direct'   },
  { key: 'bank_charges',        label: 'Bank charges',          active: true, usableFor: ['expense'], costType: 'overhead' },
  { key: 'repairs_maintenance', label: 'Repairs & maintenance', active: true, usableFor: ['expense'], costType: 'overhead' },
  { key: 'gst_taxes',           label: 'GST / Taxes',           active: true, usableFor: ['expense'], costType: 'excluded' },
  { key: 'misc',                label: 'Misc',                  active: true, usableFor: ['reimbursement', 'expense'], costType: 'overhead' },
]

async function run() {
  const orgId = process.argv[2] && !process.argv[2].startsWith('--') ? process.argv[2] : 'millstory-bangalore'
  const force = process.argv.includes('--force')
  await connectDB()
  const org = await Organization.findOne({ slug: orgId }) as any
  if (!org) { console.error(`org not found: ${orgId}`); process.exit(1) }
  const existing = org.settings?.expenseCategories ?? []
  if (existing.length && !force) {
    console.log(`org ${orgId} already has ${existing.length} categories — pass --force to overwrite`)
    process.exit(0)
  }
  await Organization.updateOne({ slug: orgId }, { $set: { 'settings.expenseCategories': CHART } })
  console.log(`seeded ${CHART.length} expense categories for ${orgId}`)
  process.exit(0)
}

run()
