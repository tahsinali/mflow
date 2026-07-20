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
