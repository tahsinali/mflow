// One-off: resolve orphaned `compliance_overdue` flags. That alarm type was retired when the
// compliance sweep switched to named per-person `compliance_fail` alarms — nothing emits or resolves
// it anymore, and it is not retention-exempt, so open ones would linger on the board for up to 90
// days. Read-only by default; pass --commit to write. Run against prod with MONGODB_DB=mflow.
import 'dotenv/config'
import mongoose from 'mongoose'
import SystemFlag from './models/SystemFlag'

async function main() {
  const commit = process.argv.includes('--commit')
  const uri = process.env.MONGODB_URI!
  const dbName = process.env.MONGODB_DB
  await mongoose.connect(uri, dbName ? { dbName } : {})
  console.log(`Connected to db: ${dbName ?? '(uri default)'} — mode: ${commit ? 'COMMIT' : 'DRY RUN'}`)

  const filter = { type: 'compliance_overdue', status: 'open' as const }
  const byOrg = await SystemFlag.aggregate([
    { $match: filter },
    { $group: { _id: '$orgId', count: { $sum: 1 } } },
    { $sort: { _id: 1 } },
  ])
  const total = byOrg.reduce((n, r) => n + r.count, 0)
  console.log(`Open compliance_overdue flags: ${total}`)
  for (const r of byOrg) console.log(`  ${r._id}: ${r.count}`)

  if (commit && total > 0) {
    const res = await SystemFlag.updateMany(filter, {
      $set: { status: 'resolved', resolvedBy: 'system', resolvedAt: new Date() },
    })
    console.log(`Resolved ${res.modifiedCount} flag(s).`)
  } else if (!commit) {
    console.log('Dry run — re-run with --commit to resolve.')
  }
  await mongoose.disconnect()
}

main().catch(e => { console.error(e); process.exit(1) })
