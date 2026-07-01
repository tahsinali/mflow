// One-off: migrate TaskDurationConfig from flat { expectedMinutes } to the linear model
// { setupMinutes, perUnitMinutes }. Old flat override → setupMinutes, perUnitMinutes 0
// (identical behavior at any volume until a rate is set). Idempotent; --apply to write.
import 'dotenv/config'
import { connectDB } from './db'
import mongoose from 'mongoose'

async function main() {
  const apply = process.argv.includes('--apply')
  await connectDB()
  const coll = mongoose.connection.collection('taskdurationconfigs')
  const docs = await coll.find({ expectedMinutes: { $exists: true } }).toArray()
  console.log(`Found ${docs.length} config docs with legacy expectedMinutes`)
  for (const d of docs) {
    const setupMinutes = Number(d.expectedMinutes) || 0
    console.log(`  ${d.orgId} / ${d.taskType}: expectedMinutes ${d.expectedMinutes} → setupMinutes ${setupMinutes}, perUnitMinutes 0`)
    if (apply) {
      await coll.updateOne(
        { _id: d._id },
        { $set: { setupMinutes, perUnitMinutes: Number(d.perUnitMinutes) || 0 }, $unset: { expectedMinutes: '' } },
      )
    }
  }
  console.log(apply ? 'Applied.' : 'Dry run — re-run with --apply to write.')
  await mongoose.disconnect()
}

main().catch(e => { console.error(e); process.exit(1) })
