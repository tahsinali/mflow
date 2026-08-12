// Purge phantom flour-pool StockAdjustment rows for repack/outsourced varieties.
//
// Repack/outsourced products' stock lives in the raw-material ledger, not the flour pool. Historically
// the "Adjust Milled Flour Stock" form let managers pour corrections into a phantom flour-pool bucket
// keyed by those varieties' grainVariety. computeStock now ignores those keys, so these rows are inert
// — this deletes them so they can't resurface and so the DB matches reality.
//
// Run (dry-run):  cd backend && MONGODB_DB=mflow npx ts-node src/purge-phantom-flour-adjustments.ts <orgId>
// Run (commit):   cd backend && MONGODB_DB=mflow npx ts-node src/purge-phantom-flour-adjustments.ts <orgId> --commit
import 'dotenv/config'
import mongoose from 'mongoose'
import StockAdjustment from './models/StockAdjustment'
import { nonMilledVarietySet } from './services/milledVarieties'

async function main() {
  const orgId = process.argv[2]
  const commit = process.argv.includes('--commit')
  if (!orgId) throw new Error('usage: purge-phantom-flour-adjustments <orgId> [--commit]')

  await mongoose.connect(process.env.MONGODB_URI!, { dbName: process.env.MONGODB_DB })

  const nonMilled = [...await nonMilledVarietySet(orgId)]
  if (!nonMilled.length) {
    console.log(`No non-milled (repack/outsourced) varieties for org "${orgId}". Nothing to purge.`)
    await mongoose.disconnect()
    return
  }

  const filter = { orgId, grainVariety: { $in: nonMilled } }
  const rows = await StockAdjustment.find(filter).select('grainVariety deltaKg reason').lean() as
    { grainVariety: string; deltaKg: number; reason: string }[]

  const byVariety: Record<string, { rows: number; netKg: number }> = {}
  for (const r of rows) {
    const b = (byVariety[r.grainVariety] ??= { rows: 0, netKg: 0 })
    b.rows += 1
    b.netKg += r.deltaKg
  }

  console.log(`Org: ${orgId}`)
  console.log(`Non-milled varieties (${nonMilled.length}):`, nonMilled.sort().join(', '))
  console.log(`Phantom flour-pool StockAdjustment rows to remove: ${rows.length}`)
  console.table(byVariety)

  if (commit) {
    const res = await StockAdjustment.deleteMany(filter)
    console.log(`DELETED ${res.deletedCount} rows.`)
  } else {
    console.log('DRY RUN — re-run with --commit to delete.')
  }
  await mongoose.disconnect()
}

main().catch(e => { console.error(e); process.exit(1) })
