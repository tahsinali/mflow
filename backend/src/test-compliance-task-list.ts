import { beforeAll, describe, expect, it } from 'vitest'
import { connectDB } from './db'
import ComplianceSchedule from './models/ComplianceSchedule'
import ComplianceLog from './models/ComplianceLog'
import { makeOrg, makeUser, as } from './test/http'
import { complianceTaskList } from './services/complianceTaskList'

beforeAll(async () => { await connectDB() })
const dayMs = 24 * 3600 * 1000

describe('compliance task list — the date-window register behind the dashboard', () => {
  it('shows a completed log in the window it was recorded, and a genuinely overdue occurrence with no log', async () => {
    const orgId = await makeOrg()
    const worker = await makeUser(orgId, { roles: ['packer'] })
    await ComplianceLog.create({
      orgId, type: 'hygiene', target: 'Sifter', performedAt: new Date(),
      performedBy: worker.get('firebaseUid'), performedByName: 'Worker',
      verifyState: 'passed', createdBy: worker.get('firebaseUid'),
    })
    await ComplianceSchedule.create({
      orgId, type: 'pest', title: 'Station check', frequency: 'daily',
      assignedUids: [worker.get('firebaseUid')], assignedNames: ['Worker'],
      nextDueAt: new Date(Date.now() - 3 * dayMs), requiresVerify: true, createdBy: 'seed',
    })

    const rows = await complianceTaskList(orgId, new Date(Date.now() - 5 * dayMs), new Date(Date.now() + dayMs))
    expect(rows.some(r => r.status === 'done' && r.label === 'Sifter')).toBe(true)
    expect(rows.some(r => r.status === 'overdue' && r.label === 'Station check')).toBe(true)
  })

  it('marks an occurrence due today (not overdue — the day isn\'t over) as due_today', async () => {
    const orgId = await makeOrg()
    const worker = await makeUser(orgId, { roles: ['packer'] })
    await ComplianceSchedule.create({
      orgId, type: 'pest', title: 'Today\'s check', frequency: 'daily',
      assignedUids: [worker.get('firebaseUid')], assignedNames: ['Worker'],
      nextDueAt: new Date(Date.now() - dayMs / 4), requiresVerify: true, createdBy: 'seed',
    })
    const rows = await complianceTaskList(orgId, new Date(Date.now() - dayMs), new Date(Date.now() + dayMs))
    expect(rows.some(r => r.status === 'due_today' && r.label === "Today's check")).toBe(true)
  })

  it('marks a not-yet-due occurrence as upcoming', async () => {
    const orgId = await makeOrg()
    const worker = await makeUser(orgId, { roles: ['packer'] })
    await ComplianceSchedule.create({
      orgId, type: 'general', title: 'Weekly deep clean', frequency: 'weekly',
      assignedUids: [worker.get('firebaseUid')], assignedNames: ['Worker'],
      nextDueAt: new Date(Date.now() + 3 * dayMs), requiresVerify: true, createdBy: 'seed',
    })
    const rows = await complianceTaskList(orgId, new Date(), new Date(Date.now() + 7 * dayMs))
    expect(rows.some(r => r.status === 'upcoming' && r.label === 'Weekly deep clean')).toBe(true)
  })

  it('excludes auto-expired ("missed") logs entirely — Tahsin\'s call: a backlog catch-up shouldn\'t flood the dashboard', async () => {
    const orgId = await makeOrg()
    const worker = await makeUser(orgId, { roles: ['packer'] })
    await ComplianceLog.create({
      orgId, type: 'hygiene', target: 'Old Backlog Room', performedAt: new Date(),
      performedBy: worker.get('firebaseUid'), performedByName: 'Worker',
      verifyState: 'missed', expiredAt: new Date(),
      notes: 'Auto-expired — not completed within the grace window (was due 2026-07-14)',
      createdBy: 'system',
    })
    const rows = await complianceTaskList(orgId, new Date(Date.now() - dayMs), new Date(Date.now() + dayMs))
    expect(rows.some(r => r.label === 'Old Backlog Room')).toBe(false)
  })

  it('GET /compliance/tasks is manager-gated and defaults to today', async () => {
    const orgId = await makeOrg()
    const worker = await makeUser(orgId, { roles: ['packer'] })
    const denied = await as({ uid: worker.get('firebaseUid') as string, roles: ['packer'], orgId }).get('/api/compliance/tasks')
    expect(denied.status).toBe(403)

    const manager = await makeUser(orgId, { roles: ['supervisor'] })
    const res = await as({ uid: manager.get('firebaseUid') as string, roles: ['supervisor'], orgId }).get('/api/compliance/tasks')
    expect(res.status).toBe(200)
    expect(res.body.window).toBe('today')
    expect(Array.isArray(res.body.tasks)).toBe(true)
  })
})
