import 'dotenv/config'
import { connectDB } from './db'
import Organization from './models/Organization'

// One-off: write the org's shared expense-category chart (usableFor + costType). Idempotent — refuses
// to overwrite an existing chart unless --force is passed. Scope: a single org (arg 1, default the
// live Bangalore org). Run: npx ts-node src/seed-expense-categories.ts [orgSlug] [--force]

// `activity` = cash-flow statement section (services/cashFlowStatement.ts), orthogonal to costType.
// US-GAAP classification: opex + taxes paid + INTEREST PAID → operating; capex → investing;
// loan principal repayment + owner drawings → financing. (Interest paid is Operating under US GAAP —
// only IFRS permits Financing.) The `excluded` costType on the finance/capex lines keeps them out of
// the accrual EBITDA MIS; `activity` is what routes them in the cash report.
export const CHART = [
  // Reimbursement categories (the pre-existing five; fuel/travel/misc also usable as direct expenses).
  { key: 'travel',   label: 'Travel',   active: true, usableFor: ['reimbursement', 'expense'], costType: 'overhead', activity: 'operating' },
  { key: 'fuel',     label: 'Fuel',     active: true, usableFor: ['reimbursement', 'expense'], costType: 'overhead', activity: 'operating' },
  { key: 'supplies', label: 'Supplies', active: true, usableFor: ['reimbursement'],            costType: 'overhead', activity: 'operating' },
  { key: 'food',     label: 'Food',     active: true, usableFor: ['reimbursement'],            costType: 'overhead', activity: 'operating' },
  // Operating-expense (opex) starter set.
  { key: 'rent',                label: 'Rent',                  active: true, usableFor: ['expense'], costType: 'overhead', activity: 'operating' },
  { key: 'salaries',            label: 'Salaries',              active: true, usableFor: ['expense'], costType: 'overhead', activity: 'operating' },
  { key: 'utilities',           label: 'Utilities',             active: true, usableFor: ['expense'], costType: 'overhead', activity: 'operating' },
  { key: 'freight',             label: 'Freight',               active: true, usableFor: ['expense'], costType: 'direct',   activity: 'operating' },
  { key: 'bank_charges',        label: 'Bank charges',          active: true, usableFor: ['expense'], costType: 'overhead', activity: 'operating' },
  { key: 'repairs_maintenance', label: 'Repairs & maintenance', active: true, usableFor: ['expense'], costType: 'overhead', activity: 'operating' },
  { key: 'gst_taxes',           label: 'GST / Taxes',           active: true, usableFor: ['expense'], costType: 'excluded', misLine: 'excluded', activity: 'operating' },
  { key: 'misc',                label: 'Misc',                  active: true, usableFor: ['reimbursement', 'expense'], costType: 'overhead', activity: 'operating' },
  // Cash-flow-only categories (below-EBITDA, so costType + misLine 'excluded'): investing + financing.
  { key: 'capex',          label: 'Capex',          active: true, usableFor: ['expense'], costType: 'excluded', misLine: 'excluded', activity: 'investing' },
  { key: 'loan_repayment', label: 'Loan repayment', active: true, usableFor: ['expense'], costType: 'excluded', misLine: 'excluded', activity: 'financing' },
  { key: 'interest_paid',  label: 'Interest paid',  active: true, usableFor: ['expense'], costType: 'excluded', misLine: 'excluded', activity: 'operating' },
  // Paying staff back for an approved claim. 'Excluded' as a category because services/reimbursementPay.ts counts it.
  { key: 'reimbursement', label: 'Reimbursement', active: true, usableFor: ['expense'], costType: 'excluded', misLine: 'excluded', activity: 'operating' },
  { key: 'owner_drawings', label: 'Owner drawings', active: true, usableFor: ['expense'], costType: 'excluded', misLine: 'excluded', activity: 'financing' },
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

// Only run as a CLI (ts-node src/seed-expense-categories.ts …); importing for CHART is side-effect-free.
if (require.main === module) run()
