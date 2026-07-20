import { beforeAll, describe, expect, it } from 'vitest'
import { connectDB } from './db'
import ComplianceSchedule from './models/ComplianceSchedule'
import ComplianceLog from './models/ComplianceLog'
import { advanceDue, istStartOfToday } from './services/compliance'
import { as, anon, expectDenied, makeOrg } from './test/http'

// L2 route-contract tests for the compliance logs (Maintenance / Hygiene / Pest). Locks the security
// boundary: personal view open to all, registers + setup managerial, tenant isolation, worker can
// only log their own assigned item, ad-hoc is managerial, and ₹ cost is stripped for non-managers.

const dayMs = 24 * 3600 * 1000

async function makeSchedule(orgId: string, overrides: Record<string, unknown> = {}) {
  return ComplianceSchedule.create({
    orgId, type: 'hygiene', title: 'Daily clean', frequency: 'daily',
    nextDueAt: istStartOfToday(), createdBy: 'seed', ...overrides,
  })
}

let ORG_A = '', ORG_B = ''
let pmA: any, supA: any, packerA: any, packerA2: any, pmB: any

beforeAll(async () => {
  await connectDB()
  ORG_A = await makeOrg()
  ORG_B = await makeOrg()
  pmA = { roles: ['plant_manager'], orgId: ORG_A, uid: 'pm-a' }
  supA = { roles: ['supervisor'], orgId: ORG_A, uid: 'sup-a' }
  packerA = { roles: ['packer'], orgId: ORG_A, uid: 'packer-a' }
  packerA2 = { roles: ['packer'], orgId: ORG_A, uid: 'packer-a2' }
  pmB = { roles: ['plant_manager'], orgId: ORG_B, uid: 'pm-b' }
})

describe('auth & role tiers', () => {
  it('rejects unauthenticated', async () => {
    expect((await anon().get('/api/compliance/mine')).status).toBe(401)
  })
  it('registers are managerial — a packer cannot list logs or schedules', async () => {
    expectDenied(await as(packerA).get('/api/compliance/logs'), [403])
    expectDenied(await as(packerA).get('/api/compliance/schedules'), [403])
  })
  it('supervisor CAN view registers and configure schedules', async () => {
    expect((await as(supA).get('/api/compliance/logs')).status).toBe(200)
    expect((await as(supA).get('/api/compliance/schedules')).status).toBe(200)
  })
  it('personal view is open to every authenticated role', async () => {
    expect((await as(packerA).get('/api/compliance/mine')).status).toBe(200)
  })
})

describe('personal view surfaces only my assigned items, bucketed', () => {
  it('shows overdue + due-today for the assignee only, and hides not-yet-due work', async () => {
    await makeSchedule(ORG_A, { assignedTo: 'packer-a', title: 'Overdue one', nextDueAt: new Date(istStartOfToday().getTime() - dayMs) })
    await makeSchedule(ORG_A, { assignedTo: 'packer-a', title: 'Today one', nextDueAt: istStartOfToday() })
    await makeSchedule(ORG_A, { assignedTo: 'packer-a', title: 'Future one', nextDueAt: new Date(istStartOfToday().getTime() + 5 * dayMs) })
    await makeSchedule(ORG_A, { assignedTo: 'someone-else', title: 'Not mine', nextDueAt: istStartOfToday() })
    const res = await as(packerA).get('/api/compliance/mine')
    expect(res.status).toBe(200)
    expect(res.body.overdue.map((s: any) => s.title)).toContain('Overdue one')
    expect(res.body.today.map((s: any) => s.title)).toContain('Today one')
    const all = [...res.body.overdue, ...res.body.today].map((s: any) => s.title)
    // Not due until 5 days out — withheld until the day it is actually due.
    expect(all).not.toContain('Future one')
    expect(all).not.toContain('Not mine')
  })
})

describe('checklist attestations', () => {
  it('snapshots every schedule item onto the log, ticking only what the worker sent', async () => {
    const sch = await makeSchedule(ORG_A, {
      assignedTo: 'packer-a', checklist: ['Hands washed', 'Jewellery removed', 'Nails not painted'],
    })
    const res = await as(packerA).post('/api/compliance/logs')
      .send({ type: 'hygiene', scheduleId: sch._id, checklist: ['Hands washed', 'Nails not painted'] })
    expect(res.status).toBe(200)
    const log: any = await ComplianceLog.findOne({ scheduleId: sch._id }).lean()
    expect(log.checklist).toEqual([
      { label: 'Hands washed', checked: true },
      { label: 'Jewellery removed', checked: false },  // omitted by the client → recorded as not done
      { label: 'Nails not painted', checked: true },
    ])
  })

  it('labels come from the schedule — a client cannot invent or rename an item', async () => {
    const sch = await makeSchedule(ORG_A, { assignedTo: 'packer-a', checklist: ['Hands washed'] })
    const res = await as(packerA).post('/api/compliance/logs')
      .send({ type: 'hygiene', scheduleId: sch._id, checklist: ['Hands washed', 'Bribed the auditor'] })
    expect(res.status).toBe(200)
    const log: any = await ComplianceLog.findOne({ scheduleId: sch._id }).lean()
    expect(log.checklist).toEqual([{ label: 'Hands washed', checked: true }])
  })

  it('records yes/no answers against the schedule questions, leaving unanswered blank', async () => {
    const sch = await makeSchedule(ORG_A, {
      assignedTo: 'packer-a', questions: ['Any pest sighting?', 'Machine guard in place?', 'Drain clear?'],
    })
    const res = await as(packerA).post('/api/compliance/logs').send({
      type: 'hygiene', scheduleId: sch._id,
      answers: [
        { label: 'Any pest sighting?', answer: 'no' },
        { label: 'Machine guard in place?', answer: 'yes' },
        { label: 'Not a real question', answer: 'yes' },   // not on the schedule → dropped
      ],
    })
    expect(res.status).toBe(200)
    const log: any = await ComplianceLog.findOne({ scheduleId: sch._id }).lean()
    expect(log.answers).toEqual([
      { label: 'Any pest sighting?', answer: 'no' },
      { label: 'Machine guard in place?', answer: 'yes' },
      { label: 'Drain clear?', answer: '' },               // never defaulted to a No
    ])
  })

  it('setup trims, de-dupes and caps the checklist definition', async () => {
    const res = await as(supA).post('/api/compliance/schedules').send({
      type: 'hygiene', title: 'Personal hygiene', frequency: 'daily',
      checklist: ['  Hands washed  ', 'Hands washed', '', '   ', 'Jewellery removed', 42],
    })
    expect(res.status).toBe(200)
    const sch: any = await ComplianceSchedule.findById(res.body.id).lean()
    expect(sch.checklist).toEqual(['Hands washed', 'Jewellery removed'])
  })
})

describe('logging rules', () => {
  it('worker may complete a schedule assigned to them and it advances the next-due date', async () => {
    const sch = await makeSchedule(ORG_A, { assignedTo: 'packer-a', frequency: 'daily' })
    const before = new Date(sch.get('nextDueAt')).getTime()
    const res = await as(packerA).post('/api/compliance/logs').send({ type: 'hygiene', scheduleId: sch._id, result: 'ok' })
    expect(res.status).toBe(200)
    const after = await ComplianceSchedule.findById(sch._id).lean()
    expect(new Date((after as any).nextDueAt).getTime()).toBeGreaterThan(before)
    expect((after as any).lastCompletedAt).toBeTruthy()
  })
  it('worker may NOT complete a schedule assigned to someone else', async () => {
    const sch = await makeSchedule(ORG_A, { assignedTo: 'packer-a' })
    expectDenied(await as(packerA2).post('/api/compliance/logs').send({ type: 'hygiene', scheduleId: sch._id }), [403])
  })
  it('ad-hoc entry (no schedule) is managerial — packer denied, supervisor allowed', async () => {
    expectDenied(await as(packerA).post('/api/compliance/logs').send({ type: 'maintenance', notes: 'breakdown' }), [403])
    const ok = await as(supA).post('/api/compliance/logs').send({ type: 'maintenance', notes: 'ad-hoc repair', result: 'ok' })
    expect(ok.status).toBe(200)
  })
  it('cannot log against a schedule from another org (tenant isolation)', async () => {
    const schB = await makeSchedule(ORG_B, { assignedTo: 'packer-a' })
    expectDenied(await as(pmA).post('/api/compliance/logs').send({ type: 'hygiene', scheduleId: schB._id }), [404])
  })
})

describe('role assignment — fans out to every holder, per-person completion', () => {
  it('a role schedule shows up for every worker holding that role', async () => {
    await makeSchedule(ORG_A, { title: 'Role clean', assignedRole: 'packer', nextDueAt: istStartOfToday() })
    const r1 = await as(packerA).get('/api/compliance/mine')
    const r2 = await as(packerA2).get('/api/compliance/mine')
    expect(r1.body.today.map((s: any) => s.title)).toContain('Role clean')
    expect(r2.body.today.map((s: any) => s.title)).toContain('Role clean')
  })

  it('a worker WITHOUT the role does not see it and cannot log it', async () => {
    const sch = await makeSchedule(ORG_A, { title: 'Siever-only', assignedRole: 'siever', nextDueAt: istStartOfToday() })
    const packerView = await as(packerA).get('/api/compliance/mine')
    const all = [...packerView.body.overdue, ...packerView.body.today].map((s: any) => s.title)
    expect(all).not.toContain('Siever-only')
    expectDenied(await as(packerA).post('/api/compliance/logs').send({ type: 'hygiene', scheduleId: sch._id }), [403])
  })

  it('one packer completing it does NOT clear it for another packer, and the shared date is untouched', async () => {
    const sch = await makeSchedule(ORG_A, { title: 'Each packer clean', assignedRole: 'packer', frequency: 'daily', nextDueAt: istStartOfToday() })
    const sharedBefore = new Date(sch.get('nextDueAt')).getTime()

    // packer-a logs it — a role holder may complete their own.
    const done = await as(packerA).post('/api/compliance/logs').send({ type: 'hygiene', scheduleId: sch._id, result: 'ok' })
    expect(done.status).toBe(200)

    // The shared schedule row is NOT advanced (per-person due lives in the logs).
    const after = await ComplianceSchedule.findById(sch._id).lean()
    expect(new Date((after as any).nextDueAt).getTime()).toBe(sharedBefore)
    expect((after as any).lastCompletedAt).toBeFalsy()

    // packer-a has done today's → it's no longer in their overdue/today; packer-a2 still owes it today.
    const aView = await as(packerA).get('/api/compliance/mine')
    const aDueNow = [...aView.body.overdue, ...aView.body.today].map((s: any) => s.title)
    expect(aDueNow).not.toContain('Each packer clean')
    const a2View = await as(packerA2).get('/api/compliance/mine')
    expect(a2View.body.today.map((s: any) => s.title)).toContain('Each packer clean')
  })
})

describe('₹-visibility: cost stripped for non-plant_manager', () => {
  it('supervisor cannot see cost; plant_manager can', async () => {
    await ComplianceLog.create({
      orgId: ORG_A, type: 'maintenance', performedAt: new Date(), createdBy: 'seed',
      details: { kind: 'breakdown', cost: 8800 },
    })
    const supRes = await as(supA).get('/api/compliance/logs?type=maintenance')
    const withCost = supRes.body.logs.find((l: any) => l.details?.kind === 'breakdown')
    expect(withCost.details.cost).toBeUndefined()
    const pmRes = await as(pmA).get('/api/compliance/logs?type=maintenance')
    const pmCost = pmRes.body.logs.find((l: any) => l.details?.kind === 'breakdown')
    expect(pmCost.details.cost).toBe(8800)
  })
})

describe('tenant isolation on reads', () => {
  it('org B manager never sees org A schedules', async () => {
    await makeSchedule(ORG_A, { title: 'A-only sched' })
    const res = await as(pmB).get('/api/compliance/schedules')
    expect(res.body.schedules.every((s: any) => s.title !== 'A-only sched')).toBe(true)
  })
})

describe('advanceDue frequency math', () => {
  it('advances by the right period', () => {
    const base = istStartOfToday(new Date('2026-07-15T06:00:00Z'))
    expect(advanceDue(base, 'daily').getTime() - base.getTime()).toBe(dayMs)
    expect(advanceDue(base, 'weekly').getTime() - base.getTime()).toBe(7 * dayMs)
    expect(advanceDue(base, 'biweekly').getTime() - base.getTime()).toBe(14 * dayMs)
    expect(advanceDue(base, 'daily', 3).getTime() - base.getTime()).toBe(3 * dayMs) // intervalDays override
  })
})
