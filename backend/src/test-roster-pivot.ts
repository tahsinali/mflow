import { test, expect, beforeEach } from 'vitest'
import { connectDB } from './db'
import { makeOrg, makeUser } from './test/http'
import AttendanceDay from './models/AttendanceDay'
import WorkerWage from './models/WorkerWage'
import { enrolledWorkers, materializeMonth, materializeRange } from './services/attendanceCalendar'
import { computeMonth, openItems } from './services/payroll'

// THE ROSTER PIVOT. "Who is on payroll" used to be inferred from the wage register and gated on
// `User.isActive`. It is now: a USER EMPLOYED in the window (joinedOn/leftOn) who appears on the
// wage register at all. Two conflations this file exists to keep dead:
//
//   - `isActive` is app ACCESS, not employment. Switching off a login must never stop paying
//     someone for days they worked (floor logins get deactivated for reasons that have nothing to
//     do with employment — shared codes, lost PINs).
//   - a wage row's presence enrols; its RATE being in force for the month is a separate warning.
//     `WorkerWage.active` is not a resignation and is read by nothing here.
//
// The month is 2026-06 — safely past, so materialization covers it in full.

const MONTH = '2026-06'
const WAGE = 26000

let orgId: string
let ravi: any

beforeEach(async () => {
  await connectDB()
  orgId = await makeOrg(undefined, {
    settings: {
      weeklyOffDays: [0],
      attendance: { enabled: true, absenceDivisor: 26, otMultiplier: 1.5, otThresholdMinutes: 30 },
    },
  })
  ravi = await makeUser(orgId, { displayName: 'Ravi', joinedOn: new Date('2026-01-01') })
})

async function enrol(user: any, overrides: Record<string, unknown> = {}) {
  await WorkerWage.create({
    orgId, userId: user.firebaseUid, userName: user.displayName,
    monthlyWage: WAGE, effectiveMonth: '2026-01', createdBy: 'seed', ...overrides,
  })
}

const rosterIds = async () => (await enrolledWorkers(orgId)).map(w => w.userId)
const datesFor = async (userId: string) =>
  (await AttendanceDay.find({ orgId, userId }).sort({ date: 1 }).select('date').lean() as any[])
    .map(d => d.date)
const lineFor = async (userId: string, month = MONTH) =>
  (await computeMonth(orgId, month)).lines.find(l => l.userId === userId)

// ── 1.1 employment, not the login flag ───────────────────────────────────────

test('an employed worker with a rate is on the roster and paid', async () => {
  await enrol(ravi)
  expect(await rosterIds()).toEqual([ravi.firebaseUid])

  await materializeMonth(orgId, MONTH, 'seed')
  expect(await datesFor(ravi.firebaseUid)).toHaveLength(30)
  expect((await lineFor(ravi.firebaseUid))!.monthlyWage).toBe(WAGE)
})

test('a deactivated login is still employed, still on the roster, still paid', async () => {
  // The pivot in one test: isActive is Firebase access (routes/users.ts disables the account and
  // revokes tokens). It has no date, so it cannot say which days to pay — and it used to exclude.
  const noLogin = await makeUser(orgId, {
    displayName: 'No Login', joinedOn: new Date('2026-01-01'), isActive: false,
  })
  await enrol(noLogin)

  expect(await rosterIds()).toContain(noLogin.firebaseUid)
  await materializeMonth(orgId, MONTH, 'seed')
  expect(await datesFor(noLogin.firebaseUid)).toHaveLength(30)
  expect((await lineFor(noLogin.firebaseUid))!.monthlyWage).toBe(WAGE)
})

test('a wage row with no joinedOn is NOT on the roster', async () => {
  // No employment start date = nobody entered this person as an employee. Inventing one from
  // createdAt (the old fallback) manufactured absences, and a payslip, out of an account age.
  const undated = await makeUser(orgId, { displayName: 'Undated' })
  await enrol(undated)
  await enrol(ravi)

  expect(await rosterIds()).toEqual([ravi.firebaseUid])
  await materializeMonth(orgId, MONTH, 'seed')
  expect(await datesFor(undated.firebaseUid)).toEqual([])
  expect(await lineFor(undated.firebaseUid)).toBeUndefined()
  // And they are not a "missing wage" warning either — they are not on the payroll at all.
  expect((await openItems(orgId, MONTH)).workersWithoutWage).toEqual([])
})

test('a user with no wage row at all is not on the roster', async () => {
  // Unchanged by the pivot, and load-bearing: without it every salaried manager who never punches
  // generates an unresolved day for the supervisor, every single day.
  const manager = await makeUser(orgId, { displayName: 'Salaried Manager', joinedOn: new Date('2026-01-01') })
  await enrol(ravi)

  expect(await rosterIds()).toEqual([ravi.firebaseUid])
  await materializeMonth(orgId, MONTH, 'seed')
  expect(await datesFor(manager.firebaseUid)).toEqual([])
})

// ── departure is leftOn, and it is enforced per DATE ─────────────────────────

test('a departed worker stops generating days at leftOn and drops off later months', async () => {
  const leaver = await makeUser(orgId, {
    displayName: 'Leaver', joinedOn: new Date('2026-01-01'), leftOn: new Date('2026-06-15'),
  })
  await enrol(leaver)

  await materializeMonth(orgId, MONTH, 'seed')
  const dates = await datesFor(leaver.firebaseUid)
  expect(dates[0]).toBe('2026-06-01')
  expect(dates[dates.length - 1]).toBe('2026-06-15')

  // June still pays them for the part of the month they worked...
  expect((await lineFor(leaver.firebaseUid))!.partialMonth).toBe(true)
  // ...and July does not exist for them: no days, no ₹0 line.
  await materializeMonth(orgId, '2026-07', 'seed')
  expect(await datesFor(leaver.firebaseUid)).toEqual(dates)
  expect(await lineFor(leaver.firebaseUid, '2026-07')).toBeUndefined()
})

test('the employment window is applied per date, not per range', async () => {
  // The rolling 45-day queue window straddles joins and departures, so a range-level check would
  // materialize a resigned worker's whole lookback — the bug this replaces.
  const brief = await makeUser(orgId, {
    displayName: 'Brief Stint', joinedOn: new Date('2026-06-10'), leftOn: new Date('2026-06-12'),
  })
  await enrol(brief)

  await materializeRange(orgId, '2026-06-01', '2026-06-30', 'seed')
  expect(await datesFor(brief.firebaseUid)).toEqual(['2026-06-10', '2026-06-11', '2026-06-12'])
})

// ── 1.2 the rate is a warning, the wage-row toggle is not a resignation ──────

test('an employed worker with no rate in force is FLAGGED, not dropped', async () => {
  const future = await makeUser(orgId, { displayName: 'Rate Pending', joinedOn: new Date('2026-01-01') })
  await enrol(future, { effectiveMonth: '2026-09' })   // on the register, but nothing in force for June
  await enrol(ravi)

  expect(await rosterIds()).toContain(future.firebaseUid)
  await materializeMonth(orgId, MONTH, 'seed')
  // Still accounted for day by day — the mill owes them attendance either way.
  expect(await datesFor(future.firebaseUid)).toHaveLength(30)
  // And the gap surfaces as a blocker rather than as a silent ₹0 payslip.
  expect((await openItems(orgId, MONTH)).workersWithoutWage).toEqual(['Rate Pending'])
  expect((await lineFor(future.firebaseUid))!.missingWage).toBe(true)
})

test('a zero rate is flagged too', async () => {
  const zero = await makeUser(orgId, { displayName: 'Zero Rate', joinedOn: new Date('2026-01-01') })
  await enrol(zero, { monthlyWage: 0 })

  expect((await openItems(orgId, MONTH)).workersWithoutWage).toEqual(['Zero Rate'])
})

test('an inactive wage row does not remove an employed worker from the roster', async () => {
  // Departure is leftOn on the person. WorkerWage.active is a rate-book flag and is read by
  // nothing in the enrolment path — a toggle there must not silently stop paying somebody.
  await enrol(ravi, { active: false })

  expect(await rosterIds()).toEqual([ravi.firebaseUid])
  await materializeMonth(orgId, MONTH, 'seed')
  expect(await datesFor(ravi.firebaseUid)).toHaveLength(30)
  expect((await lineFor(ravi.firebaseUid))!.monthlyWage).toBe(WAGE)
})
