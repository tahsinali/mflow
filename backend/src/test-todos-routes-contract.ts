import { beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { connectDB } from './db'
import Todo from './models/Todo'
import User from './models/User'
import { anon, as, expectDenied } from './test/http'

const ORG_A = 'org-a'
const pmA = { roles: ['plant_manager'], orgId: ORG_A, uid: 'pm-a', displayName: 'PM' }
const millerA = { roles: ['miller'], orgId: ORG_A, uid: 'mill-a', displayName: 'Mill' }

beforeAll(async () => { await connectDB() })

describe('POST /api/todos — gate + allowlist', () => {
  it('401 for anonymous', async () => {
    expect((await anon().post('/api/todos').send({ scope: 'personal', title: 'x' })).status).toBe(401)
  })
  it('403 for a non-TODO_ROLES user (miller)', async () => {
    expectDenied(await as(millerA).post('/api/todos').send({ scope: 'personal', title: 'x' }), [403])
  })
  it('creates a personal todo, deriving orgId/createdBy from the token', async () => {
    const res = await as(pmA).post('/api/todos').send({
      scope: 'personal', title: 'reconcile bank stmt',
      orgId: 'org-b', createdBy: 'attacker', status: 'completed', completedBy: 'x',  // all must be ignored
    })
    expect(res.status).toBe(200)
    const doc = await Todo.findById(res.body._id).lean() as any
    expect(doc.orgId).toBe(ORG_A)
    expect(doc.createdBy).toBe('pm-a')
    expect(doc.status).toBe('not_started')   // status not mass-assigned on create
    expect(doc.completedBy).toBeUndefined()
  })
})

describe('GET /api/todos — views, isolation, search', () => {
  beforeEach(async () => {
    await Todo.deleteMany({})
    await User.deleteMany({})
    await Todo.create({ orgId: 'org-a', scope: 'personal', title: 'mine-personal', createdBy: 'pm-a' })
    await Todo.create({ orgId: 'org-a', scope: 'personal', title: 'ops-personal', createdBy: 'ops-a' })
    await Todo.create({ orgId: 'org-a', scope: 'shared', title: 'assigned-to-pm', createdBy: 'ops-a', assignedTo: 'pm-a' })
    await Todo.create({ orgId: 'org-a', scope: 'shared', title: 'unassigned', createdBy: 'ops-a' })
  })

  it('view=mine returns own personal + shared-assigned-to-me, not others\' personal', async () => {
    const res = await as(pmA).get('/api/todos?view=mine')
    const titles = res.body.map((t: any) => t.title)
    expect(titles).toContain('mine-personal')
    expect(titles).toContain('assigned-to-pm')
    expect(titles).not.toContain('ops-personal')
    expect(titles).not.toContain('unassigned')
  })
  it('view=all returns all shared in org but never personal items', async () => {
    const res = await as(pmA).get('/api/todos?view=all')
    const titles = res.body.map((t: any) => t.title)
    expect(titles).toContain('unassigned')
    expect(titles).toContain('assigned-to-pm')
    expect(titles).not.toContain('mine-personal')
  })
  it('does not leak another org\'s shared items', async () => {
    await Todo.create({ orgId: 'org-b', scope: 'shared', title: 'orgB-shared', createdBy: 'qm-b' })
    const res = await as(pmA).get('/api/todos?view=all')
    expect(res.body.map((t: any) => t.title)).not.toContain('orgB-shared')
  })
  it('q matches assignee display name', async () => {
    await User.create({ firebaseUid: 'vk-a', orgId: 'org-a', email: 'v@x', displayName: 'Vedika', roles: ['quality_manager'] })
    await Todo.create({ orgId: 'org-a', scope: 'shared', title: 'chase lab', createdBy: 'ops-a', assignedTo: 'vk-a' })
    const res = await as(pmA).get('/api/todos?view=all&q=vedika')
    expect(res.body.map((t: any) => t.title)).toContain('chase lab')
  })
})

describe('PATCH/DELETE /api/todos/:id — permissions & stamping', () => {
  it('personal item: non-owner cannot edit (404-style denial) and owner can', async () => {
    const t = await Todo.create({ orgId: 'org-a', scope: 'personal', title: 'p', createdBy: 'pm-a' })
    expectDenied(await as({ roles: ['ops_manager'], orgId: 'org-a', uid: 'ops-a', displayName: 'Ops' }).patch(`/api/todos/${t._id}`).send({ title: 'hacked' }), [403, 404])
    const ok = await as(pmA).patch(`/api/todos/${t._id}`).send({ title: 'edited' })
    expect(ok.status).toBe(200)
    expect((await Todo.findById(t._id).lean() as any).title).toBe('edited')
  })
  it('status→completed stamps completedAt/By; reopening clears them', async () => {
    const t = await Todo.create({ orgId: 'org-a', scope: 'shared', title: 's', createdBy: 'ops-a' })
    await as(pmA).patch(`/api/todos/${t._id}`).send({ status: 'completed' })
    let d = await Todo.findById(t._id).lean() as any
    expect(d.status).toBe('completed'); expect(d.completedBy).toBe('pm-a'); expect(d.completedAt).toBeTruthy()
    await as(pmA).patch(`/api/todos/${t._id}`).send({ status: 'in_progress' })
    d = await Todo.findById(t._id).lean() as any
    expect(d.completedAt == null).toBe(true); expect(d.completedBy == null).toBe(true)
  })
  it('rejects assigning to a non-TODO_ROLES user', async () => {
    await User.create({ firebaseUid: 'mill-x', orgId: 'org-a', email: 'm@x', displayName: 'Miller X', roles: ['miller'] })
    const t = await Todo.create({ orgId: 'org-a', scope: 'shared', title: 's2', createdBy: 'ops-a' })
    expectDenied(await as(pmA).patch(`/api/todos/${t._id}`).send({ assignedTo: 'mill-x' }), [400])
  })
  it('shared delete: non-creator non-manager blocked; manager allowed', async () => {
    const t = await Todo.create({ orgId: 'org-a', scope: 'shared', title: 's3', createdBy: 'ops-a' })
    const qmA = { roles: ['quality_manager'], orgId: 'org-a', uid: 'qm-a', displayName: 'QM' }
    expectDenied(await as(qmA).delete(`/api/todos/${t._id}`), [403, 404])
    expect((await as(pmA).delete(`/api/todos/${t._id}`)).status).toBe(200)  // plant_manager
  })
})

describe('GET /api/users/directory', () => {
  beforeEach(async () => {
    await User.deleteMany({})
  })

  it('403 for a non-TODO_ROLES caller', async () => {
    expectDenied(await as(millerA).get('/api/users/directory'), [403])
  })
  it('returns only active TODO_ROLES users in the caller\'s org', async () => {
    await User.create({ firebaseUid: 'vk-a', orgId: 'org-a', email: 'v@x', displayName: 'Vedika', roles: ['quality_manager'] })
    await User.create({ firebaseUid: 'mill-x', orgId: 'org-a', email: 'm@x', displayName: 'Miller X', roles: ['miller'] })
    const res = await as(pmA).get('/api/users/directory')
    expect(res.status).toBe(200)
    const uids = res.body.map((u: any) => u.uid)
    expect(uids).toContain('vk-a')       // quality_manager → included
    expect(uids).not.toContain('mill-x') // miller → excluded
  })
})

describe('POST /api/todos/sweep — cron bypass', () => {
  it('runs for a cron-secret caller without a token', async () => {
    process.env.CRON_SECRET = 'test-secret'
    const res = await anon().post('/api/todos/sweep').set('x-cron-secret', 'test-secret')
    expect(res.status).toBe(200)
    expect(Array.isArray(res.body.results)).toBe(true)
    delete process.env.CRON_SECRET
  })
  it('still 401s an anonymous caller with no/wrong secret', async () => {
    process.env.CRON_SECRET = 'test-secret'
    expectDenied(await anon().post('/api/todos/sweep'), [401])
    expectDenied(await anon().post('/api/todos/sweep').set('x-cron-secret', 'wrong'), [401])
    delete process.env.CRON_SECRET
  })
  it('runs for an authed manager (own org) and 403s a non-manager TODO role', async () => {
    const res = await as(pmA).post('/api/todos/sweep')
    expect(res.status).toBe(200)
    expect(res.body.orgId).toBe(ORG_A)
    const qmA = { roles: ['quality_manager'], orgId: ORG_A, uid: 'qm-a', displayName: 'QM' }
    expectDenied(await as(qmA).post('/api/todos/sweep'), [403])
  })
})
