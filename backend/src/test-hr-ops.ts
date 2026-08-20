import { beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { connectDB } from './db'
import AttendancePunch from './models/AttendancePunch'
import AttendanceDay from './models/AttendanceDay'
import WorkerWage from './models/WorkerWage'
import User from './models/User'
import Organization from './models/Organization'
import { recomputeDay } from './services/attendance'
import { otState } from './services/otApproval'
import { as, makeOrg, makeUser } from './test/http'
import { MY_WAGE_ENABLED } from './routes/payroll'

// HR-Ops. Two things under test, both of which decide what someone is paid:
//
//   1. Overtime triggers on the WORKER's stipulated hours, not the org's shift window. Before this
//      the trigger was org-wide while the rate was per-worker, so a 12-hour worker booked 3 hours
//      of "overtime" every single day.
//   2. My Wage is self-only and floor-roles-only, and splits approved overtime (inside the
//      headline) from pending overtime (outside it).

let ORG = ''

// The org shift window: 09:00–18:00 = 9h for everyone, matching prod. Every OT case below is
// measured against this, because it is what the per-worker value has to override.
const ORG_SHIFT = { shiftStartMinutes: 9 * 60, shiftEndMinutes: 18 * 60, otThresholdMinutes: 30 }

beforeAll(async () => { await connectDB() })

beforeEach(async () => {
  ORG = await makeOrg()
  await Organization.updateOne({ slug: ORG }, { $set: { 'settings.attendance': { enabled: true, ...ORG_SHIFT } } })
})

/** A worked day for `uid`: punch in and out at fixed UTC instants, then derive the day.
 *  04:00Z is 09:30 IST, so the whole session lands on one local date whatever its length. */
async function workDay(uid: string, date: string, hours: number): Promise<any> {
  const inAt = new Date(`${date}T04:00:00.000Z`)
  const outAt = new Date(inAt.getTime() + hours * 3600 * 1000)
  await AttendancePunch.create([
    { orgId: ORG, userId: uid, type: 'in', at: inAt, verdict: 'inside', createdBy: uid },
    { orgId: ORG, userId: uid, type: 'out', at: outAt, verdict: 'inside', createdBy: uid },
  ])
  await recomputeDay(ORG, uid, date, uid)
  return AttendanceDay.findOne({ orgId: ORG, userId: uid, date }).lean()
}

const wageFor = (uid: string, month: string, fields: Record<string, unknown>) =>
  WorkerWage.create({ orgId: ORG, userId: uid, monthlyWage: 26000, effectiveMonth: month, createdBy: 'seed', ...fields })

// Every worker in here is `wageType: 'daily'` deliberately. Overtime is a daily-wage entitlement
// only (services/otApproval.ts otEligible), so on the default (unset ⇒ monthly) every assertion
// below would read 0 minutes and pass or fail for the wrong reason — the tests at the end of this
// block pin that gate directly.
describe('overtime triggers on the worker’s own stipulated hours', () => {
  it('a 12-hour worker doing a 12-hour day books NO overtime', async () => {
    // The whole point. Under the old org-wide 9h trigger this produced 180 minutes of overtime
    // every day — ~90 h/month of approvals for hours that are simply their shift.
    const u = await makeUser(ORG, { wageType: 'daily' })
    const uid = u.get('firebaseUid')
    await wageFor(uid, '2026-08', { dailyHours: 12 })

    const day = await workDay(uid, '2026-08-03', 12)
    expect(day.workedMinutes).toBe(12 * 60)
    expect(day.otMinutes).toBe(0)
  })

  it('…and books overtime only past their own 12 hours', async () => {
    const u = await makeUser(ORG, { wageType: 'daily' })
    const uid = u.get('firebaseUid')
    await wageFor(uid, '2026-08', { dailyHours: 12 })

    const day = await workDay(uid, '2026-08-03', 14)
    expect(day.otMinutes).toBe(2 * 60)
  })

  it('an 8-hour worker books overtime after 8 hours, not after the org’s 9', async () => {
    const u = await makeUser(ORG, { wageType: 'daily' })
    const uid = u.get('firebaseUid')
    await wageFor(uid, '2026-08', { dailyHours: 8 })

    const day = await workDay(uid, '2026-08-03', 9)
    expect(day.otMinutes).toBe(60)
  })

  it('a wage row with NO dailyHours falls back to the org window, not to 8', async () => {
    // 5 of the 27 prod rows predate the field. Reading their missing value as "8" would hand them
    // an hour of daily overtime as a side effect of a schema default — a pay change nobody decided.
    const u = await makeUser(ORG, { wageType: 'daily' })
    const uid = u.get('firebaseUid')
    await WorkerWage.collection.insertOne({
      orgId: ORG, userId: uid, monthlyWage: 26000, effectiveMonth: '2026-08',
      createdBy: 'seed', active: true, isTest: false,
    })

    const day = await workDay(uid, '2026-08-03', 9)
    expect(day.otMinutes).toBe(0)               // 9h against the org's 9h window
    const longer = await workDay(uid, '2026-08-04', 10)
    expect(longer.otMinutes).toBe(60)           // and overtime still accrues past it
  })

  it('a worker with no wage row at all falls back to the org window', async () => {
    const u = await makeUser(ORG, { wageType: 'daily' })
    const uid = u.get('firebaseUid')
    const day = await workDay(uid, '2026-08-03', 10)
    expect(day.otMinutes).toBe(60)
  })

  it('the threshold still suppresses a few minutes of overrun', async () => {
    const u = await makeUser(ORG, { wageType: 'daily' })
    const uid = u.get('firebaseUid')
    await wageFor(uid, '2026-08', { dailyHours: 8 })

    // 20 minutes over an 8-hour day is under the 30-minute threshold — no approval task.
    const day = await workDay(uid, '2026-08-03', 8 + 20 / 60)
    expect(day.otMinutes).toBe(0)
  })

  it('a MONTHLY worker books no overtime however long they stay', async () => {
    // The salary covers the month, so an hour past the shift is not an extra hour's pay. Before
    // this gate, the salaried supervisors and the quality manager booked overtime every time they
    // stayed late — 16 unsettled submissions in August 2026, none of them intended.
    const u = await makeUser(ORG, { wageType: 'monthly' })
    const uid = u.get('firebaseUid')
    await wageFor(uid, '2026-08', { dailyHours: 8 })

    const day = await workDay(uid, '2026-08-03', 14)
    expect(day.workedMinutes).toBe(14 * 60)     // the hours are still RECORDED…
    expect(day.otMinutes).toBe(0)               // …they just aren't overtime
    expect(otState(day)).toBe('none')          // and nothing enters the approval queue
  })

  it('an UNSET wage type is treated as monthly — no overtime', async () => {
    // `resolveWageType` reads unset as monthly everywhere else; eligibility must not be the one
    // place it silently means "daily". Four prod users had no wageType when this shipped.
    const u = await makeUser(ORG)
    const uid = u.get('firebaseUid')
    await wageFor(uid, '2026-08', { dailyHours: 8 })

    expect((await workDay(uid, '2026-08-03', 14)).otMinutes).toBe(0)
  })

  it('re-typing a worker daily→monthly stops NEW overtime but never rewrites what is already there', async () => {
    // The gate is deliberately not retroactive: a day already carrying overtime keeps its minutes
    // and its pending decision, so a human can still settle it through the normal queue. Zeroing
    // it would strand `otDecision.state: 'pending'` on a day showing 0 minutes — unapprovable,
    // unrejectable, and still blocking the month close.
    const u = await makeUser(ORG, { wageType: 'daily' })
    const uid = u.get('firebaseUid')
    await wageFor(uid, '2026-08', { dailyHours: 8 })

    const before = await workDay(uid, '2026-08-03', 12)
    expect(before.otMinutes).toBe(4 * 60)

    await User.updateOne({ orgId: ORG, firebaseUid: uid }, { $set: { wageType: 'monthly' } })
    await recomputeDay(ORG, uid, '2026-08-03', uid)

    const after = await AttendanceDay.findOne({ orgId: ORG, userId: uid, date: '2026-08-03' }).lean() as any
    expect(after.otMinutes).toBe(4 * 60)        // frozen, not erased
    expect(after.otDecision?.state).toBe('pending')
    // …and a NEW day past the same shift books nothing.
    expect((await workDay(uid, '2026-08-04', 12)).otMinutes).toBe(0)
  })

  it('the effective-dating rule applies — a later row supersedes an earlier one', async () => {
    const u = await makeUser(ORG, { wageType: 'daily' })
    const uid = u.get('firebaseUid')
    await wageFor(uid, '2026-07', { dailyHours: 8 })
    await wageFor(uid, '2026-08', { dailyHours: 12 })

    // July reads the July row (8h), August the August row (12h) — same worker, same 10-hour day.
    expect((await workDay(uid, '2026-07-03', 10)).otMinutes).toBe(2 * 60)
    expect((await workDay(uid, '2026-08-03', 10)).otMinutes).toBe(0)
  })
})

describe('a forgotten punch-out goes stale, overnight overtime does not', () => {
  // The threshold is the worker's stipulated day + a full org shift (9h here), as an ELAPSED
  // duration — never a wall-clock cutoff, because overtime routinely runs past midnight.
  const hoursAgo = (h: number) => new Date(Date.now() - h * 3600 * 1000)

  async function todayFor(uid: string) {
    const res = await as({ uid, roles: ['packer'], orgId: ORG }).get('/api/attendance/me/today')
    expect(res.status).toBe(200)
    return res.body
  }

  it('a 12-hour worker still on shift past midnight is NOT stale', async () => {
    const u = await makeUser(ORG)
    const uid = u.get('firebaseUid')
    await wageFor(uid, new Date().toISOString().slice(0, 7), { dailyHours: 12 })
    // Clocked on 14 hours ago: past their 12-hour day and certainly past midnight, but well under
    // the 21h threshold. This is the case a "stale after 23:00" rule would have got wrong.
    await AttendancePunch.create({
      orgId: ORG, userId: uid, type: 'in', at: hoursAgo(14), verdict: 'inside', createdBy: uid,
    })
    const body = await todayFor(uid)
    expect(body.state).toBe('in')
    expect(body.staleOpenSession).toBe(false)
  })

  it('…and IS stale once past their day plus a full shift', async () => {
    const u = await makeUser(ORG)
    const uid = u.get('firebaseUid')
    await wageFor(uid, new Date().toISOString().slice(0, 7), { dailyHours: 12 })
    await AttendancePunch.create({
      orgId: ORG, userId: uid, type: 'in', at: hoursAgo(22), verdict: 'inside', createdBy: uid,
    })
    const body = await todayFor(uid)
    expect(body.staleOpenSession).toBe(true)
    expect(body.openSince).toBeTruthy()
  })

  it('the threshold scales with the worker — 8h staleness comes sooner than 12h', async () => {
    const month = new Date().toISOString().slice(0, 7)
    const short = await makeUser(ORG); const shortUid = short.get('firebaseUid')
    const long = await makeUser(ORG); const longUid = long.get('firebaseUid')
    await wageFor(shortUid, month, { dailyHours: 8 })    // stale after 8 + 9 = 17h
    await wageFor(longUid, month, { dailyHours: 12 })    // stale after 12 + 9 = 21h
    for (const uid of [shortUid, longUid]) {
      await AttendancePunch.create({
        orgId: ORG, userId: uid, type: 'in', at: hoursAgo(18), verdict: 'inside', createdBy: uid,
      })
    }
    expect((await todayFor(shortUid)).staleOpenSession).toBe(true)
    expect((await todayFor(longUid)).staleOpenSession).toBe(false)
  })

  it('a closed session is never stale', async () => {
    const u = await makeUser(ORG)
    const uid = u.get('firebaseUid')
    await AttendancePunch.create([
      { orgId: ORG, userId: uid, type: 'in', at: hoursAgo(30), verdict: 'inside', createdBy: uid },
      { orgId: ORG, userId: uid, type: 'out', at: hoursAgo(22), verdict: 'inside', createdBy: uid },
    ])
    const body = await todayFor(uid)
    expect(body.state).toBe('out')
    expect(body.staleOpenSession).toBe(false)
    expect(body.openSince).toBeNull()
  })
})

describe('GET /api/payroll/me/wage — always enforced', () => {

  it('is refused to anyone who is not a floor worker', async () => {
    const res = await as({ uid: 'pm', roles: ['plant_manager'], orgId: ORG }).get('/api/payroll/me/wage')
    expect(res.status).toBe(403)
    const acct = await as({ uid: 'ac', roles: ['accountant'], orgId: ORG }).get('/api/payroll/me/wage')
    expect(acct.status).toBe(403)
  })

  // WHILE MY_WAGE_ENABLED IS FALSE this is the behaviour that matters, and it supersedes every
  // expectation below — those describe the screen as designed and start passing again when the flag
  // is flipped back on. Withheld because floor logins are shared: the request is authenticated, just
  // as the wrong person, which is precisely what a self-only endpoint cannot detect.
  // If this test starts failing, someone re-enabled the endpoint — confirm logins are no longer
  // shared before assuming that was intended.
  it('is withheld from floor workers too while logins are shared', async () => {
    const u = await makeUser(ORG, { joinedOn: new Date('2020-01-01') })
    const uid = u.get('firebaseUid')
    await wageFor(uid, new Date().toISOString().slice(0, 7), { monthlyWage: 21600, dailyHours: 12 })

    const res = await as({ uid, roles: ['packer'], orgId: ORG }).get('/api/payroll/me/wage')
    expect(res.status).toBe(403)
    // And no wage figure leaks in the denial body.
    expect(JSON.stringify(res.body)).not.toContain('21600')
  })
})

// The screen AS DESIGNED. Skipped while MY_WAGE_ENABLED is false so the suite stays honest rather
// than permanently red — and these come back automatically the moment the flag is flipped, so the
// design is still pinned down and cannot rot while it is switched off.
describe.skipIf(!MY_WAGE_ENABLED)('GET /api/payroll/me/wage — when enabled', () => {
  const floor = (orgId: string, uid: string) => as({ uid, roles: ['packer'], orgId })

  it('reports no wage on file rather than ₹0 when the worker is not enrolled', async () => {
    const u = await makeUser(ORG)
    const res = await floor(ORG, u.get('firebaseUid')).get('/api/payroll/me/wage')
    expect(res.status).toBe(200)
    expect(res.body.current).toBeNull()
    expect(res.body.history).toEqual([])
  })

  it('projects the full monthly wage for a worker employed the whole month', async () => {
    const u = await makeUser(ORG, { joinedOn: new Date('2020-01-01') })
    const uid = u.get('firebaseUid')
    const month = new Date().toISOString().slice(0, 7)
    await wageFor(uid, month, { monthlyWage: 21600, dailyHours: 12 })

    const res = await floor(ORG, uid).get('/api/payroll/me/wage')
    expect(res.status).toBe(200)
    expect(res.body.current.monthlyWage).toBe(21600)
    // No absences recorded, so the projection is the whole wage — "assume the rest of the month
    // is worked" needs no extension for a full-month worker.
    expect(res.body.current.projectedEarned).toBe(21600)
    expect(res.body.current.projectedTakeHome).toBe(21600)
  })

  it('keeps pending overtime OUT of the headline and approved overtime IN it', async () => {
    const u = await makeUser(ORG, { joinedOn: new Date('2020-01-01') })
    const uid = u.get('firebaseUid')
    const month = new Date().toISOString().slice(0, 7)
    // 26000 / 26 = 1000/day; over 8 daily hours that is 125/hour, and otMultiplier defaults to 1.5.
    await wageFor(uid, month, { monthlyWage: 26000, dailyHours: 8 })

    await AttendanceDay.create([
      {
        orgId: ORG, userId: uid, date: `${month}-01`, workedMinutes: 600, otMinutes: 120,
        disposition: 'present', dispositionSource: 'human', status: 'present', createdBy: 'seed',
        otDecision: { action: 'approved', minutes: 120, at: new Date(), by: 'mgr' },
      },
      {
        orgId: ORG, userId: uid, date: `${month}-02`, workedMinutes: 600, otMinutes: 60,
        disposition: 'present', dispositionSource: 'human', status: 'present', createdBy: 'seed',
      },
    ])

    const res = await floor(ORG, uid).get('/api/payroll/me/wage')
    expect(res.status).toBe(200)
    const c = res.body.current
    expect(c.approvedOtMinutes).toBe(120)
    expect(c.approvedOtPay).toBe(375)          // 2h × 125 × 1.5
    expect(c.pendingOtMinutes).toBe(60)
    expect(c.pendingOtPay).toBe(187.5)         // 1h × 125 × 1.5
    // The headline carries the approved overtime and NOT the pending — so it can never fall after
    // the worker has read it.
    expect(c.projectedTakeHome).toBe(26000 + 375)
  })

  it('subtracts an outstanding advance from the headline', async () => {
    const u = await makeUser(ORG, { joinedOn: new Date('2020-01-01') })
    const uid = u.get('firebaseUid')
    const month = new Date().toISOString().slice(0, 7)
    await wageFor(uid, month, { monthlyWage: 20000, dailyHours: 8 })
    const { default: WorkerAdvance } = await import('./models/WorkerAdvance')
    await WorkerAdvance.create({
      orgId: ORG, userId: uid, amount: 5000, outstanding: 5000, status: 'outstanding',
      paidOn: new Date(), createdBy: 'seed',
    })

    const res = await floor(ORG, uid).get('/api/payroll/me/wage')
    expect(res.body.current.advanceOutstanding).toBe(5000)
    expect(res.body.current.projectedTakeHome).toBe(15000)
  })

  it('shows the caller their OWN pay and never another worker’s', async () => {
    const month = new Date().toISOString().slice(0, 7)
    const a = await makeUser(ORG, { joinedOn: new Date('2020-01-01') })
    const b = await makeUser(ORG, { joinedOn: new Date('2020-01-01') })
    await wageFor(a.get('firebaseUid'), month, { monthlyWage: 21600, dailyHours: 12 })
    await wageFor(b.get('firebaseUid'), month, { monthlyWage: 12000, dailyHours: 8 })

    const resA = await floor(ORG, a.get('firebaseUid')).get('/api/payroll/me/wage')
    const resB = await floor(ORG, b.get('firebaseUid')).get('/api/payroll/me/wage')
    expect(resA.body.current.monthlyWage).toBe(21600)
    expect(resB.body.current.monthlyWage).toBe(12000)
    // The response carries no userId and no other worker's figures — there is nothing here to
    // widen into a directory of everyone's pay.
    expect(JSON.stringify(resA.body)).not.toContain('12000')
  })

  it('does not leak a worker from another org', async () => {
    const other = await makeOrg()
    const month = new Date().toISOString().slice(0, 7)
    const u = await makeUser(other, { joinedOn: new Date('2020-01-01') })
    await WorkerWage.create({
      orgId: other, userId: u.get('firebaseUid'), monthlyWage: 99000,
      effectiveMonth: month, createdBy: 'seed',
    })

    // Same uid, but the token says ORG — the wage lives in `other`, so there is nothing to show.
    const res = await floor(ORG, u.get('firebaseUid')).get('/api/payroll/me/wage')
    expect(res.status).toBe(200)
    expect(res.body.current).toBeNull()
  })
})
