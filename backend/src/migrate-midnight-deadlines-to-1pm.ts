// One-off: legacy delivery deadlines were entered date-only and stored at midnight UTC (= 05:30 IST),
// which makes a PO "due today" flip to overdue at dawn. Normalize any deadline stored at exactly
// 00:00:00.000 UTC to 1:00 PM IST of the same IST calendar day — matching the new dispatch-target
// default. Touches ProductionJob.deliveryDeadline + PoDraft.dispatchTargetDate. Idempotent (a 1 PM IST
// value is not midnight-UTC, so re-running skips it). Scoped to one org. --apply to write.
import 'dotenv/config'
import mongoose from 'mongoose'

const IST_MS = 5.5 * 60 * 60 * 1000
const DAY_MS = 24 * 60 * 60 * 1000
function startOfIstDay(d: Date): Date {
  const ist = new Date(d.getTime() + IST_MS)
  const m = Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate())
  return new Date(m - IST_MS)
}
const isMidnightUtc = (d: Date) => d.getTime() % DAY_MS === 0
const to1pmIst = (d: Date) => new Date(startOfIstDay(d).getTime() + 13 * 60 * 60 * 1000)
const IST = (d: Date) => d.toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })

async function main() {
  const apply = process.argv.includes('--apply')
  const orgId = process.env.MIGRATE_ORG || 'millstory-bangalore'
  await mongoose.connect(process.env.MONGODB_URI!, { dbName: process.env.MONGODB_DB || 'mflow' })
  console.log(`db "${mongoose.connection.name}", org "${orgId}", ${apply ? 'APPLY' : 'DRY RUN'}\n`)

  const specs: { coll: string; field: string }[] = [
    { coll: 'productionjobs', field: 'deliveryDeadline' },
    { coll: 'podrafts', field: 'dispatchTargetDate' },
  ]
  for (const { coll, field } of specs) {
    const c = mongoose.connection.collection(coll)
    const docs = await c.find({ orgId, [field]: { $ne: null } }).project({ [field]: 1, shortId: 1, poNumber: 1 }).toArray()
    let changed = 0
    for (const d of docs) {
      const cur = new Date(d[field])
      if (!isMidnightUtc(cur)) continue
      const nw = to1pmIst(cur)
      console.log(`  ${coll} ${d.poNumber ?? d.shortId ?? d._id}: ${IST(cur)} -> ${IST(nw)}`)
      if (apply) await c.updateOne({ _id: d._id }, { $set: { [field]: nw } })
      changed++
    }
    console.log(`  ${coll}.${field}: ${changed} of ${docs.length} normalized\n`)
  }
  console.log(apply ? 'Applied.' : 'Dry run — re-run with --apply to write.')
  await mongoose.disconnect()
}
main().catch(e => { console.error(e); process.exit(1) })
