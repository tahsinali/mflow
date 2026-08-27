import 'dotenv/config'
import mongoose from 'mongoose'
import { connectDB } from './db'
import Organization from './models/Organization'
import ConfigAuditLog from './models/ConfigAuditLog'

// One-off: settings.holidays (bare ISO dates) → settings.holidayCalendar ([{ date, label }]).
//
// The calendar gained NAMES and moved to an HR-owned tab (routes/holidays.ts). The dates themselves
// are unchanged — this only re-shapes them, so no working-day count and no worker's day rate moves
// as a result of running it.
//
// SAFE TO RUN BEFORE OR AFTER THE DEPLOY, and safe to run twice:
//   - Reading is already tolerant of both shapes (services/attendanceCalendar.ts holidayDates falls
//     back to the legacy field), so an unmigrated org keeps pricing payroll correctly either way.
//     That fallback is the reason this is not a flag-day migration.
//   - An org that already has a holidayCalendar is skipped, never overwritten — re-running must not
//     wipe names HR has since typed in.
//
// Labels start EMPTY. Guessing them ("2026-08-15 is probably Independence Day") would put words in
// HR's mouth on a screen they own; the tab shows an unnamed row and they fill it in. seed-holidays.ts
// carries the real 2026 names if a fresh seed is wanted instead.
//
// The legacy `settings.holidays` field is deliberately NOT unset here. Leaving it costs nothing (it
// is no longer read once holidayCalendar is populated, and no longer writable — routes/admin.ts
// dropped it) and it is the rollback: if this deploy has to go backwards, the old code finds its
// data exactly where it left it. Drop the field, the fallback in holidayDates, and this comment in
// a later pass, once the calendar has been live long enough to trust.

async function main() {
  const dryRun = process.argv.includes('--dry-run')
  // connectDB, NOT a raw mongoose.connect: `MONGODB_DB` in the local .env is what physically walls
  // localhost off from the prod `mflow` database, and a raw connect ignores it — the script would
  // silently target a different database than every other script in this directory. Reaching prod
  // is then an explicit `MONGODB_DB=mflow` prefix, never an accident.
  await connectDB()
  // Printed every run, because "which database did that just touch?" must never be a guess.
  console.log(`DB: ${mongoose.connection.name}  |  mode: ${dryRun ? 'DRY RUN' : 'APPLY'}`)

  const orgs = await Organization.find({}).select('slug settings.holidays settings.holidayCalendar').lean() as any[]
  let migrated = 0, skipped = 0, empty = 0

  for (const org of orgs) {
    const slug = org.slug
    const existing = org.settings?.holidayCalendar ?? []
    if (existing.length) {
      console.log(`  ${slug}: already has ${existing.length} calendar rows — skipped`)
      skipped++
      continue
    }
    const legacy: string[] = org.settings?.holidays ?? []
    if (!legacy.length) {
      console.log(`  ${slug}: no holidays to migrate`)
      empty++
      continue
    }

    const rows = [...new Set(legacy.map(String))].sort().map(date => ({ date, label: '' }))
    console.log(`  ${slug}: ${rows.length} holiday${rows.length === 1 ? '' : 's'} → holidayCalendar`)
    if (dryRun) continue

    await Organization.updateOne({ slug }, { $set: { 'settings.holidayCalendar': rows } })
    await ConfigAuditLog.create({
      orgId: slug, scope: 'org_settings', param: 'holidayCalendar',
      oldValue: JSON.stringify(legacy), newValue: JSON.stringify(rows),
      changedBy: 'migrate-holiday-calendar',
      reason: 'settings.holidays → settings.holidayCalendar (named rows, HR-owned tab)',
    })
    migrated++
  }

  console.log(
    `\n${dryRun ? '[dry run] would migrate' : 'migrated'} ${dryRun ? orgs.length - skipped - empty : migrated} org(s); ` +
    `${skipped} already migrated; ${empty} with no holidays.`,
  )
  await mongoose.disconnect()
}

main().catch(async (err) => {
  console.error(err)
  await mongoose.disconnect()
  process.exit(1)
})
