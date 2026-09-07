import { describe, it, test, expect, beforeEach } from 'vitest'
import { connectDB } from './db'
import { makeOrg, makeUser } from './test/http'
import AttendanceDay from './models/AttendanceDay'
import AttendancePunch from './models/AttendancePunch'
import WorkerWage from './models/WorkerWage'
import Organization from './models/Organization'
import { computeMonth } from './services/payroll'
import { materializeMonth } from './services/attendanceCalendar'
import { recomputeDay } from './services/attendance'
import { isNonWorkingDay } from './services/calendarDay'

// Pay rules redefined 2026-09-07 (Shobhit), after HR ran the August 2026 payroll and asked why a
// worker showed 27 days in a 26-day month:
//
//   1. The payout Days column is `worked / possible`, and a day worked on the worker's own weekly
//      off (or a holiday) NEVER counts in the numerator — it is not a working day.
//   2. That day is paid as OVERTIME, pro-rated by hours, at 1x: dailyRate x worked/dailyHours.
//      This supersedes the 2026-08-20 rule that paid it as a plain extra day.
//   3. `otThresholdMinutes` does not apply to an off day. A 20-minute call-in on a rest day is
//      real pay, not a rounding error.
//   4. Everything divides by the worker's OWN working days — no page may use a different figure.
//
// June 2026 throughout: 30 days starting on a Monday. With one named holiday (a Wednesday), a
// Sunday-off worker has 30 − 4 Sundays − 1 holiday = 25 working days, so WAGE 25000 makes a day
// worth exactly 1000 and an hour exactly 125.

const MONTH = '2026-06'
const WAGE = 25000
const WD = 25                 // working days for a Sunday-off worker in this month
const DAY_RATE = 1000         // 25000 / 25 working days
const HOUR_RATE = 125         // 1000 / 8 stipulated hours
const SUN = 0
const A_SUNDAY = '2026-06-07'   // their weekly off
const A_MONDAY = '2026-06-08'   // an ordinary working day
const A_HOLIDAY = '2026-06-10'  // a Wednesday, named as a holiday below

let orgId: string
let ravi: any

beforeEach(async () => {
  await connectDB()
  // weeklyOffDays deliberately EMPTY — prod's actual state. Nothing may fall back to it.
  // otMultiplier 1: overtime is paid at the plain hourly rate, no premium (Shobhit, 2026-09-07).
  orgId = await makeOrg(undefined, {
    settings: {
      weeklyOffDays: [],
      holidayCalendar: [{ date: A_HOLIDAY, name: 'Test holiday' }],
      attendance: { enabled: true, absenceDivisor: 26, otMultiplier: 1, otThresholdMinutes: 30 },
    },
  })
  ravi = await makeUser(orgId, {
    displayName: 'Ravi', joinedOn: new Date('2026-01-01'), wageType: 'daily',
  })
  await WorkerWage.create({
    orgId, userId: ravi.firebaseUid, userName: 'Ravi',
    monthlyWage: WAGE, dailyHours: 8, effectiveMonth: '2026-01', weeklyOffDay: SUN, createdBy: 'seed',
  })
})

const mkWorker = async (name: string, opts: { daily?: boolean; joinedOn?: string } = {}) =>
  makeUser(orgId, {
    displayName: name,
    wageType: opts.daily ? 'daily' : 'monthly',
    joinedOn: new Date(opts.joinedOn ?? '2026-01-01'),
  })

async function enrol(user: any, offDay: number | undefined) {
  await WorkerWage.create({
    orgId, userId: user.firebaseUid, userName: user.displayName,
    monthlyWage: WAGE, dailyHours: 8, effectiveMonth: '2026-01',
    ...(offDay == null ? {} : { weeklyOffDay: offDay }),
    createdBy: 'seed',
  })
}

/** Materialize the month and mark every undecided day present — a clean, fully-worked month. */
async function cleanMonth() {
  await materializeMonth(orgId, MONTH, 'seed')
  await AttendanceDay.updateMany(
    { orgId, disposition: null },
    { $set: { disposition: 'present', dispositionSource: 'human', dispositionAt: new Date() } },
  )
}

/** Mark a date worked, as materialization does when a punch lands on it: `present`, with minutes. */
const markWorked = (user: any, date: string, minutes: number) =>
  AttendanceDay.updateOne(
    { orgId, userId: user.firebaseUid, date },
    { $set: { disposition: 'present', dispositionSource: 'human', workedMinutes: minutes } },
  )

/** Approve `minutes` of overtime on a date, so it actually reaches a payout. */
const approveOt = (user: any, date: string, minutes: number) =>
  AttendanceDay.updateOne(
    { orgId, userId: user.firebaseUid, date },
    { $set: { otMinutes: minutes, otSource: 'human', otDecision: { state: 'approved', minutes } } },
  )

const lineFor = async (userId: string) =>
  (await computeMonth(orgId, MONTH)).lines.find(l => l.userId === userId)!

/** A real punched shift: in at 09:00 IST, out `hours` later. */
async function punchShift(user: any, hours: number, date: string) {
  await AttendancePunch.create({
    orgId, userId: user.firebaseUid, userName: user.displayName, type: 'in',
    at: new Date(`${date}T03:30:00Z`), verdict: 'inside', source: 'self', createdBy: 'u',
  })
  const outAt = new Date(Date.parse(`${date}T03:30:00Z`) + hours * 3600_000)
  await AttendancePunch.create({
    orgId, userId: user.firebaseUid, userName: user.displayName, type: 'out',
    at: outAt, verdict: 'inside', source: 'self', createdBy: 'u',
  })
}

const dayOn = (user: any, date: string) =>
  AttendanceDay.findOne({ orgId, userId: user.firebaseUid, date }).lean() as any

// ── the classifier both the numerator and the denominator read ───────────────

describe('isNonWorkingDay is the single rule', () => {
  const holidays = new Set([A_HOLIDAY])

  test('the worker own off day and a named holiday are both non-working', () => {
    expect(isNonWorkingDay(A_SUNDAY, SUN, holidays)).toBe(true)
    expect(isNonWorkingDay(A_HOLIDAY, SUN, holidays)).toBe(true)
    expect(isNonWorkingDay(A_MONDAY, SUN, holidays)).toBe(false)
  })

  test('an unset off day makes ONLY holidays non-working — it never guesses Sunday', () => {
    // Guessing here would book an ordinary Sunday's whole shift as overtime for a worker nobody
    // has configured. The line is unpriceable anyway and the close is blocked until it is set.
    expect(isNonWorkingDay(A_SUNDAY, undefined, holidays)).toBe(false)
    expect(isNonWorkingDay(A_HOLIDAY, undefined, holidays)).toBe(true)
  })
})

// ── the Days column: worked / possible ───────────────────────────────────────

describe('the Days count stops over-counting', () => {
  it('a daily worker who works their off day is NOT credited a 27th day', async () => {
    await cleanMonth()
    await markWorked(ravi, A_SUNDAY, 8 * 60)

    const line = await lineFor(ravi.firebaseUid)
    // This is HR's August complaint, in miniature: before the fix this read 27 against a 26-day
    // month, because a punch on an off day dispositions `present` and `present` was counted blind.
    expect(line.workingDays).toBe(WD)
    expect(line.presentDays).toBe(WD)
    expect(line.offDayWorkedDays).toBe(1)
  })

  it('a monthly worker over-counts the same way, and is fixed the same way', async () => {
    const meena = await mkWorker('Meena')
    await enrol(meena, SUN)
    await cleanMonth()
    await markWorked(meena, A_SUNDAY, 8 * 60)

    const line = await lineFor(meena.firebaseUid)
    expect(line.payableDays).toBe(WD)
    expect(line.offDayWorkedDays).toBe(1)
    // Salary is paid for the month regardless, so the money is untouched — display only.
    expect(line.earned).toBe(WAGE)
  })

  it('a holiday worked is treated exactly like a week-off day', async () => {
    await cleanMonth()
    await markWorked(ravi, A_HOLIDAY, 8 * 60)

    const line = await lineFor(ravi.firebaseUid)
    // The holiday is already out of the denominator; working it does not put it back in.
    expect(line.workingDays).toBe(WD)
    expect(line.presentDays).toBe(WD)
    expect(line.offDayWorkedDays).toBe(1)
  })

  it('a part-month monthly joiner stops being over-paid for their off day', async () => {
    const late = await mkWorker('Late', { joinedOn: '2026-06-15' })
    await enrol(late, SUN)
    await cleanMonth()
    const before = await lineFor(late.firebaseUid)

    await markWorked(late, '2026-06-21', 8 * 60)   // a Sunday inside their employment
    const after = await lineFor(late.firebaseUid)

    // `earned` here is dayRate x payableDays, so the inflated day was real money.
    expect(after.payableDays).toBe(before.payableDays)
    expect(after.earned).toBe(before.earned)
    expect(after.offDayWorkedDays).toBe(1)
  })
})

// ── what an off day pays ─────────────────────────────────────────────────────

describe('an off day is paid as pro-rated overtime at 1x', () => {
  it('a FULL off-day shift is revenue-neutral against the old whole-day rule', async () => {
    await cleanMonth()
    await markWorked(ravi, A_SUNDAY, 8 * 60)
    await approveOt(ravi, A_SUNDAY, 8 * 60)

    const line = await lineFor(ravi.firebaseUid)
    expect(line.earned).toBe(DAY_RATE * WD)          // 25000 — the month's working days
    expect(line.otPay).toBe(DAY_RATE)                // one full day's worth, as overtime
    // The old rule paid dayRate x 26 as `earned` — counting the off day as a 26th working day.
    // Same money, different bucket: this is a reclassification, not a restatement, which is what
    // lets August be recomputed without anybody's take-home moving.
    expect(line.netPayable).toBe(DAY_RATE * (WD + 1))
  })

  it('a HALF off-day shift pays half — the hours are what is measured', async () => {
    await cleanMonth()
    await markWorked(ravi, A_SUNDAY, 4 * 60)
    await approveOt(ravi, A_SUNDAY, 4 * 60)

    const line = await lineFor(ravi.firebaseUid)
    expect(line.otPay).toBe(4 * HOUR_RATE)           // 500, not a whole day
    expect(line.netPayable).toBe(DAY_RATE * WD + 500)
  })

  it('a LONG off-day shift pays for every hour, with no premium on any of them', async () => {
    await cleanMonth()
    await markWorked(ravi, A_SUNDAY, 10 * 60)
    await approveOt(ravi, A_SUNDAY, 10 * 60)

    const line = await lineFor(ravi.firebaseUid)
    // 10 x 125 = 1250. At the old 1.5x multiplier this would have been 1875.
    expect(line.otPay).toBe(10 * HOUR_RATE)
  })

  it('UNAPPROVED off-day overtime pays nothing — approval is the gate', async () => {
    await cleanMonth()
    await markWorked(ravi, A_SUNDAY, 8 * 60)
    await AttendanceDay.updateOne(
      { orgId, userId: ravi.firebaseUid, date: A_SUNDAY },
      { $set: { otMinutes: 8 * 60, otSource: 'auto', otDecision: { state: 'pending', minutes: 8 * 60 } } },
    )

    const line = await lineFor(ravi.firebaseUid)
    expect(line.otPay).toBe(0)
    expect(line.offDayOtMinutes).toBe(0)
    // And the day is still not counted as a working day, so it cannot be paid twice by accident.
    expect(line.presentDays).toBe(WD)
  })

  it('ordinary weekday overtime is paid at 1x too', async () => {
    await cleanMonth()
    await approveOt(ravi, A_MONDAY, 2 * 60)

    const line = await lineFor(ravi.firebaseUid)
    expect(line.otPay).toBe(2 * HOUR_RATE)           // 250, not 375
    expect(line.offDayWorkedDays).toBe(0)            // a normal day, whatever the overtime
  })

  it('a worker with no off day set is priced at nothing and invents no off-day pay', async () => {
    const nobody = await mkWorker('Nobody', { daily: true })
    await enrol(nobody, undefined)
    await cleanMonth()
    await markWorked(nobody, A_SUNDAY, 8 * 60)
    await approveOt(nobody, A_SUNDAY, 8 * 60)

    const line = await lineFor(nobody.firebaseUid)
    expect(line.missingOffDay).toBe(true)
    expect(line.workingDays).toBeUndefined()
    expect(line.earned).toBe(0)
    expect(line.otPay).toBe(0)
  })
})

// ── deriving the overtime from real punches ──────────────────────────────────

describe('an off-day shift books its WHOLE length as overtime', () => {
  it('8 hours on a week-off day derives 480 minutes, not 0', async () => {
    await cleanMonth()
    await punchShift(ravi, 8, A_SUNDAY)
    await recomputeDay(orgId, ravi.firebaseUid, A_SUNDAY, 'u')

    // On a working day this shift is exactly the stipulated day and books nothing.
    expect((await dayOn(ravi, A_SUNDAY)).otMinutes).toBe(480)
  })

  it('the same 8 hours on an ordinary weekday books nothing', async () => {
    await cleanMonth()
    await punchShift(ravi, 8, A_MONDAY)
    await recomputeDay(orgId, ravi.firebaseUid, A_MONDAY, 'u')

    expect((await dayOn(ravi, A_MONDAY)).otMinutes).toBe(0)
  })

  it('a SHORT off-day shift is not swallowed by the 30-minute threshold', async () => {
    // The threshold exists so punching out seven minutes late does not create an approval task.
    // A 20-minute call-in on a rest day is not that — it is a day somebody came in for, and
    // dropping it forfeits real pay (Shobhit, 2026-09-07).
    await cleanMonth()
    await AttendancePunch.create({
      orgId, userId: ravi.firebaseUid, userName: 'Ravi', type: 'in',
      at: new Date(`${A_SUNDAY}T03:30:00Z`), verdict: 'inside', source: 'self', createdBy: 'u',
    })
    await AttendancePunch.create({
      orgId, userId: ravi.firebaseUid, userName: 'Ravi', type: 'out',
      at: new Date(`${A_SUNDAY}T03:50:00Z`), verdict: 'inside', source: 'self', createdBy: 'u',
    })
    await recomputeDay(orgId, ravi.firebaseUid, A_SUNDAY, 'u')

    expect((await dayOn(ravi, A_SUNDAY)).otMinutes).toBe(20)
  })

  it('a holiday shift books the same way a week-off shift does', async () => {
    await cleanMonth()
    await punchShift(ravi, 8, A_HOLIDAY)
    await recomputeDay(orgId, ravi.firebaseUid, A_HOLIDAY, 'u')

    expect((await dayOn(ravi, A_HOLIDAY)).otMinutes).toBe(480)
  })

  it('a MONTHLY worker books no off-day overtime — a salary covers the month', async () => {
    const meena = await mkWorker('Meena')
    await enrol(meena, SUN)
    await cleanMonth()
    await punchShift(meena, 8, A_SUNDAY)
    await recomputeDay(orgId, meena.firebaseUid, A_SUNDAY, 'u')

    expect((await dayOn(meena, A_SUNDAY)).otMinutes).toBe(0)
  })

  it('a worker with no off day set books no off-day overtime on a Sunday', async () => {
    const nobody = await mkWorker('Nobody', { daily: true })
    await enrol(nobody, undefined)
    await cleanMonth()
    await punchShift(nobody, 8, A_SUNDAY)
    await recomputeDay(orgId, nobody.firebaseUid, A_SUNDAY, 'u')

    expect((await dayOn(nobody, A_SUNDAY)).otMinutes).toBe(0)
  })
})
