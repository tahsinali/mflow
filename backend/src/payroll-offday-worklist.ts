import 'dotenv/config'
import fs from 'fs'
import { connectDB } from './db'
import PayrollMonth from './models/PayrollMonth'
import AttendanceDay from './models/AttendanceDay'
import Organization from './models/Organization'
import { holidayDates, offDaysForMonth, workingDaysForWorker } from './services/attendanceCalendar'
import { isNonWorkingDay } from './services/calendarDay'

// Every off-day/holiday shift in a month, with what it currently records and what it would pay.
// The worklist HR fills in before the month is recomputed: a row with no hours pays nothing under
// the pro-rated rule, so it must be given its real hours rather than silently docking the worker.
//
//   npx ts-node src/payroll-offday-worklist.ts 2026-08

const MONTH = process.argv[2] || '2026-08'
const ORG = 'millstory-bangalore'
const DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']

async function main() {
  await connectDB()
  const org = await Organization.findOne({ slug: ORG }).select('settings').lean() as any
  const holidays = holidayDates(org?.settings)
  const offDays = await offDaysForMonth(ORG, MONTH)
  const closed = await PayrollMonth.findOne({ orgId: ORG, month: MONTH }).lean() as any
  const byUid = new Map<string, any>((closed?.lines ?? []).map((l: any) => [l.userId, l]))

  const rows = await AttendanceDay.find({
    orgId: ORG, date: { $gte: `${MONTH}-01`, $lte: `${MONTH}-31` }, disposition: 'present',
  }).select('userId userName date workedMinutes otMinutes otDecision').lean() as any[]

  const out: any[] = []
  for (const r of rows) {
    if (!isNonWorkingDay(r.date, offDays.get(r.userId), holidays, byUid.get(r.userId)?.wageType !== 'daily')) continue
    const line = byUid.get(r.userId)
    if (!line) continue
    const wd = workingDaysForWorker({ holidays }, MONTH, offDays.get(r.userId), line.wageType !== 'daily')
    const dayRate = wd ? line.monthlyWage / wd : 0
    const hours = (r.workedMinutes ?? 0) / 60
    const wouldPay = line.wageType === 'daily'
      ? dayRate * ((r.workedMinutes ?? 0) / ((line.dailyHours || 8) * 60)) : 0
    out.push({
      worker: r.userName, type: line.wageType, date: r.date,
      dow: holidays.has(r.date) ? 'HOLIDAY' : DOW[new Date(`${r.date}T00:00:00Z`).getUTCDay()],
      workedMinutes: r.workedMinutes ?? 0, hours: hours.toFixed(2),
      dailyHours: line.dailyHours, dayRate: Math.round(dayRate),
      paidNowAsFullDay: line.wageType === 'daily' ? Math.round(dayRate) : 0,
      wouldPayProRated: Math.round(wouldPay),
      delta: Math.round(wouldPay - (line.wageType === 'daily' ? dayRate : 0)),
      needsHours: line.wageType === 'daily' && (r.workedMinutes ?? 0) === 0 ? 'YES' : '',
      suspiciouslyShort: line.wageType === 'daily' && (r.workedMinutes ?? 0) > 0
        && (r.workedMinutes ?? 0) < (line.dailyHours || 8) * 60 * 0.5 ? 'CHECK' : '',
    })
  }
  out.sort((a, b) => (b.needsHours + b.suspiciouslyShort).localeCompare(a.needsHours + a.suspiciouslyShort)
    || a.worker.localeCompare(b.worker) || a.date.localeCompare(b.date))

  const cols = Object.keys(out[0] ?? {})
  const csv = [cols.join(','), ...out.map(r => cols.map(c => (r as any)[c]).join(','))].join('\n') + '\n'
  const file = `/tmp/mflow-offday-worklist-${MONTH}.csv`
  fs.writeFileSync(file, csv)

  const needs = out.filter(r => r.needsHours === 'YES')
  const check = out.filter(r => r.suspiciouslyShort === 'CHECK')
  console.log(`${out.length} off-day/holiday shifts in ${MONTH}\n`)
  console.log(`--- ${needs.length} DAILY rows with NO hours recorded — HR must enter these ---`)
  for (const r of needs) console.log(`  ${r.worker.padEnd(12)} ${r.date} ${r.dow.padEnd(8)} full day = ₹${r.dayRate}  (${r.dailyHours}h stipulated)`)
  console.log(`\n--- ${check.length} DAILY rows under half a shift — worth confirming ---`)
  for (const r of check) console.log(`  ${r.worker.padEnd(12)} ${r.date} ${r.dow.padEnd(8)} ${r.hours}h recorded → ₹${r.wouldPayProRated} vs ₹${r.paidNowAsFullDay} now (${r.delta})`)
  const monthly = out.filter(r => r.type === 'monthly')
  console.log(`\n--- ${monthly.length} monthly rows: display-only, no pay impact, no action ---`)
  console.log(`\nwrote ${file}`)
}
main().then(() => process.exit(0)).catch(e => { console.error(e); process.exit(1) })
