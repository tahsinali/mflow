import { beforeAll, describe, expect, it } from 'vitest'
import { connectDB } from './db'
import ComplianceSchedule from './models/ComplianceSchedule'
import ComplianceLog from './models/ComplianceLog'
import { istStartOfToday } from './services/compliance'
import { as, expectDenied, makeOrg } from './test/http'

async function makeSchedule(orgId: string, overrides: Record<string, unknown> = {}) {
  return ComplianceSchedule.create({
    orgId, type: 'hygiene', title: 'Daily clean', frequency: 'daily',
    nextDueAt: istStartOfToday(), createdBy: 'seed', ...overrides,
  })
}

let ORG = ''
let packer: any, sup: any, sup2: any, ops: any

beforeAll(async () => {
  await connectDB()
  ORG = await makeOrg()
  packer = { roles: ['packer'], orgId: ORG, uid: 'packer-1' }
  sup = { roles: ['supervisor'], orgId: ORG, uid: 'sup-1' }
  sup2 = { roles: ['supervisor'], orgId: ORG, uid: 'sup-2' }
  ops = { roles: ['ops_manager'], orgId: ORG, uid: 'ops-1' }
})

describe('log creation snapshots the verification requirement', () => {
  it('a schedule requiring verification parks the log awaiting the supervisor', async () => {
    const sch = await makeSchedule(ORG, { assignedTo: 'packer-1', requiresVerify: true })
    const res = await as(packer).post('/api/compliance/logs').send({ type: 'hygiene', scheduleId: sch._id })
    expect(res.status).toBe(200)
    const log: any = await ComplianceLog.findOne({ scheduleId: sch._id }).lean()
    expect(log.requiresVerify).toBe(true)
    expect(log.verifyState).toBe('awaiting')
    expect(log.verifyRole).toBe('supervisor')
    expect(log.attempt).toBe(1)
  })

  it('a schedule NOT requiring verification is complete on record', async () => {
    const sch = await makeSchedule(ORG, { assignedTo: 'packer-1', requiresVerify: false })
    const res = await as(packer).post('/api/compliance/logs').send({ type: 'hygiene', scheduleId: sch._id })
    expect(res.status).toBe(200)
    const log: any = await ComplianceLog.findOne({ scheduleId: sch._id }).lean()
    expect(log.verifyState).toBe('not_required')
    expect(log.verifyRole).toBe('')
  })

  it('a supervisor completing their own schedule escalates to the ops manager', async () => {
    const sch = await makeSchedule(ORG, { assignedTo: 'sup-1', requiresVerify: true })
    await as(sup).post('/api/compliance/logs').send({ type: 'hygiene', scheduleId: sch._id })
    const log: any = await ComplianceLog.findOne({ scheduleId: sch._id }).lean()
    expect(log.verifyRole).toBe('ops_manager')
  })

  it('the worker cannot set the verification state from the request', async () => {
    const sch = await makeSchedule(ORG, { assignedTo: 'packer-1', requiresVerify: true })
    await as(packer).post('/api/compliance/logs')
      .send({ type: 'hygiene', scheduleId: sch._id, verifyState: 'passed', verifyRole: '', attempt: 99 })
    const log: any = await ComplianceLog.findOne({ scheduleId: sch._id }).lean()
    expect(log.verifyState).toBe('awaiting')   // NOT 'passed'
    expect(log.attempt).toBe(1)                // NOT 99
  })
})

async function loggedByPacker(orgId: string) {
  const sch = await makeSchedule(orgId, { assignedTo: 'packer-1', requiresVerify: true, title: `V-${Date.now()}` })
  await as(packer).post('/api/compliance/logs').send({ type: 'hygiene', scheduleId: sch._id })
  return ComplianceLog.findOne({ scheduleId: sch._id })
}

describe('verification decisions', () => {
  it('a supervisor passes an entry and it is stamped with who and when', async () => {
    const log: any = await loggedByPacker(ORG)
    const res = await as(sup).post(`/api/compliance/logs/${log._id}/verify`).send({ decision: 'pass' })
    expect(res.status).toBe(200)
    const after: any = await ComplianceLog.findById(log._id).lean()
    expect(after.verifyState).toBe('passed')
    expect(after.verifiedBy).toBe('sup-1')
    expect(after.verifiedAt).toBeTruthy()
  })

  it('a fail REQUIRES a reason — it is the worker rework instruction', async () => {
    const log: any = await loggedByPacker(ORG)
    const bad = await as(sup).post(`/api/compliance/logs/${log._id}/verify`).send({ decision: 'fail' })
    expect(bad.status).toBe(400)
    const still: any = await ComplianceLog.findById(log._id).lean()
    expect(still.verifyState).toBe('awaiting')   // unchanged

    const ok = await as(sup).post(`/api/compliance/logs/${log._id}/verify`)
      .send({ decision: 'fail', failReason: 'Under the conveyor still had spillage.' })
    expect(ok.status).toBe(200)
    const after: any = await ComplianceLog.findById(log._id).lean()
    expect(after.verifyState).toBe('failed')
    expect(after.failReason).toBe('Under the conveyor still had spillage.')
  })

  it('NOBODY verifies their own work, however senior', async () => {
    const sch = await makeSchedule(ORG, { assignedTo: 'sup-1', requiresVerify: true, title: 'own work' })
    await as(sup).post('/api/compliance/logs').send({ type: 'hygiene', scheduleId: sch._id })
    const log: any = await ComplianceLog.findOne({ scheduleId: sch._id })
    expectDenied(await as(sup).post(`/api/compliance/logs/${log._id}/verify`).send({ decision: 'pass' }), [403])
  })

  it('only the role the ladder named may verify', async () => {
    const log: any = await loggedByPacker(ORG)
    // ops_manager is senior, but this entry was routed to a supervisor.
    expectDenied(await as(ops).post(`/api/compliance/logs/${log._id}/verify`).send({ decision: 'pass' }), [403])
  })

  it('fans out — any supervisor may act, and the database resolves the race', async () => {
    const log: any = await loggedByPacker(ORG)
    // Genuinely concurrent (Promise.all, not two sequential awaits) — the point of this test is that
    // the route's conditional findOneAndUpdate resolves a real race between two in-flight requests.
    // Awaiting the first to completion before issuing the second would only prove that a decision
    // arriving after the log is already resolved gets rejected — sequential idempotency, not
    // concurrency safety. Do NOT "simplify" this back to sequential awaits.
    const [r1, r2] = await Promise.all([
      as(sup2).post(`/api/compliance/logs/${log._id}/verify`).send({ decision: 'pass' }),
      as(sup).post(`/api/compliance/logs/${log._id}/verify`).send({ decision: 'pass' }),
    ])
    // Exactly one request wins the race; which one is non-deterministic under real concurrency, so
    // we assert on the pair, not on a fixed winner.
    expect([r1.status, r2.status].sort()).toEqual([200, 409])

    const winnerUid = r1.status === 200 ? 'sup-2' : 'sup-1'
    const after: any = await ComplianceLog.findById(log._id).lean()
    expect(after.verifyState).toBe('passed')
    expect(after.verifiedBy).toBe(winnerUid)   // whichever won is the identity recorded on the log
  })
})
