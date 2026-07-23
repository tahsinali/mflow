import 'dotenv/config'
import { connectDB } from './db'
import AccountEntry from './models/AccountEntry'
import Expense from './models/Expense'

// One-off backfill: existing expense-sourced ledger entries created before the naming fix show the
// generic party.name "Expense". Re-derive a meaningful name from the linked Expense
// (payee → purpose → first line's categoryLabel). Scoped to one org; only touches entries still named
// "Expense". Run: MONGODB_DB=mflow npx ts-node src/migrate-expense-entry-names.ts millstory-bangalore

async function run() {
  const orgId = process.argv[2] || 'millstory-bangalore'
  await connectDB()
  const entries = await AccountEntry.find({ orgId, 'source.kind': 'expense', 'party.name': 'Expense' }) as any[]
  let fixed = 0
  for (const e of entries) {
    const exp = await Expense.findById(e.source.id).select('payee purpose lines').lean() as any
    if (!exp) continue
    const name = exp.payee || exp.purpose || exp.lines?.[0]?.categoryLabel || 'Expense'
    if (name === 'Expense') continue
    e.set('party', { name })
    e.set('source', { ...e.source.toObject(), ref: `Expense · ${name}` })
    await e.save()
    fixed++
  }
  console.log(`org ${orgId}: renamed ${fixed}/${entries.length} generic "Expense" ledger entries`)
  process.exit(0)
}

run()
