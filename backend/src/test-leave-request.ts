import { test, expect, beforeEach, describe } from 'vitest'
import { connectDB } from './db'
import { as, expectDenied, makeOrg, makeUser } from './test/http'
import Organization from './models/Organization'
import WorkerWage from './models/WorkerWage'
import AttendanceDay from './models/AttendanceDay'
import LeaveLedger from './models/LeaveLedger'
import PayrollMonth from './models/PayrollMonth'
import { balanceFor } from './services/leave'
import { orgToday, shiftDate, weekdayOf } from './services/attendanceCalendar'

// Employee-initiated leave applications (2026-09-21).
//
// The worker asks and picks the balance; the plant manager decides. The properties that matter:
// an approval is the ONLY thing that spends a balance, an application is decided whole, and a day
// somebody already has off is never charged for.

let orgId: string
let ravi: any
let today: string

const worker = () => as({ uid: ravi.firebaseUid, roles: ['packer'], orgId, displayName: 'Ravi' })
const pm = () => as({ roles: ['plant_manager'], orgId })
const sup = () => as({ roles: ['supervisor'], orgId })

async function enrol(user: any, extra: Record<string, unknown> = {}) {
  await WorkerWage.create({
    orgId, userId: user.firebaseUid, userName: user.displayName,
    monthlyWage: 26000, effectiveMonth: '2026-01', weeklyOffDay: 0, createdBy: 'seed', ...extra,
  })
}

const setPolicy = (leave: Record<string, unknown>) =>
  Organization.updateOne({ slug: orgId }, { $set: { 'settings.leave': leave } })

/** The next N working days from tomorrow, skipping Sunday — the worker's weekly off, which the
 *  route deliberately leaves out of an application. Tests that want to count days need dates that
 *  will actually be counted. */
function nextWorkingDays(n: number): string[] {
  const out: string[] = []
  for (let i = 1; out.length < n && i < 30; i++) {
    const d = shiftDate(today, i)
    // Stay inside this month: the route refuses nothing forward-looking, but keeping the span in
    // one month keeps the month-closed case below unambiguous.
    if (weekdayOf(d) !== 0) out.push(d)
  }
  return out
}

beforeEach(async () => {
  await connectDB()
  await LeaveLedger.init()
  orgId = await makeOrg(undefined, { settings: { weeklyOffDays: [0] } })
  ravi = await makeUser(orgId, {
    displayName: 'Ravi', joinedOn: new Date('2026-01-01'), wageType: 'monthly',
  })
  await enrol(ravi)
  await setPolicy({ casualPerMonth: 2, annualPerMonth: 1, sickPerMonth: 1, accrualFrom: '2026-06' })
  today = await orgToday(orgId)
})

const apply = (body: Record<string, unknown>) =>
  worker().post('/api/attendance/leave-request').send(body)

describe('applying', () => {
  // Sick leave is the third type and deliberately not a special case — a worker applies for it,
  // and it is granted, exactly like the other two.
  test('a worker can apply for sick leave and it debits the sick balance', async () => {
    const [d1] = nextWorkingDays(1)
    const before = await balanceFor(orgId, ravi.firebaseUid)
    const { body } = await apply({ from: d1, leaveType: 'sick', reason: 'fever' })
    expect(body.days[0].leaveRequest.type).toBe('sick')

    await pm().post(`/api/attendance/leave-request/${body.groupId}/decide`).send({ action: 'approved' })

    const after = await balanceFor(orgId, ravi.firebaseUid)
    expect(after.sick).toBe(before.sick - 1)
    expect(after.casual).toBe(before.casual)
    expect(after.annual).toBe(before.annual)
    const day = await AttendanceDay.findOne({ orgId, date: d1 }).lean() as any
    expect(day.leaveType).toBe('sick')
  })

  test('a leave type that does not exist is refused', async () => {
    const [d1] = nextWorkingDays(1)
    const res = await apply({ from: d1, leaveType: 'sabbatical' })
    expect(res.status).toBe(400)
    expect(res.body.error).toBe('invalid_leave_type')
  })

  test('a worker applies for their own days and gets a pending application back', async () => {
    const [d1, d2] = nextWorkingDays(2)
    const res = await apply({ from: d1, to: d2, leaveType: 'casual', reason: 'wedding' })

    expect(res.status).toBe(200)
    expect(res.body.days).toHaveLength(2)
    expect(res.body.days.every((d: any) => d.leaveRequest.state === 'pending')).toBe(true)
    expect(res.body.days.every((d: any) => d.leaveRequest.type === 'casual')).toBe(true)
    // A request is NOT a decision: the day stays undecided and stays in the confirm queue.
    expect(res.body.days.every((d: any) => d.disposition === null)).toBe(true)
  })

  // The whole point of the feature: the worker says which balance, not the approver.
  test('the worker chooses the leave type, and approval debits exactly that balance', async () => {
    const [d1] = nextWorkingDays(1)
    const before = await balanceFor(orgId, ravi.firebaseUid)
    const { body } = await apply({ from: d1, leaveType: 'annual' })

    await pm().post(`/api/attendance/leave-request/${body.groupId}/decide`).send({ action: 'approved' })

    const after = await balanceFor(orgId, ravi.firebaseUid)
    expect(after.annual).toBe(before.annual - 1)
    expect(after.casual).toBe(before.casual)
  })

  test('nothing is spent until somebody approves it', async () => {
    const [d1, d2] = nextWorkingDays(2)
    const before = await balanceFor(orgId, ravi.firebaseUid)
    await apply({ from: d1, to: d2, leaveType: 'casual' })

    expect(await balanceFor(orgId, ravi.firebaseUid)).toEqual(before)
    expect(await LeaveLedger.countDocuments({ orgId, kind: 'debit' })).toBe(0)
  })

  // A day they already have off costs them nothing — charging balance for a Sunday would be
  // taking money for nothing.
  test('a weekly off inside the range is left out, not charged', async () => {
    // Walk to the next Sunday and ask for the Saturday–Monday around it.
    let sunday = shiftDate(today, 1)
    for (let i = 1; weekdayOf(sunday) !== 0 && i < 9; i++) sunday = shiftDate(today, i + 1)
    const res = await apply({
      from: shiftDate(sunday, -1), to: shiftDate(sunday, 1), leaveType: 'casual',
    })

    expect(res.status).toBe(200)
    expect(res.body.skipped).toEqual([sunday])
    expect(res.body.days.map((d: any) => d.date)).not.toContain(sunday)
    expect(res.body.days).toHaveLength(2)
  })

  test('a daily wager has no balance to draw on and is refused', async () => {
    const suresh = await makeUser(orgId, {
      displayName: 'Suresh', joinedOn: new Date('2026-01-01'), wageType: 'daily',
    })
    await enrol(suresh)
    const [d1] = nextWorkingDays(1)
    const res = await as({ uid: suresh.firebaseUid, roles: ['packer'], orgId })
      .post('/api/attendance/leave-request').send({ from: d1, leaveType: 'casual' })

    expect(res.status).toBe(400)
    expect(res.body.error).toBe('monthly_only')
  })

  test('an org that does not run leave balances cannot take applications at all', async () => {
    await setPolicy({ casualPerMonth: 0, annualPerMonth: 0 })   // no accrualFrom ⇒ tracking off
    const [d1] = nextWorkingDays(1)
    const res = await apply({ from: d1, leaveType: 'casual' })
    expect(res.status).toBe(400)
    expect(res.body.error).toBe('leave_tracking_off')
  })

  test('a day already applied for is refused rather than double-booked', async () => {
    const [d1] = nextWorkingDays(1)
    await apply({ from: d1, leaveType: 'casual' })
    const again = await apply({ from: d1, leaveType: 'annual' })
    expect(again.status).toBe(409)
    expect(again.body.error).toBe('already_requested')
  })

  // Partly granting a stretch gives somebody a plan they cannot use, so nothing is written unless
  // every day of it is available.
  test('one unavailable day refuses the whole application, writing nothing', async () => {
    const [d1, d2] = nextWorkingDays(2)
    await AttendanceDay.create({
      orgId, userId: ravi.firebaseUid, userName: 'Ravi', date: d2,
      disposition: 'present', dispositionSource: 'human', createdBy: 'seed',
    })
    const res = await apply({ from: d1, to: d2, leaveType: 'casual' })

    expect(res.status).toBe(409)
    expect(res.body.error).toBe('already_decided')
    expect(await AttendanceDay.countDocuments({ orgId, 'leaveRequest.state': 'pending' })).toBe(0)
  })

  test('a closed month is refused — its payout is frozen', async () => {
    const [d1] = nextWorkingDays(1)
    await PayrollMonth.create({
      orgId, month: d1.slice(0, 7), status: 'closed', lines: [], createdBy: 'seed',
    })
    const res = await apply({ from: d1, leaveType: 'casual' })
    expect(res.status).toBe(409)
    expect(res.body.error).toBe('month_closed')
  })

  test('a day before this month belongs to whoever confirms attendance, not to an application', async () => {
    const res = await apply({ from: shiftDate(`${today.slice(0, 7)}-01`, -1), leaveType: 'casual' })
    expect(res.status).toBe(400)
    expect(res.body.error).toBe('too_old')
  })
})

describe('deciding', () => {
  async function pending(days = 2) {
    const dates = nextWorkingDays(days)
    const { body } = await apply({
      from: dates[0], to: dates[dates.length - 1], leaveType: 'casual', reason: 'trip',
    })
    return { groupId: body.groupId as string, dates: body.days.map((d: any) => d.date) as string[] }
  }

  test('approval makes every day of the application paid leave, as a HUMAN decision', async () => {
    const { groupId, dates } = await pending()
    const res = await pm().post(`/api/attendance/leave-request/${groupId}/decide`).send({ action: 'approved' })

    expect(res.status).toBe(200)
    const rows = await AttendanceDay.find({ orgId, date: { $in: dates } }).lean() as any[]
    expect(rows).toHaveLength(dates.length)
    for (const r of rows) {
      expect(r.disposition).toBe('approved_leave')
      expect(r.leaveType).toBe('casual')
      // Human, so neither a recompute nor materialization can quietly undo a granted day.
      expect(r.dispositionSource).toBe('human')
    }
  })

  test('one debit per day, and approving twice does not spend it twice', async () => {
    const { groupId, dates } = await pending()
    const before = await balanceFor(orgId, ravi.firebaseUid)

    await pm().post(`/api/attendance/leave-request/${groupId}/decide`).send({ action: 'approved' })
    const again = await pm().post(`/api/attendance/leave-request/${groupId}/decide`).send({ action: 'approved' })
    expect(again.status).toBe(409)

    expect(await LeaveLedger.countDocuments({ orgId, kind: 'debit' })).toBe(dates.length)
    expect((await balanceFor(orgId, ravi.firebaseUid)).casual).toBe(before.casual - dates.length)
  })

  test('rejection leaves the days undecided and spends nothing', async () => {
    const { groupId, dates } = await pending()
    const before = await balanceFor(orgId, ravi.firebaseUid)

    await pm().post(`/api/attendance/leave-request/${groupId}/decide`)
      .send({ action: 'rejected', note: 'too many out that week' })

    const rows = await AttendanceDay.find({ orgId, date: { $in: dates } }).lean() as any[]
    expect(rows.every(r => r.disposition === null)).toBe(true)
    expect(rows.every(r => r.leaveRequest.state === 'rejected')).toBe(true)
    expect(await balanceFor(orgId, ravi.firebaseUid)).toEqual(before)
  })

  // A balance is allowed to go negative: leave is granted on the approver's judgement, not on what
  // the ledger says (services/leave.ts). An approval must never be refused for it.
  test('an approval that overdraws the balance still goes through', async () => {
    await LeaveLedger.deleteMany({ orgId })
    const { groupId } = await pending()
    const res = await pm().post(`/api/attendance/leave-request/${groupId}/decide`).send({ action: 'approved' })

    expect(res.status).toBe(200)
    expect((await balanceFor(orgId, ravi.firebaseUid)).casual).toBeLessThan(0)
  })

  test('a supervisor may SEE the queue but not decide it', async () => {
    const { groupId } = await pending()
    const seen = await sup().get('/api/attendance/leave-request')
    expect(seen.status).toBe(200)
    expect(seen.body.canApprove).toBe(false)
    expect(seen.body.days.length).toBeGreaterThan(0)

    expectDenied(await sup().post(`/api/attendance/leave-request/${groupId}/decide`).send({ action: 'approved' }), [403])
  })

  test('the worker cannot approve their own leave', async () => {
    const { groupId } = await pending()
    expectDenied(
      await worker().post(`/api/attendance/leave-request/${groupId}/decide`).send({ action: 'approved' }),
      [403],
    )
  })
})

describe('withdrawing', () => {
  test('the worker takes back a pending application, freeing the days', async () => {
    const [d1] = nextWorkingDays(1)
    const { body } = await apply({ from: d1, leaveType: 'casual' })

    const res = await worker().post(`/api/attendance/leave-request/${body.groupId}/withdraw`).send({})
    expect(res.status).toBe(200)
    expect(res.body.days.every((d: any) => d.leaveRequest.state === 'withdrawn')).toBe(true)

    // Withdrawn frees the day: applying again is allowed rather than hitting already_requested.
    expect((await apply({ from: d1, leaveType: 'annual' })).status).toBe(200)
  })

  test('a granted application cannot be withdrawn — the balance has already moved', async () => {
    const [d1] = nextWorkingDays(1)
    const { body } = await apply({ from: d1, leaveType: 'casual' })
    await pm().post(`/api/attendance/leave-request/${body.groupId}/decide`).send({ action: 'approved' })

    const res = await worker().post(`/api/attendance/leave-request/${body.groupId}/withdraw`).send({})
    expect(res.status).toBe(409)
    expect(res.body.error).toBe('not_pending')
  })

  test('one worker cannot withdraw another worker’s application', async () => {
    const [d1] = nextWorkingDays(1)
    const { body } = await apply({ from: d1, leaveType: 'casual' })
    const other = await makeUser(orgId, { displayName: 'Meena', joinedOn: new Date('2026-01-01') })

    expectDenied(
      await as({ uid: other.firebaseUid, roles: ['packer'], orgId })
        .post(`/api/attendance/leave-request/${body.groupId}/withdraw`).send({}),
      [403],
    )
  })
})

describe('multi-tenant isolation', () => {
  test('another org cannot see or decide this org’s applications', async () => {
    const [d1] = nextWorkingDays(1)
    const { body } = await apply({ from: d1, leaveType: 'casual' })
    const otherOrg = await makeOrg()

    const queue = await as({ roles: ['plant_manager'], orgId: otherOrg }).get('/api/attendance/leave-request')
    expect(queue.body.days).toEqual([])

    expectDenied(
      await as({ roles: ['plant_manager'], orgId: otherOrg })
        .post(`/api/attendance/leave-request/${body.groupId}/decide`).send({ action: 'approved' }),
      [404],
    )
  })
})
