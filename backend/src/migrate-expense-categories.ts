import 'dotenv/config'
import { connectDB } from './db'
import Organization from './models/Organization'

// Non-destructive: for an org that already has an expenseCategories chart WITHOUT the new usableFor /
// costType fields, add them IN PLACE — same categories, same labels, same active flags. Preserves
// current dual visibility (both expense + reimbursement pickers) so nothing disappears; future-proofs
// System Admin edits (which now round-trip usableFor/costType). Run:
//   MONGODB_DB=mflow npx ts-node src/migrate-expense-categories.ts millstory-bangalore

// Obvious client-attributable (direct) product costs; everything else defaults to overhead. costType
// only feeds SP3 profitability (not built yet), so this is a safe starting guess Tahsin can refine.
const DIRECT_KEYS = new Set([
  'raw_materials', 'packing_materials', 'inward_logistics', 'outward_logistics',
])

async function run() {
  const orgId = process.argv[2] || 'millstory-bangalore'
  await connectDB()
  // .lean() so we see the TRUE stored fields, not schema-default-hydrated ones (usableFor default
  // ['expense'] would otherwise mask un-migrated rows and, if written, drop them from reimbursements).
  const org = await Organization.findOne({ slug: orgId }).select('settings.expenseCategories').lean() as any
  if (!org) { console.error(`org not found: ${orgId}`); process.exit(1) }
  const cats = (org.settings?.expenseCategories ?? []) as any[]
  if (!cats.length) { console.log(`org ${orgId} has no categories to migrate`); process.exit(0) }

  // Force explicit usableFor + costType on every category (idempotent). Preserve any usableFor already
  // set; otherwise default to BOTH pickers so nothing that's visible today disappears.
  const migrated = cats.map(c => ({
    key: c.key, label: c.label, active: c.active !== false,
    usableFor: Array.isArray(c.usableFor) && c.usableFor.length ? c.usableFor : ['expense', 'reimbursement'],
    costType: (c.costType === 'direct' || c.costType === 'overhead' || c.costType === 'excluded')
      ? c.costType : (DIRECT_KEYS.has(c.key) ? 'direct' : 'overhead'),
  }))

  await Organization.updateOne({ slug: orgId }, { $set: { 'settings.expenseCategories': migrated } })
  console.log(`org ${orgId}: wrote usableFor + costType on ${migrated.length} categories (none removed)`)
  console.log(`  direct: ${migrated.filter(m => m.costType === 'direct').map(m => m.key).join(', ') || '(none)'}`)
  process.exit(0)
}

run()
