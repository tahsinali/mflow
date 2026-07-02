// One-off backfill: name each consolidated PO run after every member PO ("PO-A + PO-B").
// Historically a run's poNumber was set from the FIRST member only and never updated as more POs
// were added, so multi-PO Sales Orders dropped the other numbers from their name. This recomputes
// the name from sourcePos and propagates the joined value to the jobs the run created.
//
// Label only — sourcePos and each job's sourceAllocations (what the dispatch split + GRN po-match
// rely on) are UNTOUCHED. Idempotent (a run already named "A + B" is skipped). Scoped to one org.
// Dry run by default; pass --apply to write. Override org with MIGRATE_ORG, db with MONGODB_DB.
import 'dotenv/config'
import mongoose from 'mongoose'

// Mirror of routes/po.ts runPoNumber — every member PO number, joined.
function runPoNumber(sourcePos: any[]): string | undefined {
  const nums = (sourcePos ?? []).map(s => s?.poNumber).filter(Boolean) as string[]
  return nums.length ? nums.join(' + ') : undefined
}

async function main() {
  const apply = process.argv.includes('--apply')
  const orgId = process.env.MIGRATE_ORG || 'millstory-bangalore'
  await mongoose.connect(process.env.MONGODB_URI!, { dbName: process.env.MONGODB_DB || 'mflow' })
  console.log(`db "${mongoose.connection.name}", org "${orgId}", ${apply ? 'APPLY' : 'DRY RUN'}\n`)

  const drafts = mongoose.connection.collection('podrafts')
  const jobs = mongoose.connection.collection('productionjobs')

  // Only runs with ≥2 member POs can carry a stale, first-PO-only name.
  const docs = await drafts.find({ orgId, 'sourcePos.1': { $exists: true } })
    .project({ poNumber: 1, sourcePos: 1, createdJobIds: 1 }).toArray()

  let runChanged = 0, jobChanged = 0
  for (const d of docs) {
    const joined = runPoNumber(d.sourcePos)
    if (!joined || joined === d.poNumber) continue   // idempotent skip
    console.log(`  run ${d._id}: "${d.poNumber ?? '—'}" -> "${joined}"`)
    if (apply) await drafts.updateOne({ _id: d._id }, { $set: { poNumber: joined } })
    runChanged++

    const jobIds = ((d.createdJobIds as any[]) ?? []).filter(Boolean)
    const jobFilter = { orgId, _id: { $in: jobIds }, poNumber: { $ne: joined } }
    if (!jobIds.length) continue
    if (apply) {
      const r = await jobs.updateMany(jobFilter, { $set: { poNumber: joined } })
      jobChanged += r.modifiedCount
    } else {
      const n = await jobs.countDocuments(jobFilter)
      if (n) console.log(`    -> ${n} job(s) to rename`)
      jobChanged += n
    }
  }

  console.log(`\n${runChanged} run(s), ${jobChanged} job(s) ${apply ? 'updated' : 'to update'}.`)
  console.log(apply ? 'Applied.' : 'Dry run — re-run with --apply to write.')
  await mongoose.disconnect()
}
main().catch(e => { console.error(e); process.exit(1) })
