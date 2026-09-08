import 'dotenv/config'
import { connectDB } from './db'
import AttendanceDay from './models/AttendanceDay'
import Organization from './models/Organization'
import PayrollMonth from './models/PayrollMonth'
import { holidayDates, offDaysForMonth } from './services/attendanceCalendar'
import { isNonWorkingDay } from './services/calendarDay'
import { otState } from './services/otApproval'

// Send back every SETTLED off-day overtime decision in a month, so it can be re-decided under the
// 2026-09-07 rule.
//
// WHY: an off-day OT figure used to mean "extra hours on top of a fully paid day" and now means
// "the whole day's pay". Every approved/rejected off-day decision therefore records something its
// approver never agreed to. They cannot simply be re-approved higher — the approve route caps at
// `day.otMinutes` (400 minutes_exceed_recorded) and the mark route refuses an approved day
// (409 ot_already_approved). Sending back is the only way out, and it is deliberately the approver's
// door, not a silent rewrite.
//
// WHAT IT PROPOSES: where the punches actually support it — `workedMinutes == dailyHours + otMinutes`,
// i.e. the old figure really was the excess over a full shift — this also sets `otMinutes` to the
// full worked time, which is the correct figure under the new rule and (because the multiplier is 1)
// pays EXACTLY what the worker already received. An approver still has to approve it; nothing here
// pays anybody.
//
// Where the punches do NOT support it (no punch data, or a broken pair), `otMinutes` is left ALONE
// and the row is flagged for HR to establish the real hours. Guessing there would be inventing pay.
//
//   npx ts-node src/payroll-offday-sendback.ts 2026-08            # dry run
//   npx ts-node src/payroll-offday-sendback.ts 2026-08 --apply

const MONTH = process.argv[2] || ''
const APPLY = process.argv.includes('--apply')
const ORG = 'millstory-bangalore'
const ACTOR = { uid: 'offday-rule-change', name: 'Off-day rule change 2026-09-07' }
const REASON = 'Off-day pay rule changed 2026-09-07: a week-off/holiday shift is now paid as '
  + 'overtime for the HOURS ACTUALLY WORKED, instead of a full day plus excess. Please re-approve '
  + 'against the real hours for this day.'

async function main() {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(MONTH)) throw new Error('usage: payroll-offday-sendback.ts YYYY-MM [--apply]')
  await connectDB()
  console.log(`${APPLY ? 'APPLYING' : 'DRY RUN'} — ${ORG} ${MONTH}\n`)

  const org = await Organization.findOne({ slug: ORG }).select('settings').lean() as any
  const holidays = holidayDates(org?.settings)
  const offDays = await offDaysForMonth(ORG, MONTH)
  const closed = await PayrollMonth.findOne({ orgId: ORG, month: MONTH }).lean() as any
  const byUid = new Map<string, any>((closed?.lines ?? []).map((l: any) => [l.userId, l]))

  const rows = await AttendanceDay.find({
    orgId: ORG, date: { $gte: `${MONTH}-01`, $lte: `${MONTH}-31` }, disposition: 'present',
  }).lean() as any[]

  let proposed = 0, flagged = 0
  for (const r of rows) {
    const l = byUid.get(r.userId)
    if (!l) continue
    // A daily worker observes no holidays, so a holiday shift is an ordinary working day and was
    // never off-day overtime to begin with — see calendarDay.ts isNonWorkingDay.
    if (!isNonWorkingDay(r.date, offDays.get(r.userId), holidays, l.wageType !== 'daily')) continue
    const st = otState(r)
    if (st !== 'approved' && st !== 'rejected') continue
    if (l.wageType !== 'daily') continue

    const shiftMin = (l.dailyHours || 8) * 60
    const worked = r.workedMinutes ?? 0
    const oldOt = r.otMinutes ?? 0
    // The punches corroborate the old figure exactly when worked == a full shift + that figure.
    //
    // ONLY for an APPROVED row. The revenue-neutral identity — old (full day + excess at 1x) equals
    // new (all worked hours at 1x) — depends on the excess having actually been PAID. On a REJECTED
    // row the worker received the day and nothing else, so proposing the full worked time is a rise,
    // not a restatement. Navratan 2026-08-16 is exactly that case: 717 min was rejected, the punch
    // pair reads 23.95h (in 06:18, out 19:34 — plainly broken), and auto-proposing 1437 min would
    // hand over ~1,079 rupees on the strength of a bad punch. A rejection always goes to a human.
    const corroborated = st === 'approved' && worked > 0 && worked === shiftMin + oldOt
    const newOt = corroborated ? worked : oldOt

    const at = new Date()
    const set: any = {
      'otDecision.state': 'sent_back',
      'otDecision.sendBackReason': REASON,
      ...(corroborated ? { otMinutes: newOt, 'otDecision.minutes': newOt } : {}),
    }
    if (APPLY) {
      await AttendanceDay.updateOne({ _id: r._id, orgId: ORG }, {
        $set: set,
        $push: { history: { event: 'ot_sent_back', by: ACTOR.uid, byName: ACTOR.name, at, note: REASON } },
      })
    }
    if (corroborated) { proposed++
      console.log(`  ${String(r.userName).padEnd(12)} ${r.date}  was ${st} ${oldOt} min → proposes ${newOt} min (full worked time; pays the same as before)`)
    } else { flagged++
      const why = st === 'rejected'
        ? `REJECTED — worker was paid the day only, so there is no neutral figure to propose${worked > 0 ? `; punches read ${(worked / 60).toFixed(2)}h` : ''}`
        : worked === 0 ? 'no punch data'
        : `punches say ${(worked / 60).toFixed(2)}h, which does not match a ${l.dailyHours}h shift + ${oldOt} min`
      console.log(`  ${String(r.userName).padEnd(12)} ${r.date}  was ${st} ${oldOt} min → NEEDS HR: ${why}`)
    }
  }
  console.log(`\n${proposed} proposed at the corroborated figure · ${flagged} need HR to establish the real hours`)
  console.log(APPLY
    ? '\nAll sent back. NOTHING is approved — an approver must approve each one before it pays.'
    : '\nDry run. Re-run with --apply to write.')
}
main().then(() => process.exit(0)).catch(e => { console.error(e); process.exit(1) })
