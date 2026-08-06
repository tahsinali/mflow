import { test, expect, beforeEach, vi } from 'vitest'
import { connectDB } from './db'
import { makeOrg, makeUser } from './test/http'
import AttendanceDay from './models/AttendanceDay'
import Organization from './models/Organization'
import WorkerWage from './models/WorkerWage'

// The nudge emails. These are DELIVERY only — nothing here is load-bearing for payroll correctness
// (days are materialized lazily on read). What matters is that they go out once, to the right
// people, and don't cry wolf.

const sent: { to: string[]; subject: string }[] = []
vi.mock('./services/email', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./services/email')>()
  return {
    ...actual,
    sendResendEmail: async (to: string[], subject: string) => {
      sent.push({ to, subject })
      return true
    },
  }
})

// vi.mock is hoisted above the imports by vitest's transform, so this plain import already
// resolves to the stubbed email module.
import { runPayrollNudge } from './services/payrollNudge'

let orgId: string

beforeEach(async () => {
  await connectDB()
  sent.length = 0
  orgId = await makeOrg(undefined, {
    settings: { weeklyOffDays: [0], attendance: { enabled: true } },
  })
})

/** A worker with an old undecided day (what the backlog nudge fires on), plus a supervisor to
 *  receive it — with no recipient the nudge correctly does nothing. */
async function staleDay(daysAgo = 10) {
  await makeUser(orgId, { displayName: 'Default Sup', roles: ['supervisor'], email: 'defaultsup@test.local' })
  const u = await makeUser(orgId, { displayName: 'Ravi', joinedOn: new Date('2026-01-01') })
  await WorkerWage.create({
    orgId, userId: u.firebaseUid, userName: 'Ravi', monthlyWage: 26000,
    effectiveMonth: '2026-01', createdBy: 'seed',
  })
  const d = new Date(Date.now() - daysAgo * 86_400_000).toISOString().slice(0, 10)
  await AttendanceDay.create({
    orgId, userId: u.firebaseUid, userName: 'Ravi', date: d,
    status: 'absent', disposition: null, dispositionSource: 'auto',
    isTest: false, createdBy: 'seed',
  })
  return u
}

// THE defect this file exists for. runSweep() fires on every boot and Cloud Run recycles instances
// constantly, so an unguarded nudge re-sends on every cold start — eight people got the same email
// repeatedly on 2026-08-06.
test('the backlog nudge goes out once a day, however many times the sweep runs', async () => {
  await staleDay()

  await runPayrollNudge(orgId)
  expect(sent).toHaveLength(1)
  expect(sent[0].subject).toMatch(/attendance day/i)

  // Three more cold starts in the same day.
  await runPayrollNudge(orgId)
  await runPayrollNudge(orgId)
  await runPayrollNudge(orgId)
  expect(sent).toHaveLength(1)
})

test('the watermark is per-day, so tomorrow sends again', async () => {
  await staleDay()
  await runPayrollNudge(orgId)
  expect(sent).toHaveLength(1)

  // Simulate the day rolling over.
  await Organization.updateOne({ slug: orgId }, { $set: { 'settings.attendance.lastBacklogNudgeOn': '2000-01-01' } })
  await runPayrollNudge(orgId)
  expect(sent).toHaveLength(2)
})

// Vedika (quality_manager) and Jothika (inventory_manager) both hold ops_manager as a secondary
// role and were swept into the first send. Neither confirms attendance.
test('only supervisors are nudged — a secondary ops_manager role does not qualify', async () => {
  await staleDay()
  await makeUser(orgId, { displayName: 'Sonu', roles: ['supervisor'], email: 'sonu@test.local' })
  await makeUser(orgId, { displayName: 'Vedika', roles: ['quality_manager', 'ops_manager'], email: 'vedika@test.local' })
  await makeUser(orgId, { displayName: 'Jothika', roles: ['inventory_manager', 'ops_manager'], email: 'jothika@test.local' })

  await runPayrollNudge(orgId)
  expect(sent).toHaveLength(1)
  expect(sent[0].to).toContain('sonu@test.local')
  expect(sent[0].to).not.toContain('vedika@test.local')
  expect(sent[0].to).not.toContain('jothika@test.local')
})

test('extra addresses can be added without widening the role', async () => {
  await staleDay()
  await makeUser(orgId, { displayName: 'Sonu', roles: ['supervisor'], email: 'sonu@test.local' })
  await Organization.updateOne({ slug: orgId },
    { $set: { 'settings.attendance.nudgeEmails': ['shobhit@test.local'] } })

  await runPayrollNudge(orgId)
  expect(sent[0].to).toEqual(expect.arrayContaining(['sonu@test.local', 'shobhit@test.local']))
})

test('nothing is sent when there is no backlog', async () => {
  await makeUser(orgId, { displayName: 'Sonu', roles: ['supervisor'], email: 'sonu@test.local' })
  await runPayrollNudge(orgId)
  expect(sent).toHaveLength(0)
})

test('a disabled org is never nudged', async () => {
  await staleDay()
  await Organization.updateOne({ slug: orgId }, { $set: { 'settings.attendance.enabled': false } })
  await runPayrollNudge(orgId)
  expect(sent).toHaveLength(0)
})
