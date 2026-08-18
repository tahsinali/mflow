import 'dotenv/config'
import mongoose from 'mongoose'
import { connectDB } from './db'
import User from './models/User'
import WorkerWage from './models/WorkerWage'

// One-off: populate dailyRate for the workers already flipped to wageType:'daily' on the
// Employees page (2026-08-18) but never given a real daily rate — the exact gap that made all
// 16 of them compute to ₹0 pay. Tahsin's explicit instruction: derive dailyRate = monthlyWage / 26
// from each worker's own latest monthly figure (the same divisor computeMonth already uses
// internally for a monthly worker's per-day absence deduction — reused here for consistency, per
// Tahsin's confirmation, not invented).
//
// Writes a NEW row for the CURRENT effective month (never rewrites an older row — same
// effective-dating convention as the real POST /reports/wages route), carrying ONLY dailyRate
// (monthlyWage cleared on this new row) so the "exactly one rate field populated" invariant holds,
// exactly as the real route does for a daily worker.
//
// Dry run (default) writes nothing:
//   MONGODB_DB=mflow npx ts-node src/backfill-daily-rates-2026-08.ts
// Apply:
//   MONGODB_DB=mflow npx ts-node src/backfill-daily-rates-2026-08.ts --apply

const ORG_ID = 'millstory-bangalore'
const DIVISOR = 26
const EFFECTIVE_MONTH = '2026-08'
const APPLY = process.argv.includes('--apply')

async function main() {
  await connectDB()
  console.log(`DB: ${mongoose.connection.db?.databaseName ?? '(unknown)'}  |  mode: ${APPLY ? 'APPLY' : 'DRY RUN'}`)

  const dailyUsers = await User.find({ orgId: ORG_ID, wageType: 'daily' })
    .select('firebaseUid displayName email').lean()
  console.log(`\nUsers with wageType='daily': ${dailyUsers.length}`)

  const noBaseline: string[] = []
  const rows: { uid: string; name: string; monthly: number; daily: number }[] = []

  for (const u of dailyUsers as any[]) {
    const latest = await WorkerWage.findOne({ orgId: ORG_ID, userId: u.firebaseUid })
      .sort({ effectiveMonth: -1 }).lean() as any
    if (!latest?.monthlyWage) {
      noBaseline.push(`${u.displayName} (${u.email})`)
      continue
    }
    const daily = Math.round(latest.monthlyWage / DIVISOR)
    rows.push({ uid: u.firebaseUid, name: u.displayName, monthly: latest.monthlyWage, daily })
  }

  console.log(`\nWill set dailyRate = round(monthlyWage / ${DIVISOR}), effective ${EFFECTIVE_MONTH}:`)
  for (const r of rows) console.log(`  - ${r.name.padEnd(15)} ₹${r.monthly} → ₹${r.daily}/day`)

  if (noBaseline.length) {
    console.log(`\n⚠ No prior monthlyWage on file — cannot derive, SKIPPED:`)
    noBaseline.forEach(n => console.log(`  - ${n}`))
  }

  if (!APPLY) {
    console.log('\nDry run — no writes made. Re-run with --apply to commit.')
    return
  }

  for (const r of rows) {
    await WorkerWage.findOneAndUpdate(
      { orgId: ORG_ID, userId: r.uid, effectiveMonth: EFFECTIVE_MONTH },
      {
        $set: { dailyRate: r.daily, userName: r.name },
        $unset: { monthlyWage: 1 },
        $setOnInsert: { orgId: ORG_ID, userId: r.uid, effectiveMonth: EFFECTIVE_MONTH, createdBy: 'backfill-daily-rates-2026-08' },
      },
      { upsert: true, new: true, runValidators: true, setDefaultsOnInsert: true },
    )
  }
  console.log(`\n✓ Set dailyRate for ${rows.length} workers.`)
}

main()
  .then(() => process.exit(0))
  .catch((e) => { console.error(e); process.exit(1) })
