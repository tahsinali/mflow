import { test, expect, beforeEach, describe } from 'vitest'
import { connectDB } from './db'
import { as, expectDenied, makeOrg, makeUser } from './test/http'
import Organization from './models/Organization'
import WorkerWage from './models/WorkerWage'
import AttendanceDay from './models/AttendanceDay'
import AttendancePunch from './models/AttendancePunch'
import PayrollMonth from './models/PayrollMonth'
import { openItems, hasBlockers, computeMonth } from './services/payroll'
import { materializeRange, orgToday, shiftDate } from './services/attendanceCalendar'
import { recomputeDay } from './services/attendance'

// Work from home: a payable day on which no attendance was captured.
//
// The properties that matter: it cannot be claimed for a day that HAS attendance, a pending claim
// is worth nothing until somebody approves it, an approved one is payable, and an undecided one
// blocks month close so it can never be silently forfeited or silently paid.

let orgId: string
let ravi: any
let today: string
let yesterday: string

const worker = () => as({ uid: ravi.firebaseUid, roles: ['packer'], orgId, displayName: 'Ravi' })
const sup = () => as({ roles: ['supervisor'], orgId })

async function enrol(user: any) {
  await WorkerWage.create({
    orgId, userId: user.firebaseUid, userName: user.displayName,
    monthlyWage: 26000, effectiveMonth: '2026-01', weeklyOffDay: 0, createdBy: 'seed',
  })
}

beforeEach(async () => {
  await connectDB()
  orgId = await makeOrg(undefined, {
    settings: { weeklyOffDays: [0], attendance: { enabled: true }, leave: { wfhBackdateDays: 7 } },
  })
  ravi = await makeUser(orgId, {
    displayName: 'Ravi', joinedOn: new Date('2026-01-01'), wageType: 'monthly',
  })
  await enrol(ravi)
  today = await orgToday(orgId)
  yesterday = shiftDate(today, -1)
})

const request = (date: string, reason = 'wrote up the QC log') =>
  worker().post('/api/attendance/wfh').send({ date, reason })

describe('requesting', () => {
  test('creates a PENDING claim that decides nothing by itself', async () => {
    const res = await request(yesterday)
    expect(res.status).toBe(200)
    expect(res.body.day.wfhRequest.state).toBe('pending')
    // A request is not a decision: the day stays undecided, which is exactly what keeps it in the
    // supervisor's confirm queue.
    expect(res.body.day.disposition).toBeNull()
  })

  test('works for TODAY, which materialization has not reached yet', async () => {
    expect(await AttendanceDay.findOne({ orgId, userId: ravi.firebaseUid, date: today })).toBeNull()
    const res = await request(today)
    expect(res.status).toBe(200)
    expect(res.body.day.date).toBe(today)
  })

  test('is refused on a day with punches — that day is already attendance', async () => {
    await AttendancePunch.create({
      orgId, userId: ravi.firebaseUid, userName: 'Ravi', type: 'in',
      at: new Date(`${yesterday}T09:00:00+05:30`), verdict: 'inside', createdBy: ravi.firebaseUid,
    })
    await recomputeDay(orgId, ravi.firebaseUid, yesterday, 'actor')

    const res = await request(yesterday)
    expect(res.status).toBe(409)
    expect(res.body.error).toBe('day_has_punches')
  })

  test('is refused once a human has already decided the day', async () => {
    await materializeRange(orgId, yesterday, yesterday, 'actor')
    const day = await AttendanceDay.findOne({ orgId, userId: ravi.firebaseUid, date: yesterday }).lean() as any
    await sup().post(`/api/attendance/day/${day._id}/disposition`).send({ disposition: 'present' })

    const res = await request(yesterday)
    expect(res.status).toBe(409)
    expect(res.body.error).toBe('already_decided')
  })

  test('is refused twice over, and for a future day', async () => {
    await request(yesterday)
    const again = await request(yesterday)
    expect(again.status).toBe(409)
    expect(again.body.error).toBe('already_requested')

    const future = await request(shiftDate(today, 1))
    expect(future.status).toBe(400)
    expect(future.body.error).toBe('future_date')
  })

  test('is refused beyond the backdate window', async () => {
    const res = await request(shiftDate(today, -8))
    expect(res.status).toBe(400)
    expect(res.body.error).toBe('too_old')
    expect(res.body.backdateDays).toBe(7)
  })

  test('is refused for a daily wager — for them a missing punch is a correction, not a category', async () => {
    const daily = await makeUser(orgId, {
      displayName: 'Suresh', joinedOn: new Date('2026-01-01'), wageType: 'daily',
    })
    await enrol(daily)
    const res = await as({ uid: daily.firebaseUid, roles: ['packer'], orgId, displayName: 'Suresh' })
      .post('/api/attendance/wfh').send({ date: yesterday })
    expect(res.status).toBe(400)
    expect(res.body.error).toBe('monthly_only')
  })

  test('is refused for somebody not on the payroll register', async () => {
    const stranger = await makeUser(orgId, { displayName: 'Guest' })
    const res = await as({ uid: stranger.firebaseUid, roles: ['packer'], orgId }).post('/api/attendance/wfh')
      .send({ date: yesterday })
    expect(res.status).toBe(403)
    expect(res.body.error).toBe('not_enrolled')
  })

  test('is refused inside a closed month', async () => {
    await PayrollMonth.create({
      orgId, month: yesterday.slice(0, 7), lines: [], closedBy: 'x', createdBy: 'x',
      policySnapshot: { absenceDivisor: 26, otMultiplier: 1.5 },
    })
    const res = await request(yesterday)
    expect(res.status).toBe(409)
    expect(res.body.error).toBe('month_closed')
  })
})

describe('deciding', () => {
  test('only an attendance manager may decide', async () => {
    const { body } = await request(yesterday)
    expectDenied(await as({ uid: ravi.firebaseUid, roles: ['packer'], orgId })
      .post(`/api/attendance/wfh/${body.day._id}/decide`).send({ action: 'approved' }))
  })

  test('approval makes the day payable, as a HUMAN decision', async () => {
    const { body } = await request(yesterday)
    const res = await sup().post(`/api/attendance/wfh/${body.day._id}/decide`).send({ action: 'approved' })

    expect(res.status).toBe(200)
    expect(res.body.day.disposition).toBe('wfh')
    // Human, so no recompute or materialization can ever silently undo it.
    expect(res.body.day.dispositionSource).toBe('human')
    expect(res.body.day.wfhRequest.state).toBe('approved')
  })

  test('rejection leaves the day UNDECIDED, back in the ordinary queue', async () => {
    const { body } = await request(yesterday)
    const res = await sup().post(`/api/attendance/wfh/${body.day._id}/decide`).send({ action: 'rejected' })

    expect(res.status).toBe(200)
    expect(res.body.day.disposition).toBeNull()
    expect(res.body.day.wfhRequest.state).toBe('rejected')
  })

  test('a second decision is refused — two approvers cannot both apply', async () => {
    const { body } = await request(yesterday)
    await sup().post(`/api/attendance/wfh/${body.day._id}/decide`).send({ action: 'approved' })
    const again = await sup().post(`/api/attendance/wfh/${body.day._id}/decide`).send({ action: 'rejected' })
    expect(again.status).toBe(409)
    expect(again.body.error).toBe('not_pending')
  })

  // A day awaiting a WFH decision is also an undecided day, so it appears in the ordinary confirm
  // queue too. Settling it there must settle the claim, or a pending request blocks month close
  // with nothing left on screen to clear it.
  test('marking the day from the ordinary queue settles the pending claim', async () => {
    const { body } = await request(yesterday)
    const res = await sup().post(`/api/attendance/day/${body.day._id}/disposition`)
      .send({ disposition: 'unauthorised_leave', unauthorisedReason: 'no_intimation' })
    expect(res.status).toBe(200)
    expect(res.body.day.wfhRequest.state).toBe('rejected')
    expect((await sup().get('/api/attendance/wfh')).body.days).toHaveLength(0)
  })

  test('marking the day WFH grants the pending claim (plant manager / HR only)', async () => {
    const { body } = await request(yesterday)
    expect((await sup().post(`/api/attendance/day/${body.day._id}/disposition`).send({ disposition: 'wfh' })).status).toBe(403)
    const res = await as({ roles: ['plant_manager'], orgId }).post(`/api/attendance/day/${body.day._id}/disposition`)
      .send({ disposition: 'wfh' })
    expect(res.status).toBe(200)
    expect(res.body.day.wfhRequest.state).toBe('approved')
    expect(res.body.day.disposition).toBe('wfh')
  })

  test('the pending queue empties as claims are decided', async () => {
    const { body } = await request(yesterday)
    expect((await sup().get('/api/attendance/wfh')).body.days).toHaveLength(1)
    await sup().post(`/api/attendance/wfh/${body.day._id}/decide`).send({ action: 'approved' })
    expect((await sup().get('/api/attendance/wfh')).body.days).toHaveLength(0)
  })
})

describe('what it is worth', () => {
  const MONTH = '2026-08'

  async function claimAndApprove(date: string) {
    // Requesting stamps the day; the month under test is in the past, so the backdate guard is
    // bypassed by writing the request the way the route does rather than going through it.
    await materializeRange(orgId, date, date, 'actor')
    const day = await AttendanceDay.findOne({ orgId, userId: ravi.firebaseUid, date }).lean() as any
    await AttendanceDay.updateOne({ _id: day._id }, {
      $set: { wfhRequest: { state: 'pending', submittedBy: ravi.firebaseUid, submittedAt: new Date() } },
    })
    return day
  }

  test('a PENDING claim blocks month close', async () => {
    await claimAndApprove('2026-08-03')
    const items = await openItems(orgId, MONTH)
    expect(items.pendingWfh).toBe(1)
    expect(hasBlockers(items)).toBe(true)
  })

  test('an APPROVED day is payable and stops blocking', async () => {
    const day = await claimAndApprove('2026-08-03')
    await sup().post(`/api/attendance/wfh/${day._id}/decide`).send({ action: 'approved' })

    const items = await openItems(orgId, MONTH)
    expect(items.pendingWfh).toBe(0)

    // Payable exactly like present: it is neither a weekly off nor a holiday, so it counts toward
    // payable days. Asserted rather than assumed — this is the whole point of the feature.
    const { lines } = await computeMonth(orgId, MONTH)
    const line = lines.find(l => l.userId === ravi.firebaseUid)!
    const fresh = await AttendanceDay.findOne({ _id: day._id }).lean() as any
    expect(fresh.disposition).toBe('wfh')
    expect(line.payableDays).toBeGreaterThan(0)
    expect(line.unauthorisedDays).toBe(0)
    expect(line.deduction).toBe(0)
  })

  test('an approved WFH day draws on no leave balance', async () => {
    const day = await claimAndApprove('2026-08-03')
    await sup().post(`/api/attendance/wfh/${day._id}/decide`).send({ action: 'approved' })
    const fresh = await AttendanceDay.findOne({ _id: day._id }).lean() as any
    expect(fresh.leaveType).toBeNull()
  })
})

// Guards the settings default: an org that never configured a WFH window still gets the documented
// 7 days rather than zero, which would refuse every claim including today's.
test('the backdate window defaults to 7 days when unset', async () => {
  await Organization.updateOne({ slug: orgId }, { $unset: { 'settings.leave': 1 } })
  expect((await request(shiftDate(today, -6))).status).toBe(200)
  expect((await request(shiftDate(today, -8))).status).toBe(400)
})

// Marking WFH directly, without the employee's claim, is plant manager / HR only (2026-12-14), and only for a
// monthly employee. Approving a claim from the WFH list stays open to every attendance manager.
describe('marking WFH directly', () => {
  const pm = () => as({ roles: ['plant_manager'], orgId })
  const hr = () => as({ roles: ['hr'], orgId })
  const ops = () => as({ roles: ['ops_manager'], orgId })
  const dayOf = async (userId: string, date: string) => {
    await materializeRange(orgId, date, date, 'actor')
    return AttendanceDay.findOne({ orgId, userId, date }).lean() as any
  }

  test('plant manager and HR can; supervisor and ops manager cannot', async () => {
    const d = await dayOf(ravi.firebaseUid, yesterday)
    for (const who of [sup(), ops()]) {
      const r = await who.post(`/api/attendance/day/${d._id}/disposition`).send({ disposition: 'wfh' })
      expect(r.status).toBe(403)
      expect(r.body.error).toBe('wfh_mark_forbidden')
    }
    const r = await hr().post(`/api/attendance/day/${d._id}/disposition`).send({ disposition: 'wfh' })
    expect(r.status).toBe(200)
    expect(r.body.day.disposition).toBe('wfh')
    expect(r.body.day.wfhRequest).toBeNull()
    // the rest of the picker is unchanged for the others
    expect((await sup().post(`/api/attendance/day/${d._id}/disposition`).send({ disposition: 'present' })).status).toBe(200)
  })

  test('refused for a daily wager', async () => {
    const dave = await makeUser(orgId, { displayName: 'Dave', joinedOn: new Date('2026-01-01'), wageType: 'daily' })
    await WorkerWage.create({
      orgId, userId: dave.firebaseUid, userName: 'Dave', dailyRate: 800,
      effectiveMonth: '2026-01', weeklyOffDay: 0, createdBy: 'seed',
    })
    const d = await dayOf(dave.firebaseUid, yesterday)
    const r = await pm().post(`/api/attendance/day/${d._id}/disposition`).send({ disposition: 'wfh' })
    expect(r.status).toBe(400)
    expect(r.body.error).toBe('wfh_monthly_only')
  })

  test('bulk: ops manager refused; plant manager marks and grants a pending claim', async () => {
    const { body } = await request(yesterday)
    const month = yesterday.slice(0, 7)
    const send = (who: ReturnType<typeof pm>) => who.post(`/api/payroll/${month}/bulk-disposition`)
      .send({ dates: [yesterday], userIds: [ravi.firebaseUid], disposition: 'wfh' })
    const denied = await send(ops())
    expect(denied.status).toBe(403)
    expect(denied.body.error).toBe('wfh_mark_forbidden')
    const ok = await send(pm())
    expect(ok.status).toBe(200)
    expect(ok.body.updated).toBe(1)
    const fresh = await AttendanceDay.findById(body.day._id).lean() as any
    expect(fresh.disposition).toBe('wfh')
    expect(fresh.wfhRequest.state).toBe('approved')
  })
})
