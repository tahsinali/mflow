import 'dotenv/config'
import { connectDB } from './db'
import PayrollMonth from './models/PayrollMonth'
import AttendanceDay from './models/AttendanceDay'
import Organization from './models/Organization'
import { holidayDates, offDaysForMonth, workingDaysForWorker, eachDate, weekdayOf } from './services/attendanceCalendar'

const MONTH = '2026-08', ORG = 'millstory-bangalore'

async function main() {
  await connectDB()
  const org = await Organization.findOne({ slug: ORG }).select('settings').lean() as any
  const holidays = holidayDates(org?.settings)
  const offDays = await offDaysForMonth(ORG, MONTH)
  const closed = await PayrollMonth.findOne({ orgId: ORG, month: MONTH }).lean() as any
  const rows = await AttendanceDay.find({ orgId: ORG, date: { $gte: `${MONTH}-01`, $lte: `${MONTH}-31` } })
    .select('userId userName date disposition workedMinutes otMinutes otDecision').lean() as any[]

  const byUser = new Map<string, any[]>()
  for (const r of rows) byUser.set(r.userId, [...(byUser.get(r.userId) ?? []), r])

  const isOff = (uid: string, date: string) => {
    if (holidays.has(date)) return true
    const od = offDays.get(uid)
    return od != null && weekdayOf(date) === od
  }

  console.log('holidays:', [...holidays].filter(d => d.startsWith(MONTH)).join(', '))
  console.log('\nworker              type    off  WD  paid_days  offday_present  of_which_with_hours  hours  frozen_net')
  let totalOffPresent = 0, totalOffWithHours = 0, atRisk: any[] = []

  for (const l of (closed?.lines ?? [])) {
    const mine = byUser.get(l.userId) ?? []
    const od = offDays.get(l.userId)
    const wd = workingDaysForWorker({ holidays }, MONTH, od, l.wageType !== 'daily')
    const offPresent = mine.filter(r => r.disposition === 'present' && isOff(l.userId, r.date))
    const withHours = offPresent.filter(r => (r.workedMinutes ?? 0) > 0)
    const mins = withHours.reduce((s, r) => s + (r.workedMinutes ?? 0), 0)
    totalOffPresent += offPresent.length
    totalOffWithHours += withHours.length
    const paidDays = l.wageType === 'daily' ? (l.presentDays ?? 0) : l.payableDays
    if (offPresent.length) {
      atRisk.push({ name: l.userName, type: l.wageType, offPresent: offPresent.length,
        withHours: withHours.length, wd, dayRate: wd ? l.monthlyWage / wd : 0 })
    }
    console.log(
      String(l.userName).padEnd(20).slice(0, 20),
      String(l.wageType).padEnd(7),
      String(od ?? '—').padEnd(4),
      String(wd ?? '—').padEnd(3),
      String(paidDays).padEnd(10),
      String(offPresent.length).padEnd(15),
      String(withHours.length).padEnd(20),
      String(Math.round(mins / 60) + 'h').padEnd(6),
      '₹' + l.netPayable,
    )
  }

  console.log('\n=== off-day present rows across August:', totalOffPresent,
              '| with workedMinutes > 0:', totalOffWithHours,
              '| WITHOUT hours:', totalOffPresent - totalOffWithHours)
  console.log('\n=== workers whose pay would MOVE on a recompute ===')
  for (const a of atRisk) {
    const lost = a.type === 'daily' ? a.offPresent * a.dayRate : 0
    const noHours = a.offPresent - a.withHours
    console.log(`${a.name}: ${a.offPresent} off-day(s) present, ${noHours} with NO hours recorded`,
      a.type === 'daily' ? `→ up to ₹${Math.round(lost)} of 'earned' reclassified` : '(monthly — display only)')
  }
}
main().then(() => process.exit(0)).catch(e => { console.error(e); process.exit(1) })
