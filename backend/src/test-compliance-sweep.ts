import { beforeAll, describe, expect, it } from 'vitest'
import { connectDB } from './db'
import ComplianceSchedule from './models/ComplianceSchedule'
import ComplianceLog from './models/ComplianceLog'
import SystemFlag from './models/SystemFlag'
import User from './models/User'
import { complianceOverdueSweep } from './services/complianceSweep'
import { istStartOfToday } from './services/compliance'
import { makeOrg } from './test/http'

const dayMs = 24 * 3600 * 1000
let ORG = ''

beforeAll(async () => {
  await connectDB()
  ORG = await makeOrg()
  await User.create({
    orgId: ORG, firebaseUid: 'sweep-packer', email: 'p@x.test', displayName: 'Sweep Packer',
    roles: ['packer'], isActive: true,
  })
})

describe('sweep raises a NAMED alarm per skipped item, not one count', () => {
  it('an overdue individually-assigned schedule raises compliance_fail naming the person', async () => {
    await ComplianceSchedule.create({
      orgId: ORG, type: 'hygiene', title: 'Skipped clean', frequency: 'daily',
      assignedTo: 'sweep-packer', assignedToName: 'Sweep Packer',
      nextDueAt: new Date(istStartOfToday().getTime() - 2 * dayMs), createdBy: 'seed',
    })
    const r = await complianceOverdueSweep(ORG)
    expect(r.overdue).toBeGreaterThanOrEqual(1)

    const flags = await SystemFlag.find({ orgId: ORG, type: 'compliance_fail', status: 'open' }).lean()
    expect(flags.length).toBeGreaterThanOrEqual(1)
    expect(flags.some((f: any) => f.message.includes('Sweep Packer'))).toBe(true)
    // The consolidated warning must NOT also fire — one condition, one alarm.
    expect(await SystemFlag.countDocuments({ orgId: ORG, type: 'compliance_overdue', status: 'open' })).toBe(0)
  })

  it('is idempotent — running twice does not double the alarms', async () => {
    await complianceOverdueSweep(ORG)
    const first = await SystemFlag.countDocuments({ orgId: ORG, type: 'compliance_fail', status: 'open' })
    await complianceOverdueSweep(ORG)
    const second = await SystemFlag.countDocuments({ orgId: ORG, type: 'compliance_fail', status: 'open' })
    expect(second).toBe(first)
  })

  it('flags an entry left awaiting verification for more than a day', async () => {
    await ComplianceLog.create({
      orgId: ORG, type: 'hygiene', target: 'Stale zone', performedAt: new Date(Date.now() - 2 * dayMs),
      performedBy: 'sweep-packer', performedByName: 'Sweep Packer', createdBy: 'sweep-packer',
      requiresVerify: true, verifyState: 'awaiting', verifyRole: 'supervisor',
    })
    const r = await complianceOverdueSweep(ORG)
    expect(r.unverified).toBeGreaterThanOrEqual(1)
    expect(await SystemFlag.countDocuments({ orgId: ORG, type: 'compliance_unverified', status: 'open' })).toBeGreaterThanOrEqual(1)
  })

  it('does NOT flag an entry awaiting verification for only an hour', async () => {
    const org2 = await makeOrg()
    await ComplianceLog.create({
      orgId: org2, type: 'hygiene', target: 'Fresh', performedAt: new Date(Date.now() - 3600 * 1000),
      performedBy: 'x', createdBy: 'x', requiresVerify: true, verifyState: 'awaiting', verifyRole: 'supervisor',
    })
    const r = await complianceOverdueSweep(org2)
    expect(r.unverified).toBe(0)
  })

  it('flags work that has failed twice — that is a training or equipment problem', async () => {
    const org3 = await makeOrg()
    await ComplianceLog.create({
      orgId: org3, type: 'hygiene', target: 'Repeat zone', performedAt: new Date(),
      performedBy: 'y', performedByName: 'Repeat Worker', createdBy: 'y',
      requiresVerify: true, verifyState: 'failed', failReason: 'again', attempt: 2,
    })
    const r = await complianceOverdueSweep(org3)
    expect(r.repeatFails).toBeGreaterThanOrEqual(1)
    expect(await SystemFlag.countDocuments({ orgId: org3, type: 'compliance_repeat_fail', status: 'open' })).toBeGreaterThanOrEqual(1)
  })
})
