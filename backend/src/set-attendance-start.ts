import 'dotenv/config'
import { connectDB } from './db'
import AttendanceDay from './models/AttendanceDay'
import Organization from './models/Organization'

// Sets the payroll start date for an org and clears the days materialized before it.
//
// Why this exists: the first deploy of payroll ran a 45-day materialization lookback, which
// manufactured attendance days going back to 22 June — a period the feature wasn't live for and
// nobody was ever asked to confirm. That flooded the supervisor's queue with 597 undecided days and
// triggered a "550 days unconfirmed" nudge that read like a crisis and meant nothing.
//
// This deletes those rows and records the floor in settings.attendance.dispositionsFrom, after which
// materializeRange will never recreate them.
//
// SAFETY: refuses to delete any day a human has already dispositioned, and any day carrying an
// overtime decision. Those represent real decisions, and a start-date change must not silently erase
// them — if the run reports any, look at them before forcing anything.
//
// Run:   MONGODB_DB=mflow npx ts-node src/set-attendance-start.ts millstory-bangalore 2026-08-01
// Apply: MONGODB_DB=mflow npx ts-node src/set-attendance-start.ts millstory-bangalore 2026-08-01 --apply

async function run() {
  const orgId = process.argv[2] || 'millstory-bangalore'
  const from = process.argv[3]
  const apply = process.argv.includes('--apply')

  if (!from || !/^\d{4}-\d{2}-\d{2}$/.test(from)) {
    console.error('usage: set-attendance-start.ts <orgId> <YYYY-MM-DD> [--apply]')
    process.exit(2)
  }
  await connectDB()

  const before = { orgId, date: { $lt: from } }
  const total = await AttendanceDay.countDocuments(before)
  const decided = await AttendanceDay.countDocuments({ ...before, dispositionSource: 'human' })
  const withOt = await AttendanceDay.countDocuments({ ...before, 'otDecision.at': { $exists: true } })
  // `as any` on the filter only: the union of a $ne on an enum field and a dotted $exists path
  // defeats Mongoose's StrictCondition typing. The shape is exercised by the counts above.
  const deletable = { ...before, dispositionSource: { $ne: 'human' }, 'otDecision.at': { $exists: false } } as any
  const toDelete = await AttendanceDay.countDocuments(deletable)

  const oldest = await AttendanceDay.findOne({ orgId }).sort({ date: 1 }).select('date').lean() as any
  console.log(`\norg ${orgId} · setting payroll start to ${from}`)
  console.log(`  oldest attendance day on file: ${oldest?.date ?? '—'}`)
  console.log(`  days before ${from}: ${total}`)
  console.log(`    human-dispositioned (KEPT): ${decided}`)
  console.log(`    with an overtime decision (KEPT): ${withOt}`)
  console.log(`    deletable: ${toDelete}`)

  if (decided || withOt) {
    console.log('\n  NOTE: real decisions exist before the start date and are being preserved.')
    console.log('  They will sit outside the payroll window — review them before relying on this.')
  }

  const remainingAfter = await AttendanceDay.countDocuments({ orgId, date: { $gte: from } })
  const undecidedAfter = await AttendanceDay.countDocuments({ orgId, date: { $gte: from }, disposition: null })
  console.log(`\n  after ${from}: ${remainingAfter} days, ${undecidedAfter} still undecided`)

  if (!apply) {
    console.log('\nDry run — nothing written. Re-run with --apply.\n')
    process.exit(0)
  }

  const res = await AttendanceDay.deleteMany(deletable)
  await Organization.updateOne({ slug: orgId }, { $set: { 'settings.attendance.dispositionsFrom': from } })
  console.log(`\nDeleted ${res.deletedCount} pre-start day(s). dispositionsFrom = ${from}.\n`)
  process.exit(0)
}

run()
