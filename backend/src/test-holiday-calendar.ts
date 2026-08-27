import { test, expect, beforeEach, describe } from 'vitest'
import { connectDB } from './db'
import { as, expectDenied, makeOrg, makeUser } from './test/http'
import Organization from './models/Organization'
import PayrollMonth from './models/PayrollMonth'
import { calendarSettings, holidayDates, workingDaysInMonth } from './services/attendanceCalendar'

// The holiday calendar: named days, HR-owned, and a PAY INPUT.
//
// Every date here is subtracted from every worker's working days for the month, and that count is
// the denominator of their day rate. So the two things worth testing are that the dates still reach
// the pay math after the shape change, and that a change can never move a month whose payout is
// already frozen.

let orgId: string
const hr = () => as({ roles: ['hr'], orgId })
const pm = () => as({ roles: ['plant_manager'], orgId })

beforeEach(async () => {
  await connectDB()
  orgId = await makeOrg(undefined, { settings: { weeklyOffDays: [0] } })
  await makeUser(orgId, { displayName: 'Asha', roles: ['hr'] })
})

const setCalendar = (rows: { date: string; label: string }[]) =>
  Organization.updateOne({ slug: orgId }, { $set: { 'settings.holidayCalendar': rows } })

describe('access', () => {
  test('HR and the plant manager can read and write; a supervisor cannot', async () => {
    expect((await hr().get('/api/hr/holidays')).status).toBe(200)
    expect((await pm().get('/api/hr/holidays')).status).toBe(200)
    expectDenied(await as({ roles: ['supervisor'], orgId }).get('/api/hr/holidays'))
    expectDenied(await as({ roles: ['supervisor'], orgId })
      .put('/api/hr/holidays').send({ holidays: [{ date: '2026-08-15', label: 'x' }] }))
  })
})

describe('reading', () => {
  test('a migrated org reads its named calendar', async () => {
    await setCalendar([{ date: '2026-08-15', label: 'Independence Day' }])
    const res = await hr().get('/api/hr/holidays')
    expect(res.body.holidays).toEqual([{ date: '2026-08-15', label: 'Independence Day' }])
  })

  // The fallback is load-bearing until every org is migrated. Without it a pre-migration org reads
  // an EMPTY holiday set, every holiday silently becomes a working day, and every worker's day rate
  // drops with nothing on screen to show for it.
  test('a pre-migration org still reads its legacy bare dates, as unnamed rows', async () => {
    await Organization.updateOne({ slug: orgId }, { $set: { 'settings.holidays': ['2026-08-15'] } })
    const res = await hr().get('/api/hr/holidays')
    expect(res.body.holidays).toEqual([{ date: '2026-08-15', label: '' }])

    // …and the same dates still reach the pay math.
    const cal = await calendarSettings(orgId)
    expect([...cal.holidays]).toEqual(['2026-08-15'])
  })

  test('the named calendar wins over any legacy leftovers', async () => {
    await Organization.updateOne({ slug: orgId }, { $set: { 'settings.holidays': ['2026-01-01'] } })
    await setCalendar([{ date: '2026-08-15', label: 'Independence Day' }])
    expect([...holidayDates((await Organization.findOne({ slug: orgId }).lean() as any).settings)])
      .toEqual(['2026-08-15'])
  })
})

describe('writing', () => {
  test('saves sorted, dedupes a repeated date keeping the last label, and trims', async () => {
    const res = await hr().put('/api/hr/holidays').send({
      holidays: [
        { date: '2026-12-25', label: '  Christmas  ' },
        { date: '2026-08-15', label: 'first' },
        { date: '2026-08-15', label: 'second' },
      ],
    })
    expect(res.status).toBe(200)
    expect(res.body.holidays).toEqual([
      { date: '2026-08-15', label: 'second' },
      { date: '2026-12-25', label: 'Christmas' },
    ])
  })

  test('rejects a malformed date rather than storing something the pay math cannot read', async () => {
    const res = await hr().put('/api/hr/holidays').send({ holidays: [{ date: '15-08-2026', label: 'x' }] })
    expect(res.status).toBe(400)
    expect(res.body.error).toBe('invalid_holiday_date')
  })

  test('a saved holiday reduces the month working-day count', async () => {
    // August 2026: 31 days, 5 Sundays → 26 working days before any holiday.
    await hr().put('/api/hr/holidays').send({ holidays: [{ date: '2026-08-15', label: 'Independence Day' }] })
    const cal = await calendarSettings(orgId)
    expect(workingDaysInMonth(cal, '2026-08')).toBe(25)
  })
})

describe('the close guard', () => {
  const closeAugust = () => PayrollMonth.create({
    orgId, month: '2026-08', lines: [], closedBy: 'someone', createdBy: 'someone',
    policySnapshot: { absenceDivisor: 26, otMultiplier: 1.5 },
  })

  test('refuses to ADD a holiday inside a closed month', async () => {
    await closeAugust()
    const res = await hr().put('/api/hr/holidays').send({ holidays: [{ date: '2026-08-15', label: 'Independence Day' }] })
    expect(res.status).toBe(409)
    expect(res.body.error).toBe('month_closed')
    expect(res.body.months).toEqual(['2026-08'])
  })

  test('refuses to REMOVE a holiday from a closed month', async () => {
    await setCalendar([{ date: '2026-08-15', label: 'Independence Day' }])
    await closeAugust()
    const res = await hr().put('/api/hr/holidays').send({ holidays: [] })
    expect(res.status).toBe(409)
    expect(res.body.error).toBe('month_closed')
  })

  // A rename prices nothing — it must stay possible to fix a typo on a month that has been paid.
  test('allows a LABEL-only edit inside a closed month', async () => {
    await setCalendar([{ date: '2026-08-15', label: 'Independance Day' }])
    await closeAugust()
    const res = await hr().put('/api/hr/holidays').send({
      holidays: [{ date: '2026-08-15', label: 'Independence Day' }],
    })
    expect(res.status).toBe(200)
    expect(res.body.holidays).toEqual([{ date: '2026-08-15', label: 'Independence Day' }])
  })

  test('allows a change in an OPEN month even when another month is closed', async () => {
    await closeAugust()
    const res = await hr().put('/api/hr/holidays').send({ holidays: [{ date: '2026-09-02', label: 'Ganesh Chaturthi' }] })
    expect(res.status).toBe(200)
  })
})
