import { test, expect, beforeEach } from 'vitest'
import { connectDB } from './db'
import { as, expectDenied, makeOrg, makeUser } from './test/http'
import AttendanceDay from './models/AttendanceDay'
import AttendancePunch from './models/AttendancePunch'
import WorkerWage from './models/WorkerWage'
import Organization from './models/Organization'
import { materializeRange, eachDate, weekdayOf, shiftDate, workingDaysInMonth } from './services/attendanceCalendar'
import { recomputeDay } from './services/attendance'

// Day materialization: the piece Phase 1 could not provide. A worker who never punched produces no
// AttendanceDay at all, so payroll has to build days from the CALENDAR and let the punches fill
// them in — not the other way round.

let orgId: string
let ravi: any
const sup = () => as({ roles: ['supervisor'], orgId })

async function enrol(user: any, monthlyWage = 26000) {
  // `weeklyOffDay` is the ONLY source of a worker's off day — there is no org-level fallback, so a
  // worker without one auto-marks nothing and every off day reaches the queue instead. Sunday here
  // matches what the org-level `weeklyOffDays: [0]` used to provide for these cases.
  await WorkerWage.create({
    orgId, userId: user.firebaseUid, userName: user.displayName,
    monthlyWage, effectiveMonth: '2026-01', weeklyOffDay: 0, createdBy: 'seed',
  })
}

const daysFor = (userId: string) =>
  AttendanceDay.find({ orgId, userId }).sort({ date: 1 }).lean() as any

beforeEach(async () => {
  await connectDB()
  orgId = await makeOrg(undefined, { settings: { weeklyOffDays: [0], holidays: ['2026-08-15'] } })
  ravi = await makeUser(orgId, { displayName: 'Ravi', joinedOn: new Date('2026-01-01') })
})

test('materializes one row per calendar date, weekly offs and holidays auto-set', async () => {
  await enrol(ravi)
  await materializeRange(orgId, '2026-08-10', '2026-08-16', 'actor')

  const days = await daysFor(ravi.firebaseUid)
  expect(days).toHaveLength(7)

  const byDate = Object.fromEntries(days.map((d: any) => [d.date, d]))
  expect(byDate['2026-08-15'].disposition).toBe('holiday')
  for (const d of days) {
    if (d.date === '2026-08-15') continue
    expect(d.disposition).toBe(weekdayOf(d.date) === 0 ? 'weekly_off' : null)
  }
  // A working day nobody explained is what the queue is made of.
  expect(days.filter((d: any) => d.disposition === null).length).toBeGreaterThan(0)
})

test('only workers with a wage on file are materialized', async () => {
  const noWage = await makeUser(orgId, { displayName: 'Unpaid Manager' })
  await enrol(ravi)
  await materializeRange(orgId, '2026-08-10', '2026-08-12', 'actor')

  expect(await daysFor(ravi.firebaseUid)).toHaveLength(3)
  // Otherwise every salaried manager who never punches floods the supervisor's queue daily.
  expect(await daysFor(noWage.firebaseUid)).toHaveLength(0)
})

test('no day is created outside the employment window', async () => {
  const late = await makeUser(orgId, {
    displayName: 'Late Joiner',
    joinedOn: new Date('2026-08-12'), leftOn: new Date('2026-08-14'),
  })
  await enrol(late)
  await materializeRange(orgId, '2026-08-10', '2026-08-16', 'actor')

  const dates = (await daysFor(late.firebaseUid)).map((d: any) => d.date)
  expect(dates).toEqual(['2026-08-12', '2026-08-13', '2026-08-14'])
})

test('re-running writes nothing new', async () => {
  await enrol(ravi)
  const first = await materializeRange(orgId, '2026-08-10', '2026-08-16', 'actor')
  expect(first.created).toBe(7)

  const second = await materializeRange(orgId, '2026-08-10', '2026-08-16', 'actor')
  expect(second.created).toBe(0)
  expect(second.updated).toBe(0)
  expect(await daysFor(ravi.firebaseUid)).toHaveLength(7)
})

test('a human disposition is never overwritten by re-materialization', async () => {
  await enrol(ravi)
  await materializeRange(orgId, '2026-08-10', '2026-08-16', 'actor')

  // A supervisor says the holiday was actually worked.
  const holiday = await AttendanceDay.findOne({ orgId, userId: ravi.firebaseUid, date: '2026-08-15' })
  await sup().post(`/api/attendance/day/${holiday!._id}/disposition`).send({ disposition: 'present' })

  await materializeRange(orgId, '2026-08-10', '2026-08-16', 'actor')
  const after = await AttendanceDay.findOne({ orgId, userId: ravi.firebaseUid, date: '2026-08-15' }).lean() as any
  expect(after.disposition).toBe('present')
  expect(after.dispositionSource).toBe('human')
})

test('punches beat the calendar — a Sunday that was worked is present, not weekly_off', async () => {
  await enrol(ravi)
  const sunday = eachDate('2026-08-01', '2026-08-31').find(d => weekdayOf(d) === 0)!

  await materializeRange(orgId, sunday, sunday, 'actor')
  expect((await AttendanceDay.findOne({ orgId, userId: ravi.firebaseUid, date: sunday }).lean() as any).disposition).toBe('weekly_off')

  await AttendancePunch.create({
    orgId, userId: ravi.firebaseUid, userName: 'Ravi', type: 'in',
    at: new Date(`${sunday}T04:00:00Z`), verdict: 'inside', source: 'self', createdBy: 'u',
  })
  await AttendancePunch.create({
    orgId, userId: ravi.firebaseUid, userName: 'Ravi', type: 'out',
    at: new Date(`${sunday}T12:00:00Z`), verdict: 'inside', source: 'self', createdBy: 'u',
  })
  await recomputeDay(orgId, ravi.firebaseUid, sunday, 'u')

  const after = await AttendanceDay.findOne({ orgId, userId: ravi.firebaseUid, date: sunday }).lean() as any
  expect(after.disposition).toBe('present')
})

// The floor. Without it, the first materialization run walks its full lookback into a period the
// feature was never live for and manufactures a queue nobody was asked to clear — which is exactly
// what the 2026-08-06 deploy did: 597 undecided days back to 22 June, and an alarm email to match.
test('no day before dispositionsFrom is ever materialized', async () => {
  await Organization.updateOne({ slug: orgId }, { $set: { 'settings.attendance.dispositionsFrom': '2026-08-13' } })
  await enrol(ravi)
  await materializeRange(orgId, '2026-08-10', '2026-08-16', 'actor')

  const dates = (await daysFor(ravi.firebaseUid)).map((d: any) => d.date)
  expect(dates).toEqual(['2026-08-13', '2026-08-14', '2026-08-15', '2026-08-16'])
})

test('a range entirely before the floor produces nothing', async () => {
  await Organization.updateOne({ slug: orgId }, { $set: { 'settings.attendance.dispositionsFrom': '2026-08-13' } })
  await enrol(ravi)
  const r = await materializeRange(orgId, '2026-07-01', '2026-07-31', 'actor')
  expect(r.created).toBe(0)
  expect(await daysFor(ravi.firebaseUid)).toHaveLength(0)
})

test('no floor configured keeps the previous behaviour', async () => {
  await enrol(ravi)
  await materializeRange(orgId, '2026-08-10', '2026-08-12', 'actor')
  expect(await daysFor(ravi.firebaseUid)).toHaveLength(3)
})

// ── the disposition route ────────────────────────────────────────────────────

test('dispositioning is gated to supervisor and above', async () => {
  await enrol(ravi)
  await materializeRange(orgId, '2026-08-10', '2026-08-11', 'actor')
  const day = await AttendanceDay.findOne({ orgId, userId: ravi.firebaseUid })
  expectDenied(await as({ roles: ['packer'], orgId }).post(`/api/attendance/day/${day!._id}/disposition`).send({ disposition: 'present' }))
  expectDenied(await as({ roles: ['supervisor'], orgId: await makeOrg() }).post(`/api/attendance/day/${day!._id}/disposition`).send({ disposition: 'present' }))
})

test('unauthorised leave requires a reason; other dispositions refuse one', async () => {
  await enrol(ravi)
  await materializeRange(orgId, '2026-08-10', '2026-08-11', 'actor')
  const day = await AttendanceDay.findOne({ orgId, userId: ravi.firebaseUid })
  const post = (body: any) => sup().post(`/api/attendance/day/${day!._id}/disposition`).send(body)

  expect((await post({ disposition: 'unauthorised_leave' })).body.error).toBe('reason_required')
  expect((await post({ disposition: 'unauthorised_leave', unauthorisedReason: 'hungover' })).body.error).toBe('reason_required')
  // A reason left over from a mis-click would corrupt the absence-pattern reporting it exists for.
  expect((await post({ disposition: 'approved_leave', unauthorisedReason: 'unwell' })).body.error).toBe('reason_not_allowed')

  const ok = await post({ disposition: 'unauthorised_leave', unauthorisedReason: 'unwell', note: 'called in' })
  expect(ok.status).toBe(200)
  expect(ok.body.day.disposition).toBe('unauthorised_leave')
  expect(ok.body.day.unauthorisedReason).toBe('unwell')
  expect(ok.body.day.dispositionSource).toBe('human')
})

test('changing a disposition appends to history rather than replacing it', async () => {
  await enrol(ravi)
  await materializeRange(orgId, '2026-08-10', '2026-08-11', 'actor')
  const day = await AttendanceDay.findOne({ orgId, userId: ravi.firebaseUid })
  const post = (body: any) => sup().post(`/api/attendance/day/${day!._id}/disposition`).send(body)

  await post({ disposition: 'unauthorised_leave', unauthorisedReason: 'no_intimation' })
  const res = await post({ disposition: 'approved_leave', note: 'produced a medical note' })

  expect(res.body.day.disposition).toBe('approved_leave')
  // Reclassifying must clear the old reason, or a day reads as approved leave WITH an
  // unauthorised reason attached and the pattern report double-counts it.
  expect(res.body.day.unauthorisedReason).toBeNull()
  const events = res.body.day.history.map((h: any) => h.event)
  expect(events).toEqual(['dispositioned', 'disposition_changed'])
})

test('the queue excludes today and returns unresolved days oldest first', async () => {
  await enrol(ravi)
  const res = await sup().get('/api/attendance/queue')
  expect(res.status).toBe(200)

  const today = res.body.today
  expect(res.body.days.every((d: any) => d.date < today)).toBe(true)
  expect(res.body.days.every((d: any) => d.disposition === null)).toBe(true)

  const dates = res.body.days.map((d: any) => d.date)
  expect([...dates].sort()).toEqual(dates)

  // A worker who hasn't punched by mid-morning is not absent — queuing them would train
  // supervisors to dismiss the queue.
  const todayRow = await AttendanceDay.findOne({ orgId, userId: ravi.firebaseUid, date: today }).lean()
  expect(todayRow).toBeNull()
  const yesterdayRow = await AttendanceDay.findOne({ orgId, userId: ravi.firebaseUid, date: shiftDate(today, -1) }).lean()
  expect(yesterdayRow).not.toBeNull()
})

test('a dispositioned day leaves the queue', async () => {
  await enrol(ravi)
  const before = await sup().get('/api/attendance/queue')
  const target = before.body.days[0]
  expect(target).toBeTruthy()

  await sup().post(`/api/attendance/day/${target._id}/disposition`)
    .send({ disposition: 'unauthorised_leave', unauthorisedReason: 'no_intimation' })

  const after = await sup().get('/api/attendance/queue')
  expect(after.body.days.map((d: any) => d._id)).not.toContain(target._id)
  expect(after.body.days).toHaveLength(before.body.days.length - 1)
})

// ── workingDaysInMonth (Phase 6 — MIS daily-worker estimate) ─────────────────
// Calendar-only by design (design doc §5): never reads AttendanceDay, so this is a pure function of
// the org's weeklyOffDays/holidays and the month string, tested directly against no DB fixture at all.

test('workingDaysInMonth counts every date that is neither a weekly off nor a holiday', () => {
  // August 2026: 31 days, 5 Sundays (2,9,16,23,30), + one Saturday holiday (15th, not a Sunday) → 25.
  const cal = { weeklyOffDays: [0], holidays: new Set(['2026-08-15']) }
  expect(workingDaysInMonth(cal, '2026-08')).toBe(25)
})

test('workingDaysInMonth with no weekly offs or holidays counts every day in the month', () => {
  const cal = { weeklyOffDays: [], holidays: new Set<string>() }
  expect(workingDaysInMonth(cal, '2026-02')).toBe(28)   // 2026 is not a leap year
})

test('a holiday that falls on an already-off weekday is not double-subtracted', () => {
  // 2026-08-02 is itself a Sunday — already excluded by weeklyOffDays, so listing it as a holiday
  // too must not push the count below the true number of non-working days.
  const withoutDupe = { weeklyOffDays: [0], holidays: new Set<string>() }
  const withDupe = { weeklyOffDays: [0], holidays: new Set(['2026-08-02']) }
  expect(workingDaysInMonth(withDupe, '2026-08')).toBe(workingDaysInMonth(withoutDupe, '2026-08'))
})
