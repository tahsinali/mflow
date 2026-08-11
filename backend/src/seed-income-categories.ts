import 'dotenv/config'
import { connectDB } from './db'
import Organization from './models/Organization'

// `activity` = cash-flow statement section. Client receipts / other income / interest received →
// operating; loan draws + owner capital in → financing; asset sales → investing.
export const INCOME = [
  { key: 'client_receipts', label: 'Client receipts', active: true, isTransfer: false, activity: 'operating' },
  { key: 'other_income', label: 'Other income', active: true, isTransfer: false, activity: 'operating' },
  { key: 'capital_loan_in', label: 'Capital / Loan in', active: true, isTransfer: false, activity: 'financing' },
  { key: 'interest', label: 'Interest', active: true, isTransfer: false, activity: 'operating' },
  { key: 'inter_account_transfer', label: 'Inter-account transfer', active: true, isTransfer: true, activity: 'operating' },
  { key: 'asset_sale', label: 'Asset sale', active: true, isTransfer: false, activity: 'investing' },
  { key: 'owner_capital_in', label: 'Owner capital in', active: true, isTransfer: false, activity: 'financing' },
]

async function main() {
  const orgId = process.argv[2]
  const force = process.argv.includes('--force')
  if (!orgId) { console.error('usage: ts-node src/seed-income-categories.ts <orgId> [--force]'); process.exit(1) }
  await connectDB()
  const org = await Organization.findOne({ slug: orgId }) as any
  if (!org) { console.error('org not found:', orgId); process.exit(1) }
  const existing = org.settings?.incomeCategories ?? []
  if (existing.length && !force) { console.log(`incomeCategories already set (${existing.length}); use --force to overwrite`); process.exit(0) }
  org.set('settings.incomeCategories', INCOME)
  // Ensure a transfer expense category exists too (for the out-side of inter-account transfers).
  const exp = org.settings?.expenseCategories ?? []
  if (!exp.some((c: any) => c.isTransfer)) {
    org.set('settings.expenseCategories', [...exp, { key: 'inter_account_transfer', label: 'Inter-account transfer', active: true, usableFor: ['expense'], costType: 'excluded', isTransfer: true }])
  }
  await org.save()
  console.log(`Seeded ${INCOME.length} income categories for ${orgId}`)
  process.exit(0)
}
// Only run as a CLI; importing for INCOME is side-effect-free.
if (require.main === module) main().catch(e => { console.error(e); process.exit(1) })
