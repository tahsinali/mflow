import { beforeAll, describe, expect, it } from 'vitest'
import { connectDB } from './db'
import ComplianceSchedule from './models/ComplianceSchedule'
import { makeOrg, makeUser, as } from './test/http'
import { verifyingNotDone } from './services/complianceVerifyScope'

beforeAll(async () => { await connectDB() })
const dayMs = 24 * 3600 * 1000

describe('verifyingNotDone — who under my watch hasn\'t done their check', () => {
  it('shows an overdue occurrence to the ladder-resolved verifier (packer → supervisor)', async () => {
    const orgId = await makeOrg()
    const worker = await makeUser(orgId, { roles: ['packer'] })
    const supervisor = await makeUser(orgId, { roles: ['supervisor'] })
    await ComplianceSchedule.create({
      orgId, type: 'hygiene', title: 'Daily wipe', frequency: 'daily',
      assignedUids: [worker.get('firebaseUid')], assignedNames: ['Worker'],
      nextDueAt: new Date(Date.now() - dayMs), requiresVerify: true, createdBy: 'seed',
    })
    const rows = await verifyingNotDone(orgId, supervisor.get('firebaseUid') as string, ['supervisor'])
    expect(rows).toHaveLength(1)
    expect(rows[0].status).toBe('overdue')
    expect(rows[0].who).toBe('Worker')
  })

  it('does not show it to a supervisor who is not the resolved verifier (a named verifier overrides the ladder)', async () => {
    const orgId = await makeOrg()
    const worker = await makeUser(orgId, { roles: ['packer'] })
    const namedVerifier = await makeUser(orgId, { roles: ['supervisor'], displayName: 'Named Sup' })
    const otherSupervisor = await makeUser(orgId, { roles: ['supervisor'] })
    await ComplianceSchedule.create({
      orgId, type: 'hygiene', title: 'Daily wipe', frequency: 'daily',
      assignedUids: [worker.get('firebaseUid')], assignedNames: ['Worker'],
      verifierUids: [namedVerifier.get('firebaseUid')], verifierNames: ['Named Sup'],
      nextDueAt: new Date(Date.now() - dayMs), requiresVerify: true, createdBy: 'seed',
    })
    const forNamed = await verifyingNotDone(orgId, namedVerifier.get('firebaseUid') as string, ['supervisor'])
    expect(forNamed).toHaveLength(1)
    const forOther = await verifyingNotDone(orgId, otherSupervisor.get('firebaseUid') as string, ['supervisor'])
    expect(forOther).toHaveLength(0)
  })

  it('skips a future occurrence — only overdue or due-today counts', async () => {
    const orgId = await makeOrg()
    const worker = await makeUser(orgId, { roles: ['packer'] })
    const supervisor = await makeUser(orgId, { roles: ['supervisor'] })
    await ComplianceSchedule.create({
      orgId, type: 'hygiene', title: 'Weekly clean', frequency: 'weekly',
      assignedUids: [worker.get('firebaseUid')], assignedNames: ['Worker'],
      nextDueAt: new Date(Date.now() + 3 * dayMs), requiresVerify: true, createdBy: 'seed',
    })
    const rows = await verifyingNotDone(orgId, supervisor.get('firebaseUid') as string, ['supervisor'])
    expect(rows).toHaveLength(0)
  })

  it('GET /compliance/verifying is authenticated and returns an array (empty for a role with no reports)', async () => {
    const orgId = await makeOrg()
    const packer = await makeUser(orgId, { roles: ['packer'] })
    const res = await as({ uid: packer.get('firebaseUid') as string, roles: ['packer'], orgId }).get('/api/compliance/verifying')
    expect(res.status).toBe(200)
    expect(res.body.items).toEqual([])
  })
})
