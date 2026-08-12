import 'dotenv/config'
import { connectDB } from './db'
import Organization from './models/Organization'
import { CHART } from './seed-expense-categories'
import { INCOME } from './seed-income-categories'

// Safe, ADDITIVE, idempotent migration to make an existing org's bank categories cash-flow-ready.
// Unlike `seed-expense-categories --force` (which OVERWRITES the whole chart and would drop the
// misLine mappings set for the MIS), this:
//   1. sets `activity` on every existing category — keeping an admin's explicit choice if already set,
//      else the canonical default for that key (from the seeds), else 'operating';
//   2. APPENDS only the cash-flow-ENGINE categories a normal chart structurally lacks — the
//      investing/financing/interest lines (capex/loan_repayment/interest_paid/owner_drawings;
//      capital_loan_in/asset_sale/owner_capital_in) — and ONLY those that are missing by key;
//   3. preserves every other field (label/costType/misLine/usableFor/isTransfer/active) untouched.
// It deliberately does NOT append the generic opex seeds (supplies/food/salaries/utilities/freight/
// bank_charges/repairs_maintenance/gst_taxes) or client_receipts: an org with its own curated chart
// (salary, building_repairs, channel income cats, …) already covers those, so adding generic
// duplicates would only clutter it.
// Dry-run by default — prints the plan. Pass --apply to write. Scope: ONE org (arg 1).
// Run: npx ts-node src/migrate-cashflow-activity.ts <orgSlug> [--apply]

const ACTIVITIES = ['operating', 'investing', 'financing']
const expDefault = new Map(CHART.map(c => [c.key, (c as any).activity as string]))
const incDefault = new Map(INCOME.map(c => [c.key, (c as any).activity as string]))

// The only keys ever appended (if missing). Everything else in the seeds is opex an existing chart
// already has an equivalent for. capex/capital_loan_in are usually already present → set, not added.
// gst_taxes is included so tax payments have an Operating home — otherwise they fall to untagged
// (a cash statement with GST-inclusive receipts needs the offsetting tax outflow to net correctly).
const CF_EXPENSE = new Set(['capex', 'loan_repayment', 'interest_paid', 'owner_drawings', 'gst_taxes'])
const CF_INCOME = new Set(['capital_loan_in', 'asset_sale', 'owner_capital_in'])
const cfExpenseSeed = CHART.filter(c => CF_EXPENSE.has(c.key))
const cfIncomeSeed = INCOME.filter(c => CF_INCOME.has(c.key))

function reconcile(existing: any[], seed: any[], defaults: Map<string, string>) {
  const byKey = new Map(existing.map(c => [c.key, c]))
  const changes: string[] = []
  const out = existing.map(c => {
    // Keep a valid admin-set activity; otherwise fall to the canonical default for the key, then operating.
    const next = ACTIVITIES.includes(c.activity) ? c.activity : (defaults.get(c.key) ?? 'operating')
    if (c.activity !== next) changes.push(`  set ${c.key} → activity:${next}${c.activity ? ` (was ${c.activity})` : ''}`)
    return { ...c, activity: next }
  })
  for (const s of seed) {
    if (!byKey.has(s.key)) { out.push({ ...s }); changes.push(`  + add ${s.key} (activity:${(s as any).activity})`) }
  }
  return { out, changes }
}

async function run() {
  const orgId = process.argv[2]
  const apply = process.argv.includes('--apply')
  if (!orgId || orgId.startsWith('--')) { console.error('usage: ts-node src/migrate-cashflow-activity.ts <orgSlug> [--apply]'); process.exit(1) }
  await connectDB()
  const org = await Organization.findOne({ slug: orgId }).lean() as any
  if (!org) { console.error('org not found:', orgId); process.exit(1) }

  const exp = reconcile(org.settings?.expenseCategories ?? [], cfExpenseSeed, expDefault)
  const inc = reconcile(org.settings?.incomeCategories ?? [], cfIncomeSeed, incDefault)

  console.log(`\n[${orgId}] expense categories (${exp.out.length}):`)
  console.log(exp.changes.length ? exp.changes.join('\n') : '  (no changes)')
  console.log(`\n[${orgId}] income categories (${inc.out.length}):`)
  console.log(inc.changes.length ? inc.changes.join('\n') : '  (no changes)')

  if (!apply) { console.log('\nDRY RUN — pass --apply to write.'); process.exit(0) }
  await Organization.updateOne({ slug: orgId }, { $set: {
    'settings.expenseCategories': exp.out,
    'settings.incomeCategories': inc.out,
  } })
  console.log('\n✓ applied.')
  process.exit(0)
}

if (require.main === module) run().catch(e => { console.error(e); process.exit(1) })
