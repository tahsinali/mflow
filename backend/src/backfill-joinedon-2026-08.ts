import 'dotenv/config'
import mongoose from 'mongoose'
import { connectDB } from './db'
import User from './models/User'

// One-off: backfill joinedOn for the 18 enrolled millstory-bangalore workers the Phase-0 audit
// (audit-joinedOn-coverage.ts) found missing it, before the Phase 1 roster pivot lands. Without
// this, every one of them silently drops off the roster the moment enrolment starts reading
// User.joinedOn instead of WorkerWage rows.
//
// Same convention as seed-hr-workers.ts: joinedOn = 2026-08-01T00:00:00.000Z, the month payroll
// accounting starts. This is NOT their real hire date — it only gates future-month roster
// inclusion, and no PayrollMonth has ever closed, so nothing retroactive depends on it.
//
// Dry run (default) writes nothing:
//   MONGODB_DB=mflow npx ts-node src/backfill-joinedon-2026-08.ts
// Apply:
//   MONGODB_DB=mflow npx ts-node src/backfill-joinedon-2026-08.ts --apply

const ORG_ID = 'millstory-bangalore'
const JOINED_ON = new Date('2026-08-01T00:00:00.000Z')
const APPLY = process.argv.includes('--apply')

// Exact userIds (Firebase uid) from the 2026-08-17 prod audit — scoped deliberately, not "everyone
// missing joinedOn," so a worker added after this audit is never silently touched by a stale re-run.
const TARGET_USER_IDS = [
  '1N5TZOlBY7aB3tmWiVWRIDbu9ox2', // Navratan
  '6TxfLen3LkV6OMZz63nx8aH9Ghk1', // Malikarjun
  'D7pM95FgEmMW5CWIDTMW8JxFJty1', // Shobha
  'JpHsj034WKSMJhkp1oiECTom2OE2', // Ambika
  'NBSx6VGYbKZcgygatx0yhrfXa2E3', // Jothika
  'OZ5PUMKNi9OiHDArhM2oS9lDMUz1', // Pinki
  'Rcmy8Ic4wsQWQjxS4HWbWZedJNU2', // Sonu
  'RppjDxTpfGfrCGFYi5xUci3U0FQ2', // MITHUN
  'VXz9hoagf4M7sHCax195TS6y0dt2', // Vedika
  'XXGRhmB1oGcXh324gsqtOMMwHeG3', // Noorja
  'dMBGIKhPRJcXHHon7xGecuogpMJ3', // Gopi
  'f2lkCgk1bVdEy6cJ77Pr5uiPamQ2', // Raja
  'hoVPFyyyPvee3JgnMnNrtj4Lc6G2', // Basama
  'jW8q0ccBhtWUvWybPSoGp1eoPWB3', // Anita Barik
  'kiiZPn1YfdcJ3Do7eeZQk4NIlQJ3', // Shobhit
  'oOnCUZoTYmSPg2X2gRC4gfIxBfG3', // Devi
  'xW8k3yaGKseSKkxv1krevmhu53m2', // sanni
  'z9DXfHEMcJWZYiN03IXL3J59Zbt1', // Rajkumar
]

async function main() {
  await connectDB()
  console.log(`DB: ${mongoose.connection.db?.databaseName ?? '(unknown)'}  |  mode: ${APPLY ? 'APPLY' : 'DRY RUN'}`)

  const users = await User.find({
    orgId: ORG_ID,
    firebaseUid: { $in: TARGET_USER_IDS },
  }).select('firebaseUid displayName email joinedOn')

  const alreadySet = users.filter((u) => u.joinedOn)
  const toBackfill = users.filter((u) => !u.joinedOn)
  const notFound = TARGET_USER_IDS.filter((id) => !users.some((u) => u.firebaseUid === id))

  console.log(`\nResolved: ${users.length}/${TARGET_USER_IDS.length}`)
  if (notFound.length) console.log(`  Not found in ${ORG_ID}: ${notFound.join(', ')}`)
  if (alreadySet.length) {
    console.log(`  Already has joinedOn (skipped): ${alreadySet.length}`)
    alreadySet.forEach((u) => console.log(`    - ${u.displayName} (${u.email})`))
  }

  console.log(`\nWill set joinedOn = ${JOINED_ON.toISOString()} for ${toBackfill.length} workers:`)
  toBackfill.forEach((u) => console.log(`  - ${u.displayName} (${u.email})`))

  if (!APPLY) {
    console.log('\nDry run — no writes made. Re-run with --apply to commit.')
    return
  }

  for (const u of toBackfill) {
    await User.updateOne({ _id: u._id }, { $set: { joinedOn: JOINED_ON } })
  }
  console.log(`\n✓ Backfilled joinedOn on ${toBackfill.length} workers.`)
}

main()
  .then(() => process.exit(0))
  .catch((e) => {
    console.error(e)
    process.exit(1)
  })
