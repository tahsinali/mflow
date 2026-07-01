import 'dotenv/config'
import mongoose from 'mongoose'
import FinishedGoodsLot from './models/FinishedGoodsLot'

// One-off migration: replace the legacy plain-unique { orgId, jobId } index on finishedgoodslots
// with the partial-unique one (jobId present only) that white-label (job-less) lots require.
// Safe: dropping a unique constraint never loses data; the partial rebuild can't conflict because
// the old unique already guaranteed no dup { orgId, jobId } among jobId-present docs.
;(async () => {
  await mongoose.connect(process.env.MONGODB_URI as string)
  const db = mongoose.connection.db
  if (!db) throw new Error('no db handle after connect')
  const col = db.collection('finishedgoodslots')

  const before = await col.indexes()
  console.log('BEFORE:')
  for (const i of before) console.log('  ', JSON.stringify({ name: i.name, key: i.key, unique: i.unique ?? false, partial: i.partialFilterExpression ?? null }))

  const jobless = await col.countDocuments({ jobId: { $exists: false } })
  console.log(`job-less lots currently in collection: ${jobless} (informational)`)

  const hasLegacy = before.some(i => i.name === 'orgId_1_jobId_1' && !i.partialFilterExpression)
  if (hasLegacy) {
    await col.dropIndex('orgId_1_jobId_1')
    console.log('DROPPED legacy orgId_1_jobId_1')
  } else {
    console.log('legacy orgId_1_jobId_1 not present (already migrated) — skipping drop')
  }

  // Rebuild indexes from the schema definition (creates the partial-unique index).
  await FinishedGoodsLot.syncIndexes()
  console.log('syncIndexes() done')

  const after = await col.indexes()
  console.log('AFTER:')
  for (const i of after) console.log('  ', JSON.stringify({ name: i.name, key: i.key, unique: i.unique ?? false, partial: i.partialFilterExpression ?? null }))

  const ok = after.some(i => i.name === 'orgId_1_jobId_1' && i.unique && i.partialFilterExpression)
  console.log(ok ? 'RESULT: OK — partial unique index in place' : 'RESULT: WARN — expected partial unique index not found')

  await mongoose.disconnect()
})().catch(e => { console.error('MIGRATION ERROR:', e.message); process.exit(1) })
