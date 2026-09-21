import { test, expect, beforeEach, describe } from 'vitest'
import { connectDB } from './db'
import { as, expectDenied, makeOrg, makeUser } from './test/http'
import Organization from './models/Organization'
import WorkerWage from './models/WorkerWage'
import AttendanceDay from './models/AttendanceDay'
import LeaveLedger from './models/LeaveLedger'
import User from './models/User'
import {
  accrualForMonth, accrueThrough, balanceFor, eachMonth, leavePolicy, negativeBalances, zeroRates,
  type LeaveType,
} from './services/leave'
import { materializeRange } from './services/attendanceCalendar'

// Casual and annual leave balances.
//
// The two properties that matter most are that accrual can be driven from a page load without ever
// double-crediting, and that a day given back gives the balance back. Everything else follows.

let orgId: string
let ravi: any
const hr = () => as({ roles: ['hr'], orgId })
const sup = () => as({ roles: ['supervisor'], orgId })

async function enrol(user: any, extra: Record<string, unknown> = {}) {
  await WorkerWage.create({
    orgId, userId: user.firebaseUid, userName: user.displayName,
    monthlyWage: 26000, effectiveMonth: '2026-01', weeklyOffDay: 0, createdBy: 'seed', ...extra,
  })
}

const setPolicy = (leave: Record<string, unknown>) =>
  Organization.updateOne({ slug: orgId }, { $set: { 'settings.leave': leave } })

/** An expected balance, zero-filled across every leave type — so adding a type does not mean
 *  re-writing every assertion in this file. */
const bal = (o: Partial<Record<LeaveType, number>> = {}) =>
  ({ ...zeroRates(), ...o })

beforeEach(async () => {
  await connectDB()
  // Wait for the partial unique indexes to exist before asserting anything about them. Mongoose
  // builds indexes in the background at model registration, so a test that races the build measures
  // the build, not the invariant. (Same caveat applies in production for the first moments after a
  // brand-new collection appears — every unique index in this codebase shares it.)
  await LeaveLedger.init()
  orgId = await makeOrg(undefined, { settings: { weeklyOffDays: [0] } })
  ravi = await makeUser(orgId, {
    displayName: 'Ravi', joinedOn: new Date('2026-01-01'), wageType: 'monthly',
  })
})

describe('accrualForMonth', () => {
  test('a full month accrues the full rate', () => {
    expect(accrualForMonth(1.5, 31, 31)).toBe(1.5)
  })

  test('a partial month is pro-rata, rounded DOWN to the nearest half day', () => {
    // 15 of 31 days at 1 day/month = 0.483… → 0. Rounding down rather than to-nearest so the mill
    // never credits leave that was not earned.
    expect(accrualForMonth(1, 15, 31)).toBe(0)
    // 20 of 31 at 1.5 = 0.967… → 0.5
    expect(accrualForMonth(1.5, 20, 31)).toBe(0.5)
    // 30 of 31 at 2 = 1.935… → 1.5
    expect(accrualForMonth(2, 30, 31)).toBe(1.5)
  })

  test('a zero rate accrues nothing however long the month', () => {
    expect(accrualForMonth(0, 31, 31)).toBe(0)
  })
})

describe('eachMonth', () => {
  test('walks inclusive and crosses a year boundary', () => {
    expect(eachMonth('2025-11', '2026-02')).toEqual(['2025-11', '2025-12', '2026-01', '2026-02'])
  })
  test('an inverted range is empty rather than infinite', () => {
    expect(eachMonth('2026-05', '2026-01')).toEqual([])
  })
})

describe('accrual', () => {
  test('accrues nothing at all until accrualFrom is set, and says why', async () => {
    await enrol(ravi)
    await setPolicy({ casualPerMonth: 1, annualPerMonth: 1.5 })

    const r = await accrueThrough(orgId, 'actor')
    expect(r.blocked).toBe('no_accrual_from')
    expect(await balanceFor(orgId, ravi.firebaseUid)).toEqual(bal())
  })

  test('credits every completed month from the floor, and never the current one', async () => {
    await enrol(ravi)
    await setPolicy({ casualPerMonth: 1, annualPerMonth: 1.5, accrualFrom: '2026-06' })
    await accrueThrough(orgId, 'actor')

    // Leave is earned in arrears, so the month in progress is not credited. Whatever "now" is when
    // this runs, the credited months are exactly [accrualFrom .. lastCompletedMonth].
    const months = await LeaveLedger.distinct('month', { orgId, kind: 'accrual', type: 'casual' })
    const thisMonth = new Date().toISOString().slice(0, 7)
    expect(months.length).toBeGreaterThan(0)
    expect(months).not.toContain(thisMonth)
    expect(months.every((m: string) => m >= '2026-06')).toBe(true)

    const balance = await balanceFor(orgId, ravi.firebaseUid)
    expect(balance.casual).toBe(months.length)
    expect(balance.annual).toBe(months.length * 1.5)
  })

  // Accrual is driven from page loads, so this is the property the whole design rests on.
  test('is idempotent — running it repeatedly credits the same month once', async () => {
    await enrol(ravi)
    await setPolicy({ casualPerMonth: 1, annualPerMonth: 1, accrualFrom: '2026-06' })

    await accrueThrough(orgId, 'actor')
    const after1 = await balanceFor(orgId, ravi.firebaseUid)
    await accrueThrough(orgId, 'actor')
    await accrueThrough(orgId, 'actor')
    expect(await balanceFor(orgId, ravi.firebaseUid)).toEqual(after1)
  })

  test('two concurrent readers still credit the month once', async () => {
    await enrol(ravi)
    await setPolicy({ casualPerMonth: 1, annualPerMonth: 1, accrualFrom: '2026-06' })

    await Promise.all([
      accrueThrough(orgId, 'a'), accrueThrough(orgId, 'b'), accrueThrough(orgId, 'c'),
    ])
    const rows = await LeaveLedger.countDocuments({ orgId, kind: 'accrual', type: 'casual', month: '2026-06' })
    expect(rows).toBe(1)
  })

  test('a daily wager accrues nothing — their leave already pays nothing', async () => {
    const daily = await makeUser(orgId, {
      displayName: 'Suresh', joinedOn: new Date('2026-01-01'), wageType: 'daily',
    })
    await enrol(daily)
    await setPolicy({ casualPerMonth: 1, annualPerMonth: 1, accrualFrom: '2026-06' })
    await accrueThrough(orgId, 'actor')
    expect(await balanceFor(orgId, daily.firebaseUid)).toEqual(bal())
  })

  test('a per-worker rate overrides the org default, and an explicit 0 is not "unset"', async () => {
    await enrol(ravi, { casualPerMonth: 0, annualPerMonth: 3 })
    await setPolicy({ casualPerMonth: 1, annualPerMonth: 1, accrualFrom: '2026-06' })
    await accrueThrough(orgId, 'actor')

    const months = (await LeaveLedger.distinct('month', { orgId, kind: 'accrual', type: 'annual' })).length
    const balance = await balanceFor(orgId, ravi.firebaseUid)
    expect(balance.casual).toBe(0)            // explicit 0 wins over the org's 1
    expect(balance.annual).toBe(months * 3)   // explicit 3 wins over the org's 1
  })

  test('a worker who joined mid-month accrues that month pro-rata', async () => {
    const late = await makeUser(orgId, {
      displayName: 'Meena', joinedOn: new Date('2026-06-20'), wageType: 'monthly',
    })
    await enrol(late)
    await setPolicy({ casualPerMonth: 3, annualPerMonth: 0, accrualFrom: '2026-06' })
    await accrueThrough(orgId, 'actor')

    // June: employed 20th–30th = 11 of 30 days. 3 × 11/30 = 1.1 → rounded down to 1.0.
    const june = await LeaveLedger.findOne({ orgId, userId: late.firebaseUid, type: 'casual', month: '2026-06' }).lean() as any
    expect(june.days).toBe(1)
    expect(june.note).toContain('11/30')
  })
})

describe('taking leave', () => {
  const AUG = { from: '2026-08-03', to: '2026-08-05' }

  async function readyAugust() {
    await enrol(ravi)
    await setPolicy({ casualPerMonth: 2, annualPerMonth: 2, accrualFrom: '2026-06' })
    await materializeRange(orgId, AUG.from, AUG.to, 'actor')
    await accrueThrough(orgId, 'actor')
    return AttendanceDay.findOne({ orgId, userId: ravi.firebaseUid, date: AUG.from }).lean() as any
  }

  test('paid leave requires a type once the org runs balances, and debits it', async () => {
    const day = await readyAugust()
    const before = await balanceFor(orgId, ravi.firebaseUid)

    const missing = await sup().post(`/api/attendance/day/${day._id}/disposition`)
      .send({ disposition: 'approved_leave' })
    expect(missing.status).toBe(400)
    expect(missing.body.error).toBe('leave_type_required')

    const ok = await sup().post(`/api/attendance/day/${day._id}/disposition`)
      .send({ disposition: 'approved_leave', leaveType: 'casual' })
    expect(ok.status).toBe(200)
    expect(ok.body.day.leaveType).toBe('casual')

    const after = await balanceFor(orgId, ravi.firebaseUid)
    expect(after.casual).toBe(before.casual - 1)
    expect(after.annual).toBe(before.annual)
  })

  test('re-dispositioning the day away gives the balance back', async () => {
    const day = await readyAugust()
    const before = await balanceFor(orgId, ravi.firebaseUid)

    await sup().post(`/api/attendance/day/${day._id}/disposition`)
      .send({ disposition: 'approved_leave', leaveType: 'annual' })
    await sup().post(`/api/attendance/day/${day._id}/disposition`).send({ disposition: 'present' })

    expect(await balanceFor(orgId, ravi.firebaseUid)).toEqual(before)
    expect(await LeaveLedger.countDocuments({ orgId, kind: 'debit', dayId: day._id })).toBe(0)
  })

  test('switching the leave type moves the day between balances, never double-debits', async () => {
    const day = await readyAugust()
    const before = await balanceFor(orgId, ravi.firebaseUid)

    await sup().post(`/api/attendance/day/${day._id}/disposition`)
      .send({ disposition: 'approved_leave', leaveType: 'casual' })
    await sup().post(`/api/attendance/day/${day._id}/disposition`)
      .send({ disposition: 'approved_leave', leaveType: 'annual' })

    const after = await balanceFor(orgId, ravi.firebaseUid)
    expect(after.casual).toBe(before.casual)
    expect(after.annual).toBe(before.annual - 1)
    expect(await LeaveLedger.countDocuments({ orgId, kind: 'debit', dayId: day._id })).toBe(1)
  })

  // Shobhit's call, 2026-08-27: leave is granted on the approver's judgement, not on the ledger.
  test('the balance is allowed to go negative — leave is never refused for lack of it', async () => {
    await enrol(ravi)
    await setPolicy({ casualPerMonth: 0, annualPerMonth: 0, accrualFrom: '2026-06' })
    await materializeRange(orgId, AUG.from, AUG.to, 'actor')

    const days = await AttendanceDay.find({ orgId, userId: ravi.firebaseUid }).sort({ date: 1 }).lean() as any[]
    for (const d of days.slice(0, 2)) {
      const res = await sup().post(`/api/attendance/day/${d._id}/disposition`)
        .send({ disposition: 'approved_leave', leaveType: 'casual' })
      expect(res.status).toBe(200)
    }
    expect((await balanceFor(orgId, ravi.firebaseUid)).casual).toBe(-2)
  })

  // The org that hasn't adopted leave must behave exactly as it did before this shipped.
  test('with no policy configured, paid leave needs no type and debits nothing', async () => {
    await enrol(ravi)
    await materializeRange(orgId, AUG.from, AUG.to, 'actor')
    const day = await AttendanceDay.findOne({ orgId, userId: ravi.firebaseUid, date: AUG.from }).lean() as any

    const res = await sup().post(`/api/attendance/day/${day._id}/disposition`)
      .send({ disposition: 'approved_leave' })
    expect(res.status).toBe(200)
    expect(res.body.day.leaveType).toBeNull()
    expect(await LeaveLedger.countDocuments({ orgId })).toBe(0)
  })
})

describe('the HR tab', () => {
  test('is gated to HR and the plant manager', async () => {
    expectDenied(await sup().get('/api/hr/leave'))
    expect((await hr().get('/api/hr/leave')).status).toBe(200)
  })

  test('lists monthly employees only', async () => {
    await enrol(ravi)
    const daily = await makeUser(orgId, {
      displayName: 'Suresh', joinedOn: new Date('2026-01-01'), wageType: 'daily',
    })
    await enrol(daily)

    const res = await hr().get('/api/hr/leave')
    expect(res.body.workers.map((w: any) => w.userName)).toEqual(['Ravi'])
  })

  test('an opening balance can be set once; a second is refused', async () => {
    await enrol(ravi)
    const first = await hr().post(`/api/hr/leave/${ravi.firebaseUid}/entry`)
      .send({ type: 'casual', kind: 'opening', days: 4 })
    expect(first.status).toBe(200)
    expect(first.body.balance.casual).toBe(4)

    const second = await hr().post(`/api/hr/leave/${ravi.firebaseUid}/entry`)
      .send({ type: 'casual', kind: 'opening', days: 2 })
    expect(second.status).toBe(409)
    expect(second.body.error).toBe('opening_already_set')
  })

  test('an adjustment needs a reason and may be negative', async () => {
    await enrol(ravi)
    const noNote = await hr().post(`/api/hr/leave/${ravi.firebaseUid}/entry`)
      .send({ type: 'annual', kind: 'adjustment', days: -1 })
    expect(noNote.status).toBe(400)
    expect(noNote.body.error).toBe('note_required')

    const ok = await hr().post(`/api/hr/leave/${ravi.firebaseUid}/entry`)
      .send({ type: 'annual', kind: 'adjustment', days: -1, note: 'clerical correction' })
    expect(ok.status).toBe(200)
    expect(ok.body.balance.annual).toBe(-1)
  })

  test('a third of a day is refused — accrual only ever produces halves', async () => {
    await enrol(ravi)
    const res = await hr().post(`/api/hr/leave/${ravi.firebaseUid}/entry`)
      .send({ type: 'casual', kind: 'adjustment', days: 0.3, note: 'x' })
    expect(res.status).toBe(400)
    expect(res.body.error).toBe('invalid_days')
  })

  test('a daily wager has no balance to adjust', async () => {
    const daily = await makeUser(orgId, {
      displayName: 'Suresh', joinedOn: new Date('2026-01-01'), wageType: 'daily',
    })
    await enrol(daily)
    const res = await hr().post(`/api/hr/leave/${daily.firebaseUid}/entry`)
      .send({ type: 'casual', kind: 'opening', days: 3 })
    expect(res.status).toBe(400)
    expect(res.body.error).toBe('daily_worker_has_no_balance')
  })

  test('a worker sees their own balance without HR rights', async () => {
    await enrol(ravi)
    await hr().post(`/api/hr/leave/${ravi.firebaseUid}/entry`).send({ type: 'casual', kind: 'opening', days: 5 })

    const me = await as({ uid: ravi.firebaseUid, roles: ['packer'], orgId }).get('/api/hr/leave/me')
    expect(me.status).toBe(200)
    expect(me.body.balance.casual).toBe(5)
  })
})

// Guards the User-vs-WorkerWage split: wage TYPE is a property of the person, so a worker with no
// wageType set is monthly (resolveWageType's default) and does accrue.
test('a worker with no wageType set is treated as monthly', async () => {
  await User.updateOne({ firebaseUid: ravi.firebaseUid }, { $unset: { wageType: 1 } })
  await enrol(ravi)
  await setPolicy({ casualPerMonth: 1, annualPerMonth: 0, accrualFrom: '2026-06' })
  await accrueThrough(orgId, 'actor')
  expect((await balanceFor(orgId, ravi.firebaseUid)).casual).toBeGreaterThan(0)
})

// The policy route — the switch that turns the whole feature on.
//
// Everything above is gated on `settings.leave.accrualFrom`, and until 2026-09-21 nothing in the
// app could write it: the ledger, the accrual and the debit all shipped in August and all sat
// dark, showing balances that never moved. These tests exist so that cannot recur silently.
describe('leave policy', () => {
  const thisMonth = () => new Date().toISOString().slice(0, 7)
  const prev = (m: string) => {
    const d = new Date(Date.parse(`${m}-01T00:00:00Z`))
    d.setUTCMonth(d.getUTCMonth() - 1)
    return d.toISOString().slice(0, 7)
  }

  test('setting the start month switches accrual on and credits straight away', async () => {
    await enrol(ravi)
    expect(await balanceFor(orgId, ravi.firebaseUid)).toEqual(bal())

    const res = await hr().patch('/api/hr/leave/policy')
      .send({ casualPerMonth: 1, annualPerMonth: 1.5, accrualFrom: prev(thisMonth()) })

    expect(res.status).toBe(200)
    expect(res.body.policy.accrualFrom).toBe(prev(thisMonth()))
    // Credited by the save itself, not left for the next page load — the symptom of this feature
    // being off was that nothing visibly happened.
    expect(res.body.credited).toBe(2)
    expect(await balanceFor(orgId, ravi.firebaseUid)).toEqual(bal({ casual: 1, annual: 1.5 }))
  })

  // Accrual walks every completed month from the floor in one go, so moving it back is a windfall
  // for the whole roster. Allowed, never accidental.
  test('a start month that back-credits more than one month needs confirming', async () => {
    await enrol(ravi)
    const res = await hr().patch('/api/hr/leave/policy')
      .send({ casualPerMonth: 1, annualPerMonth: 0, accrualFrom: '2026-01' })

    expect(res.status).toBe(409)
    expect(res.body.error).toBe('confirm_backfill')
    expect(res.body.months).toBeGreaterThan(1)
    // Nothing written on the refusal — not the policy, not a single ledger row.
    expect(await balanceFor(orgId, ravi.firebaseUid)).toEqual(bal())
    expect((await leavePolicy(orgId)).accrualFrom).toBeUndefined()

    const confirmed = await hr().patch('/api/hr/leave/policy')
      .send({ casualPerMonth: 1, annualPerMonth: 0, accrualFrom: '2026-01', confirm: true })
    expect(confirmed.status).toBe(200)
    expect((await balanceFor(orgId, ravi.firebaseUid)).casual).toBe(res.body.months)
  })

  test('rates may be halves but never thirds, and never out of range', async () => {
    for (const bad of [0.3, -1, 32]) {
      const res = await hr().patch('/api/hr/leave/policy').send({ casualPerMonth: bad })
      expect(res.status).toBe(400)
      expect(res.body.error).toBe('invalid_rate')
    }
    expect((await hr().patch('/api/hr/leave/policy').send({ casualPerMonth: 1.5 })).status).toBe(200)
  })

  test('a start month far in the future is a typo, not a policy', async () => {
    const res = await hr().patch('/api/hr/leave/policy').send({ accrualFrom: '2126-01' })
    expect(res.status).toBe(400)
    expect(res.body.error).toBe('accrual_from_out_of_range')
  })

  test('only the wage roles may set it', async () => {
    expectDenied(await sup().patch('/api/hr/leave/policy').send({ casualPerMonth: 1 }), [403])
  })
})

// Paid-leave days recorded while tracking was off carry no type and debit nothing. Once it is on,
// the ones from the accrual month onward have to be findable — the months BEFORE it are settled
// and deliberately stay invisible (Shobhit, 2026-09-21: August untouched, September HR tags).
test('untyped paid-leave days are listed from the accrual month onward, and never before it', async () => {
  await enrol(ravi)
  for (const date of ['2026-08-10', '2026-09-10']) {
    await AttendanceDay.create({
      orgId, userId: ravi.firebaseUid, userName: 'Ravi', date,
      disposition: 'approved_leave', dispositionSource: 'human', leaveType: null, createdBy: 'seed',
    })
  }
  await setPolicy({ casualPerMonth: 1, annualPerMonth: 0, accrualFrom: '2026-09' })

  const res = await hr().get('/api/hr/leave')
  expect(res.status).toBe(200)
  expect(res.body.untypedDays.map((d: any) => d.date)).toEqual(['2026-09-10'])
})

// Sick leave (added 2026-09-21, Shobhit). Mechanically a third type, not a special case — these
// tests exist to pin that it really is generic, so the next type needs no new code path.
describe('sick leave', () => {
  test('accrues on its own rate, independently of the other two', async () => {
    await enrol(ravi)
    await setPolicy({ casualPerMonth: 1, annualPerMonth: 0, sickPerMonth: 0.5, accrualFrom: '2026-06' })
    await accrueThrough(orgId, 'actor')

    const months = (await LeaveLedger.distinct('month', { orgId, kind: 'accrual', type: 'sick' })).length
    expect(months).toBeGreaterThan(0)
    const b = await balanceFor(orgId, ravi.firebaseUid)
    expect(b.sick).toBe(months * 0.5)
    expect(b.casual).toBe(months)
    // A zero rate writes no row at all, so the slot stays free for a policy set later.
    expect(b.annual).toBe(0)
    expect(await LeaveLedger.countDocuments({ orgId, kind: 'accrual', type: 'annual' })).toBe(0)
  })

  test('a day taken as sick debits sick and nothing else', async () => {
    await enrol(ravi)
    await setPolicy({ casualPerMonth: 2, annualPerMonth: 2, sickPerMonth: 2, accrualFrom: '2026-06' })
    await materializeRange(orgId, '2026-08-03', '2026-08-03', 'actor')
    await accrueThrough(orgId, 'actor')
    const day = await AttendanceDay.findOne({ orgId, userId: ravi.firebaseUid, date: '2026-08-03' }).lean() as any
    const before = await balanceFor(orgId, ravi.firebaseUid)

    const res = await sup().post(`/api/attendance/day/${day._id}/disposition`)
      .send({ disposition: 'approved_leave', leaveType: 'sick' })
    expect(res.status).toBe(200)
    expect(res.body.day.leaveType).toBe('sick')

    const after = await balanceFor(orgId, ravi.firebaseUid)
    expect(after.sick).toBe(before.sick - 1)
    expect(after.casual).toBe(before.casual)
    expect(after.annual).toBe(before.annual)
  })

  test('a per-worker sick rate overrides the org default', async () => {
    await enrol(ravi, { sickPerMonth: 0 })
    await setPolicy({ casualPerMonth: 0, annualPerMonth: 0, sickPerMonth: 3, accrualFrom: '2026-06' })
    await accrueThrough(orgId, 'actor')
    // An explicit 0 on the wage row is a decision, not "unset" — it must beat the org's 3.
    expect((await balanceFor(orgId, ravi.firebaseUid)).sick).toBe(0)
  })

  test('HR can set the sick rate through the policy route, and it is validated like the others', async () => {
    await enrol(ravi)
    const bad = await hr().patch('/api/hr/leave/policy').send({ sickPerMonth: 0.3 })
    expect(bad.status).toBe(400)
    expect(bad.body.error).toBe('invalid_rate')
    expect(bad.body.type).toBe('sick')

    const ok = await hr().patch('/api/hr/leave/policy')
      .send({ casualPerMonth: 1, annualPerMonth: 1, sickPerMonth: 0.5, accrualFrom: prevMonthOf(thisMonthNow()) })
    expect(ok.status).toBe(200)
    expect(ok.body.policy.rates).toEqual({ casual: 1, annual: 1, sick: 0.5 })
    expect((await balanceFor(orgId, ravi.firebaseUid)).sick).toBe(0.5)
  })

  test('a negative sick balance is surfaced like any other', async () => {
    await enrol(ravi)
    await setPolicy({ casualPerMonth: 0, annualPerMonth: 0, sickPerMonth: 0, accrualFrom: '2026-06' })
    await materializeRange(orgId, '2026-08-03', '2026-08-03', 'actor')
    const day = await AttendanceDay.findOne({ orgId, userId: ravi.firebaseUid, date: '2026-08-03' }).lean() as any
    await sup().post(`/api/attendance/day/${day._id}/disposition`)
      .send({ disposition: 'approved_leave', leaveType: 'sick' })

    expect((await balanceFor(orgId, ravi.firebaseUid)).sick).toBe(-1)
    expect(await negativeBalances(orgId, [ravi.firebaseUid])).toEqual([ravi.firebaseUid])
  })
})

const thisMonthNow = () => new Date().toISOString().slice(0, 7)
const prevMonthOf = (m: string) => {
  const d = new Date(Date.parse(`${m}-01T00:00:00Z`))
  d.setUTCMonth(d.getUTCMonth() - 1)
  return d.toISOString().slice(0, 7)
}
