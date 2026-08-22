import { beforeAll, describe, expect, it } from 'vitest'
import { connectDB } from './db'
import Incident from './models/Incident'
import Notification from './models/Notification'
import { makeOrg, makeUser, as } from './test/http'

beforeAll(async () => { await connectDB() })

async function makeAssignedIncident(orgId: string, assignedUid: string) {
  return Incident.create({
    orgId, type: 'maintenance', status: 'assigned',
    reportedBy: 'seed', reportedByName: 'Seed', reportedAt: new Date(),
    location: 'Choker room', urgency: 'attention', notes: 'Sacks pushing against the wall, will damage the ceiling',
    assignedUids: [assignedUid], assignedNames: ['Original'],
    timeline: [{ event: 'reported', at: new Date() }],
    createdBy: 'seed',
  })
}

describe('incident reassign', () => {
  it('a manager can hand an assigned incident to someone else, resetting status from rework to assigned', async () => {
    const orgId = await makeOrg()
    const original = await makeUser(orgId, { roles: ['packer'] })
    const newOwner = await makeUser(orgId, { roles: ['packer'], displayName: 'New Owner' })
    const manager = await makeUser(orgId, { roles: ['supervisor'] })
    const incident = await makeAssignedIncident(orgId, original.get('firebaseUid') as string)
    await Incident.updateOne({ _id: incident._id }, { status: 'rework' })

    const res = await as({ uid: manager.get('firebaseUid') as string, roles: ['supervisor'], orgId })
      .post(`/api/incidents/${incident._id}/reassign`)
      .send({ assignedUids: [newOwner.get('firebaseUid')], assignedNames: ['New Owner'] })
    expect(res.status).toBe(200)

    const updated = await Incident.findById(incident._id).lean() as any
    expect(updated.status).toBe('assigned')
    expect(updated.assignedUids).toEqual([newOwner.get('firebaseUid')])
    expect(updated.timeline.at(-1).event).toBe('reassigned')
  })

  it('a non-manager cannot reassign', async () => {
    const orgId = await makeOrg()
    const worker = await makeUser(orgId, { roles: ['packer'] })
    const incident = await makeAssignedIncident(orgId, worker.get('firebaseUid') as string)
    const res = await as({ uid: worker.get('firebaseUid') as string, roles: ['packer'], orgId })
      .post(`/api/incidents/${incident._id}/reassign`).send({ assignedUids: ['someone'] })
    expect(res.status).toBe(403)
  })
})

describe('incident nudge', () => {
  it('notifies the current assignee without changing ownership', async () => {
    const orgId = await makeOrg()
    const assignee = await makeUser(orgId, { roles: ['packer'] })
    const manager = await makeUser(orgId, { roles: ['supervisor'] })
    const incident = await makeAssignedIncident(orgId, assignee.get('firebaseUid') as string)

    const res = await as({ uid: manager.get('firebaseUid') as string, roles: ['supervisor'], orgId })
      .post(`/api/incidents/${incident._id}/nudge`)
    expect(res.status).toBe(200)
    expect(res.body.notified).toBe(1)

    const notif = await Notification.findOne({ orgId, uid: assignee.get('firebaseUid'), kind: 'nudge' }).lean() as any
    expect(notif).toBeTruthy()
    // Location alone ("Choker room") doesn't say WHAT — the message must carry the incident's
    // own description too, not just where it is.
    expect(notif.message).toContain('Choker room')
    expect(notif.message).toContain('Sacks pushing against the wall')

    const updated = await Incident.findById(incident._id).lean() as any
    expect(updated.status).toBe('assigned')   // unchanged
    expect(updated.timeline.at(-1).event).toBe('nudged')
  })

  it('resolves role-fanned assignees too, not just named uids', async () => {
    const orgId = await makeOrg()
    const roleMember = await makeUser(orgId, { roles: ['housekeeping'] })
    const manager = await makeUser(orgId, { roles: ['supervisor'] })
    const incident = await Incident.create({
      orgId, type: 'hygiene', status: 'assigned',
      reportedBy: 'seed', reportedByName: 'Seed', reportedAt: new Date(),
      location: 'Floor', urgency: 'attention', notes: 'test',
      assignedRoles: ['housekeeping'],
      timeline: [{ event: 'reported', at: new Date() }],
      createdBy: 'seed',
    })
    const res = await as({ uid: manager.get('firebaseUid') as string, roles: ['supervisor'], orgId })
      .post(`/api/incidents/${incident._id}/nudge`)
    expect(res.status).toBe(200)
    expect(res.body.notified).toBe(1)
    expect(await Notification.exists({ orgId, uid: roleMember.get('firebaseUid'), kind: 'nudge' })).toBeTruthy()
  })
})
