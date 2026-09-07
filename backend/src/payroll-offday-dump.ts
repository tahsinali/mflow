import 'dotenv/config'
import { connectDB } from './db'
import PayrollMonth from './models/PayrollMonth'
import AttendanceDay from './models/AttendanceDay'
import AttendancePunch from './models/AttendancePunch'
import Organization from './models/Organization'
import { holidayDates, offDaysForMonth, workingDaysForWorker } from './services/attendanceCalendar'
import { isNonWorkingDay } from './services/calendarDay'
import { otState } from './services/otApproval'

// Full current state of every off-day shift whose overtime is ALREADY SETTLED, and therefore cannot
// be corrected by HR alone: the mark route refuses an approved day (409 ot_already_approved) and the
// approve route caps at the recorded minutes (400 minutes_exceed_recorded). These need an approver
// to send the day back first.
//
//   npx ts-node src/payroll-offday-dump.ts 2026-08

const MONTH = process.argv[2] || '2026-08'
const ORG = 'millstory-bangalore'
const DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
const IST = (d: Date) => new Date(d).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', hour12: false })

async function main() {
  await connectDB()
  const org = await Organization.findOne({ slug: ORG }).select('settings').lean() as any
  const holidays = holidayDates(org?.settings)
  const offDays = await offDaysForMonth(ORG, MONTH)
  const closed = await PayrollMonth.findOne({ orgId: ORG, month: MONTH }).lean() as any
  const byUid = new Map<string, any>((closed?.lines ?? []).map((l: any) => [l.userId, l]))

  const rows = await AttendanceDay.find({
    orgId: ORG, date: { $gte: `${MONTH}-01`, $lte: `${MONTH}-31` }, disposition: 'present',
  }).lean() as any[]

  for (const r of rows) {
    if (!isNonWorkingDay(r.date, offDays.get(r.userId), holidays, byUid.get(r.userId)?.wageType !== 'daily')) continue
    const st = otState(r)
    // Default: only the SETTLED ones — those are what the rule change stranded. `--all` shows every
    // off-day row whatever state it is in, which is how a send-back is verified afterwards.
    if (!process.argv.includes('--all') && st !== 'approved' && st !== 'rejected') continue
    const l = byUid.get(r.userId)
    if (!l || l.wageType !== 'daily') continue

    const wd = workingDaysForWorker({ holidays }, MONTH, offDays.get(r.userId), l.wageType !== 'daily') ?? 0
    const dayRate = wd > 0 ? l.monthlyWage / wd : 0
    const dh = l.dailyHours || 8
    const hourRate = dayRate / dh
    const dec = r.otDecision ?? {}
    const punches = await AttendancePunch.find({ orgId: ORG, userId: r.userId, at: {
      $gte: new Date(`${r.date}T00:00:00+05:30`), $lte: new Date(`${r.date}T23:59:59+05:30`) } })
      .select('type at verdict source').sort({ at: 1 }).lean() as any[]

    console.log('─'.repeat(78))
    console.log(`${r.userName}   ${r.date} (${holidays.has(r.date) ? 'HOLIDAY' : DOW[new Date(`${r.date}T00:00:00Z`).getUTCDay()] + ' — their weekly off'})`)
    console.log(`  attendanceDayId : ${r._id}`)
    console.log(`  wage            : ₹${l.monthlyWage}/mo · ${wd} working days · ₹${Math.round(dayRate)}/day · ${dh}h/day · ₹${hourRate.toFixed(2)}/h`)
    console.log(`  disposition     : ${r.disposition} (${r.dispositionSource})`)
    console.log(`  workedMinutes   : ${r.workedMinutes ?? 0}${(r.workedMinutes ?? 0) === 0 ? '   << NO PUNCH DATA' : ` (${((r.workedMinutes ?? 0) / 60).toFixed(2)}h)`}`)
    console.log(`  otMinutes       : ${r.otMinutes ?? 0} (source: ${r.otSource ?? '—'})`)
    console.log(`  otDecision      : ${st.toUpperCase()} · minutes ${dec.minutes ?? '—'}`)
    console.log(`                    submitted by ${dec.submittedByName || dec.submittedBy || '—'}${dec.submittedAt ? ' at ' + IST(dec.submittedAt) : ''}`)
    console.log(`                    decided   by ${dec.decidedByName || dec.decidedBy || '—'}${dec.at ? ' at ' + IST(dec.at) : ''}`)
    if (dec.note) console.log(`                    note: ${dec.note}`)
    if (dec.sendBackReason) console.log(`                    sendBackReason: ${dec.sendBackReason}`)
    console.log(`  punches         : ${punches.length ? punches.map(p => `${p.type}@${IST(p.at).split(', ')[1]}(${p.verdict})`).join('  ') : 'none'}`)
    console.log(`  exceptions      : ${(r.exceptions ?? []).map((e: any) => e.code).join(', ') || 'none'}`)
    const oldPay = Math.round(dayRate + ((dec.minutes ?? 0) / 60) * hourRate * (closed.policySnapshot?.otMultiplier ?? 1))
    const newPay = Math.round((st === 'approved' ? (dec.minutes ?? 0) : 0) / 60 * hourRate)
    console.log(`  PAID (old rule) : ₹${oldPay}   = full day ₹${Math.round(dayRate)} + ${dec.minutes ?? 0} min OT`)
    console.log(`  WOULD PAY now   : ₹${newPay}   = ${st === 'approved' ? (dec.minutes ?? 0) + ' min only' : 'nothing (rejected)'}   → Δ ₹${newPay - oldPay}`)
    console.log(`  CORRECT otMinutes = the hours actually worked that day.`)
    console.log(`     a full ${dh}h day = ${dh * 60} min → ₹${Math.round(dayRate)}`)
  }
  console.log('─'.repeat(78))
}
main().then(() => process.exit(0)).catch(e => { console.error(e); process.exit(1) })
