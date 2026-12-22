import { beforeEach, describe, expect, it, vi } from 'vitest'
import { connectDB } from './db'
import { as, expectDenied, makeOrg, makeUser } from './test/http'
import AttendanceDay from './models/AttendanceDay'
import AttendancePunch from './models/AttendancePunch'
import WorkerWage from './models/WorkerWage'
import User from './models/User'

// The overtime approval workflow (design §4): submit → notify → approve / send back / reject.
//
// The two things most worth pinning down here are the ones a code read cannot settle:
//   1. the EMAIL-STORM guard. recomputeDay runs on every punch event and POST /attendance/mark calls
//      recomputeAround twice for one marked shift, so "submit once per day" has to survive the same
//      settle being recomputed repeatedly. That is asserted by call COUNT, not by state.
//   2. the MIGRATION fallback. Rows written before this workflow carry a terminal `otDecision.action`
//      and no `state`; they must read as settled everywhere — close, payout, the queue.

// services/otApprovalNotify.ts calls sendResendEmail through a direct named import, which a spy on
// the module namespace does not intercept under vitest's ESM transform. vi.mock replaces the binding
// the internal import resolves against — see the same note in test-todo-notify.ts.
const { sendResendEmailMock } = vi.hoisted(() => ({ sendResendEmailMock: vi.fn() }))
vi.mock('./services/email', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./services/email')>()
  return { ...actual, sendResendEmail: sendResendEmailMock }
})

import { computeMonth, openItems, hasBlockers } from './services/payroll'
import { materializeMonth } from './services/attendanceCalendar'
import { recomputeDay, recomputeAround } from './services/attendance'
import { otState } from './services/otApproval'

const MONTH = '2026-06'
const DATE = '2026-06-02'          // a Tuesday, safely in the past
const WAGE = 26000                 // ÷ 26 = ₹1000/day, ÷ 8h = ₹125/h

let orgId: string
let ravi: any
let approver: any
let marker: any

// The three gates this phase splits apart. `hr` here is the local name for the MARKER actor
// (matches the `marker` doc below) — deliberately given a role that can mark OT but NOT approve
// it (supervisor, in ATTENDANCE_MANAGEMENT_ROLES but not HR_WAGES_ROLES), so the
// mark-vs-approve tests below still prove the separation. Not the literal `hr` ROLE — the real
// `hr` role is also an APPROVER now (HR_WAGES_ROLES), so using it here would defeat the point.
const hr = () => as({ uid: marker.firebaseUid, roles: ['supervisor'], orgId, displayName: 'Meena' })
const supervisor = () => as({ uid: 'sonu-uid', roles: ['supervisor'], orgId, displayName: 'Sonu' })
const pm = () => as({ uid: approver.firebaseUid, roles: ['plant_manager'], orgId, displayName: 'Tahsin' })
const packer = () => as({ roles: ['packer'], orgId })

beforeEach(async () => {
  await connectDB()
  sendResendEmailMock.mockReset().mockResolvedValue(true)
  orgId = await makeOrg(undefined, {
    settings: {
      weeklyOffDays: [0],
      attendance: { enabled: true, absenceDivisor: 26, otMultiplier: 1.5, otThresholdMinutes: 30 },
    },
  })
  // `wageType: 'daily'` is load-bearing, not decoration: overtime is a daily-wage entitlement only
  // (services/otApproval.ts otEligible), so a worker left on the default (unset ⇒ monthly) books no
  // overtime at all and every assertion in this file about derived minutes would read 0.
  ravi = await makeUser(orgId, {
    displayName: 'Ravi', joinedOn: new Date('2026-01-01'), notifyEmail: 'ravi@mill.test', wageType: 'daily',
  })
  approver = await makeUser(orgId, {
    displayName: 'Tahsin', roles: ['plant_manager'], notifyEmail: 'pm@mill.test', joinedOn: new Date('2026-01-01'),
  })
  marker = await makeUser(orgId, {
    displayName: 'Meena', roles: ['supervisor'], notifyEmail: 'hr@mill.test', joinedOn: new Date('2026-01-01'),
  })
  // Sunday off — the ONLY source of a worker's off day (no org-level fallback), and the divisor
  // behind the ₹125/h above: June 2026 is 30 days − 4 Sundays = 26, so WAGE/26/8h = ₹125.
  await WorkerWage.create({
    orgId, userId: ravi.firebaseUid, userName: 'Ravi',
    monthlyWage: WAGE, dailyHours: 8, effectiveMonth: '2026-01', weeklyOffDay: 0, createdBy: 'seed',
  })
})

/** Materialize the month and clear every disposition, so only overtime can block close. */
async function cleanMonth() {
  await materializeMonth(orgId, MONTH, 'seed')
  await AttendanceDay.updateMany(
    { orgId, disposition: null },
    { $set: { disposition: 'present', dispositionSource: 'human', dispositionAt: new Date() } },
  )
}

const dayOn = (date = DATE) => AttendanceDay.findOne({ orgId, userId: ravi.firebaseUid, date }).lean() as any

/** Every address any email went to, flattened. */
const allRecipients = () => sendResendEmailMock.mock.calls.flatMap(c => c[0] as string[])
const subjects = () => sendResendEmailMock.mock.calls.map(c => c[1] as string)

/** A real punched shift: in at 09:00 IST, out `hours` later. */
async function punchShift(hours: number, date = DATE) {
  await AttendancePunch.create({
    orgId, userId: ravi.firebaseUid, userName: 'Ravi', type: 'in',
    at: new Date(`${date}T03:30:00Z`), verdict: 'inside', source: 'self', createdBy: 'u',
  })
  await AttendancePunch.create({
    orgId, userId: ravi.firebaseUid, userName: 'Ravi', type: 'out',
    at: new Date(`${date}T${String(3 + hours).padStart(2, '0')}:30:00Z`), verdict: 'inside', source: 'self', createdBy: 'u',
  })
}

describe('5.2 — overtime enters the queue from both routes', () => {
  it('hand-marks overtime on a day with NO punches: pending, human-sourced, approvers emailed', async () => {
    await cleanMonth()
    const day = await dayOn()
    const res = await hr().post(`/api/attendance/day/${day._id}/ot`).send({ minutes: 90, note: 'stayed for the sieve run' })
    expect(res.status).toBe(200)

    const after = await dayOn()
    expect(after.otMinutes).toBe(90)
    expect(after.otSource).toBe('human')
    expect(otState(after)).toBe('pending')
    expect(after.otDecision.submittedByName).toBe('Meena')
    // No punch row was invented to carry the minutes — this is the whole point of the manual channel.
    expect(await AttendancePunch.countDocuments({ orgId, userId: ravi.firebaseUid })).toBe(0)
    expect(after.history.map((h: any) => h.event)).toContain('ot_submitted')

    expect(sendResendEmailMock).toHaveBeenCalledTimes(1)
    expect(allRecipients()).toContain('pm@mill.test')
    // The marker is not their own approver.
    expect(allRecipients()).not.toContain('hr@mill.test')
    expect(subjects()[0]).toContain('Overtime needs your approval')
  })

  it('auto-derived overtime is NOT auto-paid — a punched-out day enters the same pending queue', async () => {
    await punchShift(11)                                   // 11h against an 8h day → 180 min OT
    await recomputeDay(orgId, ravi.firebaseUid, DATE, 'u')

    const after = await dayOn()
    expect(after.otMinutes).toBe(180)
    expect(after.otSource).toBe('auto')
    expect(otState(after)).toBe('pending')
    expect(sendResendEmailMock).toHaveBeenCalledTimes(1)
    expect(allRecipients()).toContain('pm@mill.test')
  })

  it('a recompute never overwrites hand-marked minutes', async () => {
    await cleanMonth()
    const day = await dayOn()
    await hr().post(`/api/attendance/day/${day._id}/ot`).send({ minutes: 45 })
    // A punch lands on the same date afterwards. It must not re-derive the overtime away.
    await punchShift(11)
    await recomputeDay(orgId, ravi.firebaseUid, DATE, 'u')

    const after = await dayOn()
    expect(after.otMinutes).toBe(45)
    expect(after.otSource).toBe('human')
    expect(otState(after)).toBe('pending')
  })

  it('hand-marking is REFUSED for a monthly worker — the daily-only gate has no back door', async () => {
    // Gating only the derivation would make the rule a suggestion: a marker could type a salaried
    // employee's overtime straight back into the queue and it would be paid on approval.
    const salaried = await makeUser(orgId, {
      displayName: 'Vedika', joinedOn: new Date('2026-01-01'), wageType: 'monthly',
    })
    await WorkerWage.create({
      orgId, userId: salaried.firebaseUid, userName: 'Vedika',
      monthlyWage: WAGE, dailyHours: 8, effectiveMonth: '2026-01', weeklyOffDay: 0, createdBy: 'seed',
    })
    await cleanMonth()
    const day = await AttendanceDay.findOne({ orgId, userId: salaried.firebaseUid, date: DATE }).lean() as any

    const res = await hr().post(`/api/attendance/day/${day._id}/ot`).send({ minutes: 90 })
    expect(res.status).toBe(400)
    expect(res.body.error).toBe('ot_not_eligible')
    expect(sendResendEmailMock).not.toHaveBeenCalled()
    expect((await AttendanceDay.findById(day._id).lean() as any).otMinutes ?? 0).toBe(0)
  })

  it('…but CLEARING a monthly worker\u2019s pre-existing overtime to 0 is still allowed', async () => {
    // The gate is not retroactive, so monthly workers can be carrying overtime recorded before it
    // shipped. The one endpoint that removes it must stay open to the person cleaning that up.
    const salaried = await makeUser(orgId, {
      displayName: 'Sonu', joinedOn: new Date('2026-01-01'), wageType: 'monthly',
    })
    // The day is written directly, in the shape a pre-gate recompute left behind: derived minutes
    // sitting in `pending`, on a worker who can no longer book any.
    const day = await AttendanceDay.create({
      orgId, userId: salaried.firebaseUid, userName: 'Sonu', date: DATE,
      workedMinutes: 12 * 60, otMinutes: 120, otSource: 'auto',
      disposition: 'present', dispositionSource: 'human', status: 'present', createdBy: 'seed',
      otDecision: { state: 'pending', minutes: 120 },
    })

    const res = await hr().post(`/api/attendance/day/${day._id}/ot`).send({ minutes: 0 })
    expect(res.status).toBe(200)
    const after = await AttendanceDay.findById(day._id).lean() as any
    expect(after.otMinutes).toBe(0)
    expect(otState(after)).toBe('none')
  })

  it('a supervisor can approve overtime someone else marked, but not what they marked themselves', async () => {
    await cleanMonth()
    const day = await dayOn()
    // Sonu marks it: barred from deciding it, and told why on the queue.
    expect((await supervisor().post(`/api/attendance/day/${day._id}/ot`).send({ minutes: 60 })).status).toBe(200)
    const own = await supervisor().post(`/api/payroll/ot/${day._id}`).send({ action: 'approve', minutes: 60 })
    expect(own.status).toBe(403)
    expect(own.body.error).toBe('own_submission')
    const q = await supervisor().get(`/api/payroll/${MONTH}/ot`)
    expect(q.body.canApprove).toBe(true)
    expect(q.body.days[0].decideBlock).toBe('own_submission')
    // Meena (another supervisor) marks it: Sonu may decide.
    await hr().post(`/api/attendance/day/${day._id}/ot`).send({ minutes: 90 })
    expect((await supervisor().get(`/api/payroll/${MONTH}/ot`)).body.days[0].decideBlock).toBeNull()
    const ok = await supervisor().post(`/api/payroll/ot/${day._id}`).send({ action: 'approve', minutes: 60 })
    expect(ok.status).toBe(200)
    expect(otState(await dayOn())).toBe('approved')
    // …and a floor worker can do neither.
    expectDenied(await packer().post(`/api/attendance/day/${day._id}/ot`).send({ minutes: 60 }))
    expectDenied(await packer().post(`/api/payroll/ot/${day._id}`).send({ action: 'approve' }))
  })

  it('a supervisor cannot decide their own overtime day', async () => {
    await cleanMonth()
    const day = await dayOn()
    await pm().post(`/api/attendance/day/${day._id}/ot`).send({ minutes: 60 })
    const asRavi = as({ uid: ravi.firebaseUid, roles: ['supervisor'], orgId, displayName: 'Ravi' })
    const res = await asRavi.post(`/api/payroll/ot/${day._id}`).send({ action: 'approve', minutes: 60 })
    expect(res.status).toBe(403)
    expect(res.body.error).toBe('own_ot')
  })

  it('nobody but the plant manager reviews their own attendance (Raja, 2026-12-22)', async () => {
    await materializeMonth(orgId, MONTH, 'seed')
    const day = await dayOn()
    // Raja holds supervisor + ops_manager: neither lets him sign off his own day.
    const asRavi = as({ uid: ravi.firebaseUid, roles: ['supervisor', 'ops_manager'], orgId, displayName: 'Ravi' })
    const own = (r: any) => { expect(r.status).toBe(403); expect(r.body.error).toBe('own_attendance') }
    own(await asRavi.post(`/api/attendance/day/${day._id}/disposition`).send({ disposition: 'present' }))
    own(await asRavi.post(`/api/attendance/review/${day._id}/resolve`).send({ action: 'accepted' }))
    own(await asRavi.post(`/api/attendance/day/${day._id}/ot`).send({ minutes: 60 }))
    own(await asRavi.post('/api/attendance/mark').send({ userId: ravi.firebaseUid, inAt: `${DATE}T03:30:00Z` }))
    own(await asRavi.post(`/api/payroll/${MONTH}/bulk-disposition`).send({ dates: [DATE], userIds: [ravi.firebaseUid], disposition: 'present' }))
    // A whole-column bulk action still lands on everyone else, just not on him.
    await AttendanceDay.create({ orgId, userId: marker.firebaseUid, userName: 'Meena', date: DATE, createdBy: 'seed' })
    const col = await asRavi.post(`/api/payroll/${MONTH}/bulk-disposition`).send({ dates: [DATE], disposition: 'present' })
    expect(col.status).toBe(200)
    expect((await dayOn()).disposition).toBeNull()
    const others = await AttendanceDay.find({ orgId, date: DATE, userId: { $ne: ravi.firebaseUid } }).lean() as any[]
    expect(others.length).toBeGreaterThan(0)
    expect(others.every(d => d.disposition === 'present')).toBe(true)
    // Someone else can review his day; the plant manager can review their own.
    expect((await hr().post(`/api/attendance/day/${day._id}/disposition`).send({ disposition: 'present' })).status).toBe(200)
    const asPm = as({ uid: ravi.firebaseUid, roles: ['plant_manager'], orgId, displayName: 'Ravi' })
    expect((await asPm.post(`/api/attendance/day/${day._id}/disposition`).send({ disposition: 'weekly_off' })).status).toBe(200)
  })

  it('HR cannot decide their own overtime either', async () => {
    await cleanMonth()
    const day = await dayOn()
    await pm().post(`/api/attendance/day/${day._id}/ot`).send({ minutes: 60 })
    const asRaviHr = as({ uid: ravi.firebaseUid, roles: ['hr'], orgId, displayName: 'Ravi' })
    const res = await asRaviHr.post(`/api/payroll/ot/${day._id}`).send({ action: 'approve', minutes: 60 })
    expect(res.status).toBe(403)
    expect(res.body.error).toBe('own_ot')
  })

  it('plant manager can still decide overtime they marked themselves', async () => {
    await cleanMonth()
    const day = await dayOn()
    await pm().post(`/api/attendance/day/${day._id}/ot`).send({ minutes: 60 })
    expect((await pm().post(`/api/payroll/ot/${day._id}`).send({ action: 'approve', minutes: 60 })).status).toBe(200)
  })

  it('the approval email goes to supervisors too, but not to the supervisor who marked it', async () => {
    await makeUser(orgId, { displayName: 'Sonu', roles: ['supervisor'], notifyEmail: 'sonu@mill.test', joinedOn: new Date('2026-01-01') })
    await cleanMonth()
    const day = await dayOn()
    await hr().post(`/api/attendance/day/${day._id}/ot`).send({ minutes: 60 })
    // notifyOtEvent is fire-and-forget: the response can land before the mail is sent.
    await vi.waitFor(() => expect(allRecipients()).toEqual(expect.arrayContaining(['pm@mill.test', 'sonu@mill.test'])))
    expect(allRecipients()).not.toContain('hr@mill.test')
  })

  it('the supervisor who marks it cannot also approve it', async () => {
    await cleanMonth()
    const day = await dayOn()
    await hr().post(`/api/attendance/day/${day._id}/ot`).send({ minutes: 60 })
    expectDenied(await hr().post(`/api/payroll/ot/${day._id}`).send({ action: 'approve', minutes: 60 }))
    // But they can still SEE the queue — a send-back is addressed to them.
    expect((await hr().get(`/api/payroll/${MONTH}/ot`)).status).toBe(200)
  })
})

describe('5.2 — the email-storm guard', () => {
  it('recomputing the same settling day many times submits and emails exactly ONCE', async () => {
    await punchShift(11)
    for (let i = 0; i < 5; i++) await recomputeDay(orgId, ravi.firebaseUid, DATE, 'u')
    // recomputeAround touches the date and its neighbour, and POST /mark calls it twice per shift.
    await recomputeAround(orgId, ravi.firebaseUid, new Date(`${DATE}T03:30:00Z`), 'u')
    await recomputeAround(orgId, ravi.firebaseUid, new Date(`${DATE}T14:30:00Z`), 'u')

    expect(sendResendEmailMock).toHaveBeenCalledTimes(1)
    const after = await dayOn()
    expect(after.history.filter((h: any) => h.event === 'ot_submitted')).toHaveLength(1)
  })

  it('a later punch that changes the minutes updates the pending amount SILENTLY', async () => {
    await punchShift(11)
    await recomputeDay(orgId, ravi.firebaseUid, DATE, 'u')
    expect((await dayOn()).otDecision.minutes).toBe(180)
    sendResendEmailMock.mockClear()

    // Back for another hour that evening.
    await AttendancePunch.create({
      orgId, userId: ravi.firebaseUid, userName: 'Ravi', type: 'in',
      at: new Date(`${DATE}T15:30:00Z`), verdict: 'inside', source: 'self', createdBy: 'u',
    })
    await AttendancePunch.create({
      orgId, userId: ravi.firebaseUid, userName: 'Ravi', type: 'out',
      at: new Date(`${DATE}T16:30:00Z`), verdict: 'inside', source: 'self', createdBy: 'u',
    })
    await recomputeDay(orgId, ravi.firebaseUid, DATE, 'u')

    const after = await dayOn()
    expect(after.otMinutes).toBe(240)
    expect(after.otDecision.minutes).toBe(240)      // the pending amount tracked it…
    expect(otState(after)).toBe('pending')
    expect(sendResendEmailMock).not.toHaveBeenCalled()   // …without re-notifying anybody
  })

  it('re-marking the same pending figure by hand does not re-mail the approvers', async () => {
    await cleanMonth()
    const day = await dayOn()
    await hr().post(`/api/attendance/day/${day._id}/ot`).send({ minutes: 60 })
    expect(sendResendEmailMock).toHaveBeenCalledTimes(1)
    await hr().post(`/api/attendance/day/${day._id}/ot`).send({ minutes: 60, note: 'confirming' })
    expect(sendResendEmailMock).toHaveBeenCalledTimes(1)
    // A genuinely different figure IS a new submission, and does notify.
    await hr().post(`/api/attendance/day/${day._id}/ot`).send({ minutes: 75 })
    expect(sendResendEmailMock).toHaveBeenCalledTimes(2)
  })

  it('overtime that disappears under a correction withdraws its unsettled submission', async () => {
    await punchShift(11)
    await recomputeDay(orgId, ravi.firebaseUid, DATE, 'u')
    expect(otState(await dayOn())).toBe('pending')

    // The punch-out was wrong: he actually left at 17:30, a plain 8-hour day. Nothing is left to
    // approve, so nothing may block close either.
    await AttendancePunch.updateOne(
      { orgId, userId: ravi.firebaseUid, type: 'out' },
      { $set: { at: new Date(`${DATE}T11:30:00Z`) } },
    )
    await recomputeDay(orgId, ravi.firebaseUid, DATE, 'u')

    const after = await dayOn()
    expect(after.otMinutes).toBe(0)
    expect(otState(after)).toBe('none')
  })
})

describe('5.3 — approve / send back / reject', () => {
  async function pendingDay(minutes = 120) {
    await cleanMonth()
    const day = await dayOn()
    await hr().post(`/api/attendance/day/${day._id}/ot`).send({ minutes })
    sendResendEmailMock.mockClear()
    return day
  }

  it('approve is partial-able, and only the approved minutes reach the payout', async () => {
    const day = await pendingDay(120)
    const res = await pm().post(`/api/payroll/ot/${day._id}`).send({ action: 'approve', minutes: 60 })
    expect(res.status).toBe(200)

    const after = await dayOn()
    expect(otState(after)).toBe('approved')
    expect(after.otDecision.action).toBe('approved')     // kept in step for legacy readers
    expect(after.otDecision.minutes).toBe(60)

    const line = (await computeMonth(orgId, MONTH)).lines.find(l => l.userId === ravi.firebaseUid)!
    expect(line.approvedOtMinutes).toBe(60)
    expect(line.otPay).toBe(1 * 125 * 1.5)               // 1h × ₹125/h × 1.5
    expect(hasBlockers(await openItems(orgId, MONTH))).toBe(false)

    // The outcome goes back to the worker and the marker, not to the approver.
    expect(allRecipients()).toEqual(expect.arrayContaining(['ravi@mill.test', 'hr@mill.test']))
    expect(subjects()[0]).toContain('Overtime was approved')
  })

  it('approving more than was recorded is refused — the screen cannot invent pay', async () => {
    const day = await pendingDay(60)
    const res = await pm().post(`/api/payroll/ot/${day._id}`).send({ action: 'approve', minutes: 90 })
    expect(res.status).toBe(400)
    expect(res.body.error).toBe('minutes_exceed_recorded')
    expect(otState(await dayOn())).toBe('pending')
  })

  it('send_back needs a reason, returns the day to the marker, and keeps blocking close', async () => {
    const day = await pendingDay(120)
    const bad = await pm().post(`/api/payroll/ot/${day._id}`).send({ action: 'send_back' })
    expect(bad.status).toBe(400)
    expect(bad.body.error).toBe('reason_required')

    const res = await pm().post(`/api/payroll/ot/${day._id}`).send({ action: 'send_back', reason: 'that was a break, not overtime' })
    expect(res.status).toBe(200)

    const after = await dayOn()
    expect(otState(after)).toBe('sent_back')
    expect(after.otDecision.sendBackReason).toBe('that was a break, not overtime')
    // Not terminal: `action` must be clear, or the migration fallback would read it as settled.
    expect(after.otDecision.action ?? null).toBeNull()
    expect(after.history.map((h: any) => h.event)).toContain('ot_sent_back')

    // Neither paid nor dismissed — so the month stays shut.
    const b = await openItems(orgId, MONTH)
    expect(b.pendingOt).toBe(1)
    expect(hasBlockers(b)).toBe(true)
    const line = (await computeMonth(orgId, MONTH)).lines.find(l => l.userId === ravi.firebaseUid)!
    expect(line.approvedOtMinutes).toBe(0)

    // The marker is the one who can fix it, so the mail goes to them.
    expect(allRecipients()).toContain('hr@mill.test')
    expect(subjects()[0]).toContain('sent back')
  })

  it('a sent-back day is fixed and resubmitted by re-marking it', async () => {
    const day = await pendingDay(120)
    await pm().post(`/api/payroll/ot/${day._id}`).send({ action: 'send_back', reason: 'too much' })
    sendResendEmailMock.mockClear()

    await hr().post(`/api/attendance/day/${day._id}/ot`).send({ minutes: 45 })
    const after = await dayOn()
    expect(otState(after)).toBe('pending')
    expect(after.otMinutes).toBe(45)
    expect(after.otDecision.sendBackReason).toBe('')
    expect(allRecipients()).toContain('pm@mill.test')     // back to the approver
  })

  it('reject is terminal, pays nothing, and unblocks close', async () => {
    const day = await pendingDay(120)
    const res = await pm().post(`/api/payroll/ot/${day._id}`).send({ action: 'reject', note: 'not authorised' })
    expect(res.status).toBe(200)

    const after = await dayOn()
    expect(otState(after)).toBe('rejected')
    const line = (await computeMonth(orgId, MONTH)).lines.find(l => l.userId === ravi.firebaseUid)!
    expect(line.approvedOtMinutes).toBe(0)
    expect(line.otPay).toBe(0)
    expect(hasBlockers(await openItems(orgId, MONTH))).toBe(false)
    expect(subjects()[0]).toContain('Overtime was rejected')
  })

  it('an approved day cannot have its minutes re-typed underneath the decision', async () => {
    const day = await pendingDay(120)
    await pm().post(`/api/payroll/ot/${day._id}`).send({ action: 'approve', minutes: 120 })
    const res = await hr().post(`/api/attendance/day/${day._id}/ot`).send({ minutes: 300 })
    expect(res.status).toBe(409)
    expect(res.body.error).toBe('ot_already_approved')
    expect((await dayOn()).otMinutes).toBe(120)
  })

  it('marking 0 minutes clears the overtime and its unsettled decision', async () => {
    const day = await pendingDay(120)
    const res = await hr().post(`/api/attendance/day/${day._id}/ot`).send({ minutes: 0 })
    expect(res.status).toBe(200)
    const after = await dayOn()
    expect(after.otMinutes).toBe(0)
    expect(otState(after)).toBe('none')
    expect(hasBlockers(await openItems(orgId, MONTH))).toBe(false)
    expect(sendResendEmailMock).not.toHaveBeenCalled()
  })
})

describe('5.5 / 5.6 — close blocking and the migration fallback', () => {
  it('a legacy row with no `state` reads as its terminal action: settled, and still paid', async () => {
    await cleanMonth()
    // Exactly the shape written before this workflow existed — an action, minutes, a timestamp, and
    // no `state` anywhere.
    await AttendanceDay.updateOne(
      { orgId, userId: ravi.firebaseUid, date: DATE },
      { $set: { otMinutes: 120, otDecision: { action: 'approved', minutes: 60, at: new Date(), by: 'old', byName: 'Old' } } },
    )
    const row = await dayOn()
    expect(row.otDecision.state ?? null).toBeNull()
    expect(otState(row)).toBe('approved')

    const b = await openItems(orgId, MONTH)
    expect(b.pendingOt).toBe(0)                     // must NOT reappear in the queue
    expect(hasBlockers(b)).toBe(false)
    const line = (await computeMonth(orgId, MONTH)).lines.find(l => l.userId === ravi.firebaseUid)!
    expect(line.approvedOtMinutes).toBe(60)
  })

  it('a legacy REJECTED row is settled and pays nothing', async () => {
    await cleanMonth()
    await AttendanceDay.updateOne(
      { orgId, userId: ravi.firebaseUid, date: DATE },
      { $set: { otMinutes: 120, otDecision: { action: 'rejected', minutes: 0, at: new Date() } } },
    )
    expect(otState(await dayOn())).toBe('rejected')
    expect((await openItems(orgId, MONTH)).pendingOt).toBe(0)
    const line = (await computeMonth(orgId, MONTH)).lines.find(l => l.userId === ravi.firebaseUid)!
    expect(line.approvedOtMinutes).toBe(0)
  })

  it('a legacy row with overtime and NO decision at all still blocks, as it always did', async () => {
    await cleanMonth()
    await AttendanceDay.updateOne(
      { orgId, userId: ravi.firebaseUid, date: DATE },
      { $set: { otMinutes: 120 }, $unset: { otDecision: '' } },
    )
    expect(otState(await dayOn())).toBe('pending')
    const b = await openItems(orgId, MONTH)
    expect(b.pendingOt).toBe(1)
    expect(hasBlockers(b)).toBe(true)
  })
})

describe('review fix — POST /payroll/ot/:id is atomic, not a blind updateOne', () => {
  async function pendingDay(minutes = 120) {
    await cleanMonth()
    const day = await dayOn()
    await hr().post(`/api/attendance/day/${day._id}/ot`).send({ minutes })
    sendResendEmailMock.mockClear()
    return day
  }

  it('two approvers deciding the same day at once: only one wins, the other 409s, and only one outcome email fires', async () => {
    const day = await pendingDay(120)
    const [a, b] = await Promise.all([
      pm().post(`/api/payroll/ot/${day._id}`).send({ action: 'approve', minutes: 120 }),
      pm().post(`/api/payroll/ot/${day._id}`).send({ action: 'reject' }),
    ])
    const statuses = [a.status, b.status].sort()
    expect(statuses).toEqual([200, 409])
    const loser = a.status === 409 ? a : b
    expect(loser.body.error).toBe('not_decidable')
    const winner = a.status === 200 ? a : b

    // The final state matches whichever request actually won the race — never a hybrid of both.
    const after = await dayOn()
    expect(otState(after)).toBe(winner.body.otStatus)
    // Exactly one outcome email — the old blind updateOne let both "succeed" and mailed both.
    // notifyOtEvent is fire-and-forget (`void notifyOtEvent(...)` runs before res.json()), so the
    // HTTP response can resolve before the mock is actually called — wait for it rather than racing.
    await vi.waitFor(() => expect(sendResendEmailMock).toHaveBeenCalledTimes(1))
  })

  it('a retried decide request landing after the day already settled is refused, not silently re-applied', async () => {
    const day = await pendingDay(120)
    const first = await pm().post(`/api/payroll/ot/${day._id}`).send({ action: 'approve', minutes: 120 })
    expect(first.status).toBe(200)

    const retry = await pm().post(`/api/payroll/ot/${day._id}`).send({ action: 'reject' })
    expect(retry.status).toBe(409)
    expect(retry.body.error).toBe('not_decidable')
    expect(otState(await dayOn())).toBe('approved')          // unchanged by the retry
    // Exactly the one approval email for the whole exchange — notifyOtEvent is fire-and-forget, so
    // this checks the TOTAL rather than racing a mockClear() against its own async delivery: the
    // refused retry must add no second email on top of the first request's. Wait rather than assert
    // immediately, since the first request's notify may not have landed yet either.
    await vi.waitFor(() => expect(sendResendEmailMock).toHaveBeenCalledTimes(1))
  })

  it('a send-back cannot land on a day another request just approved', async () => {
    const day = await pendingDay(120)
    await pm().post(`/api/payroll/ot/${day._id}`).send({ action: 'approve', minutes: 120 })
    const res = await pm().post(`/api/payroll/ot/${day._id}`).send({ action: 'send_back', reason: 'too late' })
    expect(res.status).toBe(409)
    expect(res.body.error).toBe('not_decidable')
    expect(otState(await dayOn())).toBe('approved')
  })
})

describe('review fix — POST /attendance/day/:id/ot no longer defeats submitOt\'s own idempotency guard', () => {
  it('two concurrent fresh hand-marks race safely: exactly one submission goes through, exactly one email fires', async () => {
    await cleanMonth()
    const day = await dayOn()
    const [a, b] = await Promise.all([
      hr().post(`/api/attendance/day/${day._id}/ot`).send({ minutes: 90 }),
      hr().post(`/api/attendance/day/${day._id}/ot`).send({ minutes: 90 }),
    ])
    // The CAS filter means only the request that finds the day still in the shape it read can
    // write; the other 409s instead of blindly clearing and re-submitting behind the winner.
    const statuses = [a.status, b.status].sort()
    expect(statuses).toEqual([200, 409])

    const after = await dayOn()
    expect(after.otMinutes).toBe(90)
    expect(otState(after)).toBe('pending')
    // notifyOtEvent is fire-and-forget — wait for it rather than racing the assertion against it.
    await vi.waitFor(() => expect(sendResendEmailMock).toHaveBeenCalledTimes(1))
    expect(after.history.filter((h: any) => h.event === 'ot_submitted')).toHaveLength(1)
  })

  it('two concurrent hand-marks racing to clear a pending day: only one clears, no orphaned decision', async () => {
    await cleanMonth()
    const day0 = await dayOn()
    await hr().post(`/api/attendance/day/${day0._id}/ot`).send({ minutes: 100 })
    sendResendEmailMock.mockClear()

    const [a, b] = await Promise.all([
      hr().post(`/api/attendance/day/${day0._id}/ot`).send({ minutes: 0 }),
      hr().post(`/api/attendance/day/${day0._id}/ot`).send({ minutes: 0 }),
    ])
    const statuses = [a.status, b.status].sort()
    expect(statuses).toEqual([200, 409])

    const after = await dayOn()
    expect(after.otMinutes).toBe(0)
    expect(otState(after)).toBe('none')
  })
})

describe('review fix — an approved day is reopened if a later correction reduces the overtime below what was approved', () => {
  async function approvedAutoDay(hours: number, approveMinutes: number) {
    await cleanMonth()
    await punchShift(hours)
    await recomputeDay(orgId, ravi.firebaseUid, DATE, 'u')
    const day0 = await dayOn()
    await pm().post(`/api/payroll/ot/${day0._id}`).send({ action: 'approve', minutes: approveMinutes })
    expect(otState(await dayOn())).toBe('approved')
    // notifyOtEvent is fire-and-forget (routes/payroll.ts does `void notifyOtEvent(...)`), so the
    // approval email is not guaranteed to have landed the instant the request resolves. Wait for it
    // explicitly before clearing, so the clear can't race its own async delivery and leak this
    // approval email into a later test's assertion.
    await vi.waitFor(() => expect(sendResendEmailMock).toHaveBeenCalled())
    sendResendEmailMock.mockClear()
  }

  it('reduced but still positive: reopens to pending with the new figure, and stops paying until re-approved', async () => {
    await approvedAutoDay(11, 180)                            // 11h day → 180 min OT, approved in full

    // He actually left 2 hours earlier — corrected to a 9h day, 60 min OT.
    await AttendancePunch.updateOne(
      { orgId, userId: ravi.firebaseUid, type: 'out' },
      { $set: { at: new Date(`${DATE}T12:30:00Z`) } },
    )
    await recomputeDay(orgId, ravi.firebaseUid, DATE, 'u')

    const after = await dayOn()
    expect(after.otMinutes).toBe(60)
    expect(otState(after)).toBe('pending')
    expect(after.otDecision.minutes).toBe(60)
    expect(after.history.map((h: any) => h.event)).toContain('ot_reopened')

    // Nothing is paid until a human re-approves the corrected figure — the whole point of the fix.
    const line = (await computeMonth(orgId, MONTH)).lines.find(l => l.userId === ravi.firebaseUid)!
    expect(line.approvedOtMinutes).toBe(0)
    expect(hasBlockers(await openItems(orgId, MONTH))).toBe(true)
    expect(sendResendEmailMock).toHaveBeenCalledTimes(1)
    expect(subjects()[0]).toContain('Overtime needs your approval')
  })

  it('final-review fix — a legacy action-only approved row (no `state` field) is still revalidated and reopened when a correction reduces overtime below it', async () => {
    await cleanMonth()
    await punchShift(11)                                      // 11h day → 180 min OT
    await recomputeDay(orgId, ravi.firebaseUid, DATE, 'u')
    // Simulate a pre-workflow approval: exactly the shape the pre-branch route wrote — an `action`,
    // minutes, a timestamp, and no `state` anywhere. otState() reads this as 'approved' via its
    // migration fallback; reopenApprovedIfReduced's own filter must too.
    await AttendanceDay.updateOne(
      { orgId, userId: ravi.firebaseUid, date: DATE },
      { $set: { otDecision: { action: 'approved', minutes: 180, at: new Date(), by: 'old', byName: 'Old' } } },
    )
    const before = await dayOn()
    expect(before.otDecision.state ?? null).toBeNull()
    expect(otState(before)).toBe('approved')

    // He actually left 2 hours earlier — corrected to a 9h day, 60 min OT.
    await AttendancePunch.updateOne(
      { orgId, userId: ravi.firebaseUid, type: 'out' },
      { $set: { at: new Date(`${DATE}T12:30:00Z`) } },
    )
    await recomputeDay(orgId, ravi.firebaseUid, DATE, 'u')

    const after = await dayOn()
    expect(after.otMinutes).toBe(60)
    // The whole point of the fix: a legacy row must not silently escape revalidation and keep
    // reading as settled while the punches no longer back the approved figure.
    expect(otState(after)).toBe('pending')
    expect(after.otDecision.minutes).toBe(60)
    expect(after.otDecision.action ?? null).toBeNull()        // cleared so it can't re-read as settled
    expect(after.history.map((h: any) => h.event)).toContain('ot_reopened')

    const line = (await computeMonth(orgId, MONTH)).lines.find(l => l.userId === ravi.firebaseUid)!
    expect(line.approvedOtMinutes).toBe(0)
    expect(hasBlockers(await openItems(orgId, MONTH))).toBe(true)
  })

  it('reduced all the way to zero: the approved decision is withdrawn entirely, not left as a dangling zero-minute pending', async () => {
    await approvedAutoDay(11, 180)

    // The punch-out was wrong: really a plain 8h day, no overtime at all.
    await AttendancePunch.updateOne(
      { orgId, userId: ravi.firebaseUid, type: 'out' },
      { $set: { at: new Date(`${DATE}T11:30:00Z`) } },
    )
    await recomputeDay(orgId, ravi.firebaseUid, DATE, 'u')

    const after = await dayOn()
    expect(after.otMinutes).toBe(0)
    expect(otState(after)).toBe('none')
    expect(after.otDecision ?? null).toBeNull()
    expect(after.history.map((h: any) => h.event)).toContain('ot_reopened')

    const line = (await computeMonth(orgId, MONTH)).lines.find(l => l.userId === ravi.firebaseUid)!
    expect(line.approvedOtMinutes).toBe(0)
    // Withdrawn, not a phantom blocker: a pending row pinned at 0 minutes would never appear in the
    // OT queue (it filters otMinutes > 0) yet would sit there forever if left behind.
    expect(hasBlockers(await openItems(orgId, MONTH))).toBe(false)
    expect(sendResendEmailMock).toHaveBeenCalledTimes(1)
  })

  it('reopening fires at most once even if recomputeDay runs repeatedly at the same reduced figure', async () => {
    await approvedAutoDay(11, 180)
    await AttendancePunch.updateOne(
      { orgId, userId: ravi.firebaseUid, type: 'out' },
      { $set: { at: new Date(`${DATE}T12:30:00Z`) } },
    )
    for (let i = 0; i < 3; i++) await recomputeDay(orgId, ravi.firebaseUid, DATE, 'u')

    expect(sendResendEmailMock).toHaveBeenCalledTimes(1)
    expect((await dayOn()).history.filter((h: any) => h.event === 'ot_reopened')).toHaveLength(1)
  })

  it('an increase after approval does NOT reopen — the approved figure stays capped, never inflating on its own', async () => {
    await approvedAutoDay(9, 60)                              // 9h day → 60 min OT, approved in full

    // A later punch-out extends the shift well past what was ever approved.
    await AttendancePunch.updateOne(
      { orgId, userId: ravi.firebaseUid, type: 'out' },
      { $set: { at: new Date(`${DATE}T15:30:00Z`) } },        // 12h worked → 240 min OT
    )
    await recomputeDay(orgId, ravi.firebaseUid, DATE, 'u')

    const after = await dayOn()
    expect(after.otMinutes).toBe(240)
    expect(otState(after)).toBe('approved')                   // still settled — an increase never reopens
    expect(after.otDecision.minutes).toBe(60)                 // the approved figure is untouched
    expect(sendResendEmailMock).not.toHaveBeenCalled()

    const line = (await computeMonth(orgId, MONTH)).lines.find(l => l.userId === ravi.firebaseUid)!
    expect(line.approvedOtMinutes).toBe(60)                   // never more than what was actually approved
  })

  it('hand-marked (human-sourced) overtime is never reopened by a recompute — it is pinned, not derived', async () => {
    await cleanMonth()
    const day0 = await dayOn()
    await hr().post(`/api/attendance/day/${day0._id}/ot`).send({ minutes: 120 })
    await pm().post(`/api/payroll/ot/${day0._id}`).send({ action: 'approve', minutes: 120 })

    // A stray punch lands on the same date. It must not touch the pinned, approved human figure.
    await punchShift(2)
    await recomputeDay(orgId, ravi.firebaseUid, DATE, 'u')

    const after = await dayOn()
    expect(after.otMinutes).toBe(120)
    expect(after.otSource).toBe('human')
    expect(otState(after)).toBe('approved')
    // recomputeDay never reaches reopenApprovedIfReduced for a human-sourced day (it's inside the
    // `if (!humanOt)` guard) — so the only emails in this whole exchange are the hand-mark's own
    // "submitted" and the approver's "approved", with nothing added by the recompute. Checking the
    // total sidesteps racing a mockClear() against notifyOtEvent's own fire-and-forget delivery.
    expect(sendResendEmailMock).toHaveBeenCalledTimes(2)
    expect(subjects()).toEqual(expect.arrayContaining([
      expect.stringContaining('Overtime needs your approval'),
      expect.stringContaining('Overtime was approved'),
    ]))
  })
})

describe('carry-forward — day rows outside the employment window', () => {
  it('days after a mid-month departure neither block close nor count toward pay', async () => {
    await cleanMonth()
    // Ravi's rows for the whole of June already exist. He is then recorded as having left on the 10th.
    await User.updateOne({ _id: ravi._id }, { $set: { leftOn: new Date('2026-06-10') } })
    // Leave the tail of the month undecided AND carrying overtime — under the old read both would
    // have blocked close on a stretch he was not employed for.
    await AttendanceDay.updateMany(
      { orgId, userId: ravi.firebaseUid, date: { $gt: '2026-06-10' } },
      { $set: { disposition: null, dispositionSource: 'auto', otMinutes: 120 }, $unset: { otDecision: '' } },
    )

    const b = await openItems(orgId, MONTH)
    expect(b.unresolvedDays).toBe(0)
    expect(b.pendingOt).toBe(0)
    expect(hasBlockers(b)).toBe(false)

    const line = (await computeMonth(orgId, MONTH)).lines.find(l => l.userId === ravi.firebaseUid)!
    // 1–10 June minus the two Sundays (7th) — post-departure days are not payable days.
    expect(line.payableDays).toBe(9)
    expect(line.approvedOtMinutes).toBe(0)
  })
})
