import { connectDB } from './db'
import mongoose from 'mongoose'
import Counter from './models/Counter'

// One-off: seed the new rolling per-(org, variety) short-id counters from the retired weekly counters.
// Old keys: shortid:<org>:<CODE>:<YYYYMMDD>. New key: shortid:<org>:<CODE>. We set the new counter to the
// MAX sequence ever reached in any single week for that code, so the next assigned number is strictly
// above every number currently in use — no new code collides with a still-open job on cutover.
// Run: MONGODB_DB=mflow MIGRATE_ORG=millstory-bangalore npx ts-node -r dotenv/config src/migrate-shortid-counters.ts
async function main() {
  const org = process.env.MIGRATE_ORG || 'millstory-bangalore'
  await connectDB()
  const weekly = await Counter.find({ key: { $regex: `^shortid:${org}:[A-Z0-9]{2,}:\\d{8}$` } }).lean()
  const maxByCode = new Map<string, number>()
  for (const c of weekly) {
    const code = (c as any).key.split(':')[2] as string
    maxByCode.set(code, Math.max(maxByCode.get(code) ?? 0, Number((c as any).seq) || 0))
  }
  if (maxByCode.size === 0) { console.log(`No weekly short-id counters found for org ${org}. New counters will start at 1.`); return }
  for (const [code, maxSeq] of maxByCode) {
    const key = `shortid:${org}:${code}`
    await Counter.findOneAndUpdate({ key }, { $set: { seq: maxSeq } }, { upsert: true })
    console.log(`seeded ${key} -> seq ${maxSeq} (next code ${code}-${(maxSeq % 99) + 1})`)
  }
  console.log(`Done: seeded ${maxByCode.size} variety counter(s) for org ${org}.`)
}

main().then(() => mongoose.disconnect()).catch(async e => { console.error(e); await mongoose.disconnect(); process.exit(1) })
