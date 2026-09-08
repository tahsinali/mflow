import 'dotenv/config'
import { connectDB } from './db'
import PayrollMonth from './models/PayrollMonth'
import AttendanceDay from './models/AttendanceDay'
import Organization from './models/Organization'
import { holidayDates, offDaysForMonth, workingDaysForWorker } from './services/attendanceCalendar'
import { isNonWorkingDay } from './services/calendarDay'
import { otState, approvedOtMinutes } from './services/otApproval'

// What each worker's August becomes under the new rule, line by line, WITHOUT touching anything.
// Read-only: reads the frozen PayrollMonth and the live AttendanceDay rows and does the arithmetic
// here, so the answer is available before the month is reopened and the frozen lines destroyed.

const MONTH = process.argv[2] || '2026-08'
const ORG = 'millstory-bangalore'

async function main() {
  await connectDB()
  const org = await Organization.findOne({ slug: ORG }).select('settings').lean() as any
  const holidays = holidayDates(org?.settings)
  const offDays = await offDaysForMonth(ORG, MONTH)
  const closed = await PayrollMonth.findOne({ orgId: ORG, month: MONTH }).lean() as any
  const rows = await AttendanceDay.find({ orgId: ORG, date: { $gte: `${MONTH}-01`, $lte: `${MONTH}-31` } })
    .select('userId userName date disposition workedMinutes otMinutes otSource otDecision').lean() as any[]
  const byUser = new Map<string, any[]>()
  for (const r of rows) byUser.set(r.userId, [...(byUser.get(r.userId) ?? []), r])

  console.log(`worker        type    old_net   new_net    delta   note`)
  let oldTotal = 0, newTotal = 0
  const flags: string[] = []

  for (const l of (closed?.lines ?? [])) {
    const mine = byUser.get(l.userId) ?? []
    const od = offDays.get(l.userId)
    const observes = l.wageType !== 'daily'   // daily workers observe no holidays
    const wd = workingDaysForWorker({ holidays }, MONTH, od, observes) ?? 0
    const dayRate = wd > 0 ? l.monthlyWage / wd : 0
    const hourRate = (l.dailyHours || 8) > 0 ? dayRate / (l.dailyHours || 8) : 0

    const off = mine.filter(r => r.disposition === 'present' && isNonWorkingDay(r.date, od, holidays, observes))
    // New earned: working-day presence only.
    const presentOnWorking = mine.filter(r => r.disposition === 'present' && !isNonWorkingDay(r.date, od, holidays, observes)).length
    const payableOnWorking = mine.filter(r => r.disposition && r.disposition !== 'weekly_off'
      && r.disposition !== 'holiday' && !isNonWorkingDay(r.date, od, holidays, observes)).length

    const newEarned = l.wageType === 'daily' ? dayRate * presentOnWorking
      : (l.partialMonth ? dayRate * payableOnWorking : l.monthlyWage)
    // New OT: every approved minute, INCLUDING what the off-day backfill would add.
    let newOtMinutes = 0
    for (const r of mine) {
      const isOff = r.disposition === 'present' && isNonWorkingDay(r.date, od, holidays, observes)
      if (!isOff) { newOtMinutes += approvedOtMinutes(r); continue }
      if (l.wageType !== 'daily') continue                      // monthly books no OT
      const st = otState(r)
      // `--assume-approved` answers the question the operator actually has once the backfill and
      // send-back have run: what does the month become IF every proposal on the table is approved
      // as it stands. Without it a freshly-backfilled month reads as a catastrophic loss, because
      // every row it just created is `pending` and pending pays nothing — true, but not the number
      // anyone is deciding on.
      const ASSUME = process.argv.includes('--assume-approved')
      if (st === 'approved') newOtMinutes += r.otDecision?.minutes ?? 0
      else if (ASSUME && (st === 'pending' || st === 'sent_back')) newOtMinutes += r.otMinutes ?? 0
      else if (st === 'none' && (r.workedMinutes ?? 0) > 0) newOtMinutes += r.workedMinutes   // backfill
      // pending / sent_back / rejected / no-hours contribute NOTHING until a human acts
      if (st === 'rejected') flags.push(`  ${String(r.userName).padEnd(12)} ${r.date}  OT REJECTED (${r.otMinutes} min) — under the new rule this day now pays ZERO, was a full day (₹${Math.round(dayRate)})`)
      if (st === 'approved' && (r.otDecision?.minutes ?? 0) < (l.dailyHours || 8) * 60 * 0.75)
        flags.push(`  ${String(r.userName).padEnd(12)} ${r.date}  OT approved at only ${r.otDecision?.minutes} min — that figure meant "extra hours on top of a paid day"; it is now the WHOLE day's pay`)
      if (st === 'none' && (r.workedMinutes ?? 0) === 0)
        flags.push(`  ${String(r.userName).padEnd(12)} ${r.date}  no hours recorded — pays ZERO until HR enters them (was ₹${Math.round(dayRate)})`)
    }
    const newOtPay = (newOtMinutes / 60) * hourRate * (closed.policySnapshot?.otMultiplier ?? 1)
    const newNet = Math.round(newEarned - l.deduction + newOtPay - (l.advanceRecovered ?? 0))
    const delta = newNet - l.netPayable
    oldTotal += l.netPayable; newTotal += newNet
    if (delta !== 0) {
      console.log(`${String(l.userName).padEnd(13)} ${String(l.wageType).padEnd(7)} ${String('₹' + l.netPayable).padStart(8)} ${String('₹' + newNet).padStart(9)} ${String((delta > 0 ? '+' : '') + delta).padStart(8)}   ${off.length} off-day(s)`)
    }
  }
  console.log(`\nTOTAL NET  old ₹${oldTotal}   new ₹${newTotal}   delta ₹${newTotal - oldTotal}`)
  console.log(`\n=== ${flags.length} rows needing a human decision before this is safe ===`)
  for (const f of [...new Set(flags)]) console.log(f)
}
main().then(() => process.exit(0)).catch(e => { console.error(e); process.exit(1) })
