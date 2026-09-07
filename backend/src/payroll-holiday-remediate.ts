import 'dotenv/config'
import { connectDB } from './db'
import AttendanceDay from './models/AttendanceDay'
import Organization from './models/Organization'
import { holidayDates, offDaysForMonth } from './services/attendanceCalendar'
import { otState, withdrawUnsettledOt } from './services/otApproval'
import { wageForMonth } from './services/wages'
import { attendanceSettings } from './services/attendance'

// Undo the holiday-as-off-day treatment for DAILY workers in a month recorded before 2026-09-07.
//
// A holiday is now an ordinary working day for them, so two things recorded earlier are wrong:
//
//   1. OVERTIME. The off-day backfill booked whole holiday shifts as overtime. On an ordinary
//      working day only the excess past their stipulated hours is overtime, past the usual
//      threshold. Every such row is still `pending`/`sent_back`, so this corrects the proposal
//      rather than touching anybody's settled decision — and where the corrected figure is zero the
//      submission is withdrawn outright, which is what `withdrawUnsettledOt` exists for.
//
//   2. DISPOSITION. Rows auto-stamped `holiday` made the day a free day off. That concept does not
//      exist for a daily worker: they either worked it, or they were on leave — paid or unpaid.
//      This does NOT guess. It clears the auto-stamp back to undecided so the day lands in the
//      confirm queue and a human records which, exactly as the rule requires ("unless approved as a
//      paid leave"). A row a human already dispositioned is never touched.
//
//   npx ts-node src/payroll-holiday-remediate.ts 2026-08            # dry run
//   npx ts-node src/payroll-holiday-remediate.ts 2026-08 --apply

const MONTH = process.argv[2] || ''
const APPLY = process.argv.includes('--apply')
const ORG = 'millstory-bangalore'

async function main() {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(MONTH)) throw new Error('usage: payroll-holiday-remediate.ts YYYY-MM [--apply]')
  await connectDB()
  console.log(`${APPLY ? 'APPLYING' : 'DRY RUN'} — ${ORG} ${MONTH}\n`)

  const [org, s, wages, offDays] = await Promise.all([
    Organization.findOne({ slug: ORG }).select('settings').lean() as any,
    attendanceSettings(ORG),
    wageForMonth(ORG, MONTH),
    offDaysForMonth(ORG, MONTH),
  ])
  const holidays = [...holidayDates(org?.settings)].filter(d => d.startsWith(MONTH))
  if (!holidays.length) { console.log('no holidays in this month — nothing to do'); return }
  console.log(`holidays: ${holidays.join(', ')}\n`)

  const rows = await AttendanceDay.find({ orgId: ORG, date: { $in: holidays } })
    .select('userId userName date disposition dispositionSource workedMinutes otMinutes otSource otDecision').lean() as any[]

  const otFixed: string[] = [], otWithdrawn: string[] = [], requeued: string[] = [], left: string[] = []

  for (const r of rows) {
    const wage: any = wages.get(r.userId)
    const who = `${String(r.userName).padEnd(13)} ${r.date}`
    if (!wage || wage.type !== 'daily') { left.push(`${who}  monthly — holidays still apply, untouched`); continue }
    // Their weekly off happening to fall on a holiday is still an off day; leave it entirely alone.
    if (offDays.get(r.userId) != null && new Date(`${r.date}T00:00:00Z`).getUTCDay() === offDays.get(r.userId)) {
      left.push(`${who}  falls on their weekly off — still an off day, untouched`); continue
    }

    // ── 1. overtime
    const st = otState(r)
    if (st === 'pending' || st === 'sent_back') {
      if (r.otSource === 'human') {
        left.push(`${who}  OT was hand-entered (${r.otMinutes} min) — a human owns it, untouched`)
      } else {
        const shiftMin = (wage.dailyHours || 8) * 60
        const over = (r.workedMinutes ?? 0) - shiftMin
        const correct = over > s.otThresholdMinutes ? over : 0
        if (correct === 0) {
          if (APPLY) {
            await withdrawUnsettledOt(ORG, r.userId, r.date)
            await AttendanceDay.updateOne({ _id: r._id, otSource: { $ne: 'human' } }, { $set: { otMinutes: 0 } })
          }
          otWithdrawn.push(`${who}  ${r.otMinutes} min → 0 (worked ${((r.workedMinutes ?? 0) / 60).toFixed(2)}h of a ${wage.dailyHours}h day — a normal day, paid as one)`)
        } else {
          if (APPLY) {
            await AttendanceDay.updateOne({ _id: r._id, otSource: { $ne: 'human' } },
              { $set: { otMinutes: correct, 'otDecision.minutes': correct } })
          }
          otFixed.push(`${who}  ${r.otMinutes} min → ${correct} min (only the excess past ${wage.dailyHours}h is overtime now)`)
        }
      }
    }

    // ── 2. disposition
    if (r.disposition === 'holiday') {
      if (r.dispositionSource === 'human') {
        left.push(`${who}  dispositioned 'holiday' BY A HUMAN — not overridden, needs a manual call`)
      } else {
        if (APPLY) {
          await AttendanceDay.updateOne({ _id: r._id, dispositionSource: { $ne: 'human' } },
            { $set: { disposition: null, dispositionSource: 'auto' } })
        }
        requeued.push(`${who}  'holiday' → undecided (HR records paid or unpaid leave)`)
      }
    }
  }

  const show = (t: string, l: string[]) => { console.log(`--- ${l.length} ${t} ---`); l.forEach(x => console.log('  ' + x)); console.log() }
  show(APPLY ? 'OT CORRECTED to the excess only' : 'OT WOULD be corrected to the excess only', otFixed)
  show(APPLY ? 'OT WITHDRAWN (a normal day, no overtime)' : 'OT WOULD be withdrawn', otWithdrawn)
  show(APPLY ? 'REQUEUED for HR to decide paid vs unpaid leave' : 'WOULD be requeued for HR', requeued)
  show('left alone', left)
  console.log(APPLY ? 'Applied.' : 'Dry run. Re-run with --apply to write.')
}
main().then(() => process.exit(0)).catch(e => { console.error(e); process.exit(1) })
