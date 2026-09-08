import 'dotenv/config'
import { connectDB } from './db'
import AttendanceDay from './models/AttendanceDay'
import Organization from './models/Organization'
import { holidayDates, offDaysForMonth } from './services/attendanceCalendar'
import { isNonWorkingDay } from './services/calendarDay'
import { otState, otEligible, submitOt } from './services/otApproval'

// Backfill off-day overtime for a month that predates the 2026-09-07 rule.
//
// WHY THIS EXISTS: a shift on a non-working day now books its whole worked time as overtime, but
// that derivation lives in `recomputeDay`, which only ever runs on a PUNCH EVENT. Deploying the new
// rule therefore does nothing to a month already recorded — those days would carry no otMinutes at
// all, leave `presentDays` (because they are not working days), and so pay nothing. That is a
// silent pay CUT, which is exactly what the rule was meant to prevent.
//
// WHAT IT DOES NOT DO: invent hours. A row with no `workedMinutes` is left alone and REPORTED, for
// HR to enter the real hours against (Shobhit, 2026-09-07 — "HR enters the real hours ... is fair").
// Paying such a day as a full shift would be guessing, and paying it as zero would dock somebody
// for the app's own missing punch data.
//
// Idempotent, and refuses to touch a day a human has already decided:
//   - `otSource: 'human'`      → somebody typed these minutes; never overwrite them
//   - any settled/pending decision → `submitOt` no-ops unless the day has no decision at all
//
//   npx ts-node src/payroll-offday-backfill.ts 2026-08          # dry run
//   npx ts-node src/payroll-offday-backfill.ts 2026-08 --apply

const MONTH = process.argv[2] || ''
const APPLY = process.argv.includes('--apply')
const ORG = 'millstory-bangalore'
const ACTOR = { uid: 'backfill-offday-ot', name: 'Off-day OT backfill' }

async function main() {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(MONTH)) throw new Error('usage: payroll-offday-backfill.ts YYYY-MM [--apply]')
  await connectDB()
  console.log(`${APPLY ? 'APPLYING' : 'DRY RUN'} — ${ORG} ${MONTH}\n`)

  const org = await Organization.findOne({ slug: ORG }).select('settings').lean() as any
  const holidays = holidayDates(org?.settings)
  const offDays = await offDaysForMonth(ORG, MONTH)

  const rows = await AttendanceDay.find({
    orgId: ORG, date: { $gte: `${MONTH}-01`, $lte: `${MONTH}-31` }, disposition: 'present',
  }).select('userId userName date workedMinutes otMinutes otSource otDecision').lean() as any[]

  const submitted: string[] = [], needsHours: string[] = [], skipped: string[] = []

  for (const r of rows) {
    // Overtime is a daily-wage entitlement only — a salaried month covers itself. Resolved BEFORE
    // the calendar question, because the answer depends on it: a DAILY worker observes no holidays
    // (Shobhit, 2026-09-07), so a holiday is an ordinary working day for them and can never be an
    // off-day shift. Only their own weekly off can.
    const daily = await otEligible(ORG, r.userId)
    if (!isNonWorkingDay(r.date, offDays.get(r.userId), holidays, !daily)) continue
    const who = `${String(r.userName).padEnd(12)} ${r.date}`
    if (!daily) { skipped.push(`${who}  monthly — no OT by design`); continue }
    if (r.otSource === 'human') { skipped.push(`${who}  human-marked (${r.otMinutes} min) — left alone`); continue }
    const st = otState(r)
    if (st !== 'none') { skipped.push(`${who}  already ${st} (${r.otMinutes} min) — left alone`); continue }

    const minutes = r.workedMinutes ?? 0
    if (minutes <= 0) { needsHours.push(`${who}  NO HOURS RECORDED — HR must enter`); continue }

    if (APPLY) {
      await AttendanceDay.updateOne({ _id: r._id, otSource: { $ne: 'human' } },
        { $set: { otMinutes: minutes, otSource: 'auto' } })
      // notify=false: this submits a whole month at once, and one approver email per row is a
      // storm. The count is printed below — tell the approvers once.
      await submitOt(ORG, r.userId, r.date, minutes, ACTOR, 'auto', false)
    }
    submitted.push(`${who}  ${(minutes / 60).toFixed(2)}h → ${minutes} min submitted for approval`)
  }

  const show = (title: string, list: string[]) => {
    console.log(`--- ${list.length} ${title} ---`)
    for (const l of list) console.log('  ' + l)
    console.log()
  }
  show(APPLY ? 'SUBMITTED for approval' : 'WOULD be submitted for approval', submitted)
  show('BLOCKED — no hours recorded, HR must enter these by hand', needsHours)
  show('skipped', skipped)

  if (!APPLY) console.log('Dry run. Re-run with --apply to write.')
  else console.log('Applied. These are all PENDING — they pay nothing until approved, and they block the month close.')
}
main().then(() => process.exit(0)).catch(e => { console.error(e); process.exit(1) })
