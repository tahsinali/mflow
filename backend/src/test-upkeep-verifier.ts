import { beforeAll, describe, expect, it, vi } from 'vitest'
import { connectDB } from './db'
import ComplianceSchedule from './models/ComplianceSchedule'
import ComplianceLog from './models/ComplianceLog'
import ComplianceExtension from './models/ComplianceExtension'
import Notification from './models/Notification'
import { makeOrg, makeUser, as } from './test/http'
import { complianceExpirySweep, grantExtension, occurrenceKey } from './services/complianceExpiry'
import { managerDigestSweep, myAssigneeItems, myVerifierItems } from './services/upkeepDigest'

beforeAll(async () => { await connectDB() })

const dayMs = 24 * 3600 * 1000

async function makeSchedule(orgId: string, uid: string, overrides: Record<string, unknown> = {}) {
  return ComplianceSchedule.create({
    orgId, type: 'hygiene', title: 'Daily wipe', frequency: 'daily',
    assignedUids: [uid], assignedNames: ['Worker'], nextDueAt: new Date(Date.now() - 5 * dayMs),
    requiresVerify: true, createdBy: 'seed', ...overrides,
  })
}

describe('compliance expiry + grace extension', () => {
  it('auto-expires a never-logged occurrence past the grace window and advances the schedule', async () => {
    const orgId = await makeOrg()
    const worker = await makeUser(orgId, { roles: ['packer'] })
    const supervisor = await makeUser(orgId, { roles: ['supervisor'] })
    const schedule = await makeSchedule(orgId, worker.get('firebaseUid') as string)

    await complianceExpirySweep(orgId, new Date())

    const missed = await ComplianceLog.findOne({ orgId, scheduleId: schedule._id, verifyState: 'missed' }).lean()
    expect(missed).toBeTruthy()
    expect((missed as any).performedBy).toBe(worker.get('firebaseUid'))

    const updated = await ComplianceSchedule.findById(schedule._id).lean()
    expect(new Date((updated as any).nextDueAt).getTime()).toBeGreaterThan(new Date((schedule.get('nextDueAt')) as Date).getTime())

    void supervisor // referenced for readability of the fixture; not directly asserted here
  })

  it('a verifier extension pushes the expiry out, and a second grant on the same occurrence is refused', async () => {
    const orgId = await makeOrg()
    const worker = await makeUser(orgId, { roles: ['packer'] })
    const supervisor = await makeUser(orgId, { roles: ['supervisor'] })
    const due = new Date(Date.now() - 2 * dayMs)   // 2 days overdue — inside a 3-day grace still
    const schedule = await makeSchedule(orgId, worker.get('firebaseUid') as string, { nextDueAt: due })

    const { newDueAt } = await grantExtension({
      orgId, actorUid: supervisor.get('firebaseUid') as string, actorName: 'Sup',
      actorRoles: ['supervisor'], scheduleId: String(schedule._id), uid: worker.get('firebaseUid') as string, dueAt: due,
    })
    expect(newDueAt.getTime()).toBe(due.getTime() + 3 * dayMs)

    await expect(grantExtension({
      orgId, actorUid: supervisor.get('firebaseUid') as string, actorName: 'Sup',
      actorRoles: ['supervisor'], scheduleId: String(schedule._id), uid: worker.get('firebaseUid') as string, dueAt: due,
    })).rejects.toThrow('already_extended')

    // Not yet expired — the sweep must respect the extended date, not the original one.
    await complianceExpirySweep(orgId, new Date())
    const missed = await ComplianceLog.findOne({ orgId, scheduleId: schedule._id, verifyState: 'missed' }).lean()
    expect(missed).toBeFalsy()

    const key = occurrenceKey(String(schedule._id), worker.get('firebaseUid') as string, due)
    expect(await ComplianceExtension.exists({ orgId, key })).toBeTruthy()
  })

  it('a non-verifier cannot grant an extension', async () => {
    const orgId = await makeOrg()
    const worker = await makeUser(orgId, { roles: ['packer'] })
    const outsider = await makeUser(orgId, { roles: ['packer'] })
    const due = new Date(Date.now() - dayMs)
    const schedule = await makeSchedule(orgId, worker.get('firebaseUid') as string, { nextDueAt: due })

    await expect(grantExtension({
      orgId, actorUid: outsider.get('firebaseUid') as string, actorName: 'Outsider',
      actorRoles: ['packer'], scheduleId: String(schedule._id), uid: worker.get('firebaseUid') as string, dueAt: due,
    })).rejects.toThrow('forbidden')
  })
})

describe('send-back notification', () => {
  it('failing a compliance log notifies the performer, and they can see + acknowledge it', async () => {
    const orgId = await makeOrg()
    const worker = await makeUser(orgId, { roles: ['packer'] })
    const supervisor = await makeUser(orgId, { roles: ['supervisor'] })
    const log = await ComplianceLog.create({
      orgId, type: 'hygiene', target: 'Sifter', performedAt: new Date(), performedBy: worker.get('firebaseUid'),
      performedByName: 'Worker', requiresVerify: true, verifyState: 'awaiting', verifyRole: 'supervisor',
      createdBy: worker.get('firebaseUid'),
    })

    const res = await as({ uid: supervisor.get('firebaseUid') as string, roles: ['supervisor'], orgId })
      .post(`/api/compliance/logs/${log._id}/verify`).send({ decision: 'fail', failReason: 'residue left behind' })
    expect(res.status).toBe(200)

    // The route sends this without waiting for it, so it can land just after the response.
    const notif = await vi.waitFor(async () => {
      const n = await Notification.findOne({ orgId, uid: worker.get('firebaseUid') }).lean()
      expect(n).toBeTruthy()
      return n
    }, { timeout: 5000 })
    expect((notif as any).kind).toBe('sent_back')

    const list = await as({ uid: worker.get('firebaseUid') as string, roles: ['packer'], orgId }).get('/api/notifications')
    expect(list.body.notifications).toHaveLength(1)

    const ack = await as({ uid: worker.get('firebaseUid') as string, roles: ['packer'], orgId })
      .post(`/api/notifications/${(notif as any)._id}/acknowledge`)
    expect(ack.status).toBe(200)

    const badge = await as({ uid: worker.get('firebaseUid') as string, roles: ['packer'], orgId }).get('/api/notifications/badge')
    expect(badge.body.unseen).toBe(0)
  })
})

describe('upkeep digests', () => {
  it('the manager digest is silent when there is nothing to report', async () => {
    const orgId = await makeOrg()
    const result = await managerDigestSweep(orgId, new Date())
    expect(result.sent).toBe(false)
  })

  it('"My Pending Tasks" finds a busy worker\'s overdue item and leaves a clean worker empty', async () => {
    const orgId = await makeOrg()
    const busy = await makeUser(orgId, { roles: ['packer'] })
    const clean = await makeUser(orgId, { roles: ['packer'] })
    await makeSchedule(orgId, busy.get('firebaseUid') as string)

    const busyItems = await myAssigneeItems(orgId, busy.get('firebaseUid') as string, ['packer'], new Date())
    expect(busyItems.length).toBeGreaterThan(0)

    const cleanItems = await myAssigneeItems(orgId, clean.get('firebaseUid') as string, ['packer'], new Date())
    expect(cleanItems).toHaveLength(0)
  })

  it('a verifier sees an awaiting log in their own pending queue', async () => {
    const orgId = await makeOrg()
    const worker = await makeUser(orgId, { roles: ['packer'] })
    const supervisor = await makeUser(orgId, { roles: ['supervisor'] })
    await ComplianceLog.create({
      orgId, type: 'hygiene', target: 'Sifter', performedAt: new Date(), performedBy: worker.get('firebaseUid'),
      performedByName: 'Worker', requiresVerify: true, verifyState: 'awaiting', verifyRole: 'supervisor',
      createdBy: worker.get('firebaseUid'),
    })
    const items = await myVerifierItems(orgId, supervisor.get('firebaseUid') as string, ['supervisor'])
    expect(items.length).toBe(1)
  })
})
